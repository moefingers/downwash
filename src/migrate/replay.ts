// Where classes cross from a caller into a component. Before conversion, the component's `cn()` runs
// tailwind-merge over its classes and the caller's, and what conflicts is dropped; after, each set is a
// rule and the cascade decides, by layer, then specificity, then order. `verify` proves one site at a
// time and sees neither. The replay indexes the components a project's files define, finds every site
// that passes one classes, and compares the element before with each state a migration can ship: only
// the caller converted, only the component, or both, in either chunk order where they share a layer.

import { existsSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type ts from "typescript";
import type { Entry } from "../css/cascade.ts";
import { readModule, readStylesheet, type ModuleRules, type UnreadImport } from "../css/sheet.ts";
import { splitTopLevel } from "../css/values.ts";
import { COMBINED_CONDITIONS, ownProperties, writeRules, type TokenMap } from "./compose.ts";
import { classKind, fileClasses, keyText, moduleAt, projectClasses, rootOptions, sheetPath, siteKey, type MigrateConfig } from "./config.ts";
import { entriesFor } from "./oracle.ts";
import { hasOpaque, memberReadOf, readSites, splitBuilt, type ClassTree, type Leaf, type ReadResult, type Site } from "./sites.ts";
import { tokenMapper, translate, type Draft, type MigrateContext } from "./translate.ts";
import { applyFor, compareEntries, type Difference, type Theme, type VerifyContext } from "./verify.ts";

export interface ReplayOptions {
  /**
   * The project's source files, from the root or absolute: components are found in all of them, and
   * imports are followed from them to any source file in the project, whether or not it's given.
   */
  files: string[];
  /** The files whose call sites are replayed, among `files` or not; all of `files` by default. One it can't read is listed as not followed. */
  callers?: string[];
  /** Props that carry classes into a component. `className` by default. */
  classProps?: string[];
  /**
   * Cascade layers, lowest first, Tailwind's `utilities` among them; unlayered is above all. By default,
   * read from the stylesheet's `@layer` statements and its Tailwind import, then the config's layers.
   */
  layerOrder?: string[];
  /** The most combinations replayed on either side of one site; past it, the site is listed as not followed. 64 by default. */
  maxCombinations?: number;
  /** The migration's `oneClass`: replayed as the drafts it writes, a string joined to a class the element has included. */
  oneClass?: boolean;
}

/**
 * A state a migration can ship: who has converted. `caller`, `component` or `both` where a caller passes
 * classes straight to the component that puts them on the element; through components that pass them on,
 * the names of those that converted, joined by ` + ` (`caller + Panel`).
 */
export type Scenario = string;

/** One element a component puts a class prop on. */
export interface ComponentSite {
  line: number;
  /** The element's tag, as the component writes it. */
  element: string;
  /** The attribute the classes land in there. */
  attribute: string;
  /** Whether a merging function (tailwind-merge) joins them. */
  merged: boolean;
  /** What the component puts on the element, one entry per combination; `{prop}` is where the caller's classes go. */
  variants: string[];
  /** Module classes already on the element. */
  modules: string[];
  /** Whether a migration would convert the component's classes here. */
  converts: boolean;
  /** The config's reason for holding the site back (`refuse`). */
  held?: string;
  /** Another reason the classes stay as they are. */
  refused?: string;
}

export interface IndexedComponent {
  /** From the project's root. */
  file: string;
  name: string;
  line: number;
  exported: boolean;
  /** The class prop, as callers pass it. */
  prop: string;
  /** The cascade layer the file's Module goes in; none is unlayered. */
  layer?: string;
  sites: ComponentSite[];
  /** The project component the prop is passed on to, unread. */
  forwardsTo?: string;
  /** Whether the prop can reach an element through a props spread. */
  spread: boolean;
}

/** A declaration the element gets differently. */
export interface Change {
  scenario: Scenario;
  /**
   * Where stylesheets share a layer and the change happens only in some orders of them: the order, as
   * `component first` or `caller first` for the two parties' Modules, else the sheets named in order.
   */
  order?: string;
  themes: Theme[];
  condition: string;
  /** "" for the element itself. */
  subject: string;
  prop: string;
  before: string | undefined;
  after: string | undefined;
}

export interface ReplayFinding {
  /** The caller site, from the project's root. */
  file: string;
  line: number;
  prop: string;
  component: string;
  componentFile: string;
  componentLine: number;
  /** One combination that changes, as written: the caller's classes and the component's. */
  classes: { caller: string; component: string };
  scenarios: Scenario[];
  changes: Change[];
  fix: string;
  /**
   * Why a migration leaves the caller's site as it is today. Its `caller` changes are what converting it
   * by hand would do, with its rules worked out from its classes rather than taken from a draft; on their
   * own they don't fail a run, as nothing ships them.
   */
  heldBack?: string;
  /** The caller's class site a migration converts, where it isn't the `prop` attribute at `line` (a spread object's joining call). */
  site?: { line: number; attribute?: string };
  /** The caller's class site as `siteKey` names it, which holds match: absent where its classes aren't a class site in its file. */
  siteKey?: string;
  /** The component's class site, as `siteKey` names it. */
  componentKey?: string;
  /** Components the classes pass through before the one that puts them on the element, caller side first. */
  through?: { component: string; file: string; line: number; key?: string }[];
  /** Values a migration leaves as utilities (strings outside any class site) that reach the element beside converted classes. */
  stays?: { file: string; line: number; text: string }[];
}

/** Whether a finding changes something a migration can ship, rather than only a site it holds back. */
export function ships(finding: ReplayFinding): boolean {
  return !finding.heldBack || finding.scenarios.some((scenario) => scenario !== "caller");
}

export type NotFollowedReason =
  /** A props spread may carry classes. */
  | "spread"
  /** A component passes the prop on to another project component: a second level. */
  | "forwarded"
  /** An argument the replay can't read: a prop, a call, a value from elsewhere. */
  | "opaque"
  /** A Module class on the element whose rules can't be read or compared. */
  | "module-class"
  /** More combinations than `maxCombinations`, more conditions on one box than are combined, or more stylesheets in one layer than are ordered. */
  | "combinations"
  /** The replay's model doesn't reproduce the element as it is, so nothing it says would count. */
  | "unmodelled"
  /** The file wouldn't translate. */
  | "translate"
  /**
   * A component imported from a project path that resolves to no source file, or to one where the replay reads
   * no component by that name; a stylesheet's `@import` from the root that neither the project's root nor its
   * public folder holds, or one that names a folder; or a stylesheet that can't be read.
   */
  | "import"
  /** A file given as a caller that isn't a source file the replay can read. */
  | "file";

export interface NotFollowed {
  file: string;
  line: number;
  component?: string;
  reason: NotFollowedReason;
  detail: string;
  /** The caller's class site this leaves unproved, which `refuseFindings` holds when given the row as `unresolved`. */
  site?: { line: number; attribute?: string };
  /** That site as `siteKey` names it. */
  siteKey?: string;
  /** The component sites the classes reach by the path not followed: converting one of them is unproved too. */
  componentSites?: SiteRef[];
}

/** A class site, where the replay read it and as `siteKey` names it. */
export interface SiteRef {
  file: string;
  line: number;
  key: string;
}

export interface ReplayReport {
  layerOrder: string[];
  components: IndexedComponent[];
  /** Caller and component sites compared, value by value. */
  pairs: number;
  findings: ReplayFinding[];
  notFollowed: NotFollowed[];
  /** Imports the Modules it read make of paths the site serves from elsewhere (servedElsewhere): not followed, by choice. */
  elsewhere?: UnreadImport[];
}

type ReplayContext = MigrateContext & VerifyContext;

// Class trees with what a component adds: where the caller's classes go, cva calls, Module reads.

type Piece =
  /**
   * `stays`: a string outside any class site, which a migration leaves a utility, and where it's written. `file`: the
   * file it's written in, whose imports say which classes are the project's there (fileClasses).
   */
  | { kind: "leaf"; leaf: Leaf; cva?: string; stays?: { file: string; line: number }; file?: string }
  /** Where the caller's classes go. */
  | { kind: "slot" }
  /** A Module class, and the sheet its binding reads. */
  | { kind: "module"; text: string; binding: string; name: string; path: string }
  | { kind: "opaque"; text: string; mentions?: boolean }
  /** The enclosing component's own class prop, passed on. */
  | { kind: "forwarded"; text: string };

type Tree =
  | { kind: "piece"; piece: Piece }
  | { kind: "all"; items: Tree[] }
  | { kind: "either"; items: Tree[] }
  | { kind: "maybe"; item: Tree }
  | { kind: "cva"; call: CvaCall };

const EMPTY: Tree = { kind: "all", items: [] };

interface CvaDef {
  name: string;
  base: Tree;
  variants: Map<string, Map<string, Tree>>;
  compounds: { when: Map<string, string[]>; tree: Tree }[];
  defaults: Map<string, string>;
}

type Pick = { key: string } | { prop: string; fallback?: string } | { any: true };

interface CvaCall {
  def: CvaDef;
  picks: Map<string, Pick>;
  /** Whether the class prop is passed to the call, so it comes last. */
  slot: boolean;
  extra: Tree[];
}

/** What a caller's element says for each prop: a literal, or something known only at run time. */
type Attrs = Map<string, { key: string } | { dynamic: true }>;

interface Parsed {
  file: string;
  rel: string;
  source: string;
  sf: ts.SourceFile;
  read: ReadResult;
  /**
   * Local name to the project source file it's imported from and the name that file exports, `*` for a
   * namespace: any source file in the project, among the files given or not.
   */
  imports: Map<string, { file: string; name: string }>;
  /** Local name to the path it's imported from, where that path is the project's and resolves to no source file. */
  unresolved: Map<string, string>;
  /** Local name to the path it's imported from, where that's outside the project's code: a package, or a file that isn't a script. */
  outside: Map<string, string>;
  /** A Module's binding to its stylesheet. */
  modules: Map<string, string>;
  own: Set<string>;
}

interface Definition {
  parsed: Parsed;
  name: string;
  line: number;
  fn?: ts.FunctionLikeDeclaration;
  alias?: string;
  /** Prop to the local name it's destructured as. */
  locals: Map<string, string>;
  /** Local name to prop. */
  bindings: Map<string, string>;
  /** Prop to the literal it defaults to. */
  defaults: Map<string, string>;
  /** The rest element of a destructured parameter. */
  rest?: string;
  /** A parameter taken whole: `props`. */
  whole?: string;
  /** Props the parameter itself destructures. */
  paramProps: Set<string>;
  /** The rest elements of the body's destructurings of the props (`const { a, ...rest } = props`), what each is of, and the props it leaves out. */
  bodyRests: { rest: string; from: string; props: Set<string> }[];
  /** The body's own destructurings of the props, read as the parameter's would be. */
  destructured: Set<ts.Node>;
}

interface SiteInfo {
  site: Site;
  tree: Tree;
  /** The element the classes land on, and the attribute: the site's own, or where a spread puts them. */
  tag: string;
  attribute: string;
}

/** A site that puts the prop on another project component, which takes it as `attribute`. */
interface Forward extends SiteInfo {
  target: Definition;
  element: ts.JsxOpeningLikeElement;
}

interface ComponentInfo {
  def: Definition;
  prop: string;
  sites: SiteInfo[];
  forwards: Forward[];
  /** Whether the prop can reach an element through a props spread. */
  spread: boolean;
  /** Where the prop goes that the replay can't follow. */
  unreached: { line: number; text: string }[];
  /** Where the prop is passed on to a component imported from a project path the replay can't follow, and why; `key`, that class site's siteKey. */
  unresolved: { line: number; tag: string; attribute: string; why: string; key?: string }[];
}

interface SiteStatus {
  converts: boolean;
  held?: string;
  refused?: string;
}

const SOURCE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];
const TAILWIND_LAYERS = ["theme", "base", "components", "utilities"];
const UTILITIES = "utilities";
const CLASS_ATTRIBUTE = /^(?:className|class|[a-zA-Z]+ClassName)$/;
const SHEET_GAP = 100_000_000;

/**
 * The cascade's layers, lowest first, as a project's stylesheet declares them, following its `@import`s
 * (Tailwind's own among them), then the config's.
 */
export function readLayerOrder(config: MigrateConfig): string[] {
  const order: string[] = [];
  const add = (name: string) => {
    if (name && !order.includes(name)) order.push(name);
  };
  try {
    readStylesheet(resolve(config.root, config.stylesheet), resolve(config.root), rootOptions(config)).layers.forEach(add);
  } catch {
    // No stylesheet to read: Tailwind's own order below.
  }
  if (!order.includes("utilities")) TAILWIND_LAYERS.forEach(add);
  for (const row of config.layers ?? []) add(row.layer);
  return order;
}

export function replay(context: ReplayContext, options: ReplayOptions): ReplayReport {
  const { config, oracle, typescript: t } = context;
  const root = resolve(config.root);
  const classProps = options.classProps ?? ["className"];
  const cap = options.maxCombinations ?? 64;
  const mergeFunctions = config.mergeFunctions ?? ["cn"];
  const joinFunctions = config.joinFunctions ?? ["clsx", "classnames"];
  const passThrough = new Set(config.passThrough ?? []);
  const files = options.files.map((file) => resolve(root, file));
  const fileSet = new Set(files);

  const layerOrder = [...(options.layerOrder ?? readLayerOrder(config))];
  if (!layerOrder.includes("utilities")) layerOrder.push("utilities");
  for (const row of config.layers ?? []) if (!layerOrder.includes(row.layer)) layerOrder.push(row.layer);
  const toRel = (file: string) => relative(root, file).split(sep).join("/");
  const layerOfFile = (file: string) => {
    const path = toRel(file);
    return config.layers?.find((row) => row.match.test(path))?.layer;
  };

  const notFollowed: NotFollowed[] = [];
  const noted = new Map<string, NotFollowed>();
  /** A row, once: the one already listed where it's the same. Component sites it reaches add to it. */
  const note = (row: NotFollowed, reaching: SiteRef[] = []): NotFollowed => {
    const key = JSON.stringify([row.file, row.line, row.reason, row.detail]);
    let kept = noted.get(key);
    if (!kept) {
      kept = row;
      noted.set(key, kept);
      notFollowed.push(kept);
    }
    for (const ref of reaching) {
      const list = (kept.componentSites ??= []);
      if (!list.some((each) => each.file === ref.file && each.key === ref.key)) list.push(ref);
    }
    return kept;
  };

  // Files.

  const parsedFiles = new Map<string, Parsed>();
  const lineOf = (parsed: Parsed, node: ts.Node) => parsed.sf.getLineAndCharacterOfPosition(node.getStart(parsed.sf)).line + 1;
  const keyOf = (parsed: Parsed, node: ts.Node) => siteKey(node, parsed.sf, t);

  const aliased = (spec: string): string | undefined => {
    for (const [prefix, target] of Object.entries(config.aliases ?? {})) {
      if (spec.startsWith(prefix)) return resolve(root, `${target}${spec.slice(prefix.length)}`);
    }
    return undefined;
  };
  const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
  const existing = new Map<string, boolean>();
  const exists = (path: string) => {
    if (!existing.has(path)) existing.set(path, !path.split(sep).includes("node_modules") && SOURCE_EXTENSIONS.includes(extname(path)) && isFile(path));
    return existing.get(path)!;
  };
  /** The path an import names in the project: through an alias, or from the file. Undefined for a bare name. */
  const pathOf = (from: string, spec: string) => aliased(spec) ?? (spec.startsWith(".") ? resolve(dirname(from), spec) : undefined);
  /**
   * The project source file an import names, among the files given or not: the path, the path with a
   * source extension or a folder's index, or the `.ts` or `.tsx` file a `.js` path names. A file in a
   * node_modules is a package's, not the project's.
   */
  const resolveSource = (from: string, spec: string): string | undefined => {
    const base = pathOf(from, spec);
    if (!base) return undefined;
    const compiled = /\.jsx?$/.test(base) ? [".ts", ".tsx"].map((ext) => base.replace(/\.jsx?$/, ext)) : [];
    const candidates = [base, ...compiled, ...SOURCE_EXTENSIONS.map((ext) => `${base}${ext}`), ...SOURCE_EXTENSIONS.map((ext) => join(base, `index${ext}`))];
    return candidates.find((candidate) => fileSet.has(candidate) || exists(candidate));
  };
  const packages = new Map<string, boolean>();
  /** Whether a bare import names a package: one of Node's own, or one installed in a node_modules at or above the file. */
  const isPackage = (from: string, spec: string): boolean => {
    if (isBuiltin(spec)) return true;
    const name = /^(?:@[^/@.][^/]*\/[^/]+|[^/@.][^/]*)/.exec(spec)?.[0];
    if (!name) return false;
    const key = `${dirname(from)}\u0000${name}`;
    if (!packages.has(key)) {
      let found = false;
      for (let dir = dirname(from); !found; dir = dirname(dir)) {
        found = existsSync(join(dir, "node_modules", name));
        if (dirname(dir) === dir) break;
      }
      packages.set(key, found);
    }
    return packages.get(key)!;
  };
  /**
   * Whether an import that resolves to no source file names something outside the project's code, whose
   * components the replay doesn't read: a package, or a file that isn't a script (an image).
   */
  const outsideCode = (from: string, spec: string): boolean => {
    const path = pathOf(from, spec);
    return path ? !/\.[cm]?[jt]sx?$/.test(path) && isFile(path) : isPackage(from, spec);
  };

  // The callers: each file given that's a source file, among the project's files or not. Any other is listed.
  const callerFiles: string[] = [];
  for (const path of options.callers ?? options.files) {
    const file = resolve(root, path);
    const why = !SOURCE_EXTENSIONS.includes(extname(file)) ? "isn't a .tsx, .ts, .jsx or .js file" : !isFile(file) ? "doesn't exist" : undefined;
    if (why) note({ file: toRel(file), line: 0, reason: "file", detail: `${toRel(file)} ${why}, so no caller in it is replayed` });
    else if (!callerFiles.includes(file)) callerFiles.push(file);
  }

  const KINDS: Record<string, ts.ScriptKind> = { ".ts": t.ScriptKind.TS, ".js": t.ScriptKind.JS, ".jsx": t.ScriptKind.JSX };

  const parse = (file: string): Parsed => {
    const seen = parsedFiles.get(file);
    if (seen) return seen;
    const source = readFileSync(file, "utf8");
    const sf = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, KINDS[extname(file)] ?? t.ScriptKind.TSX);
    const read = readSites(t, sf, { mergeFunctions, joinFunctions });
    const imports = new Map<string, { file: string; name: string }>();
    const unresolved = new Map<string, string>();
    const outside = new Map<string, string>();
    const modules = new Map<string, string>();
    for (const statement of sf.statements) {
      if (!t.isImportDeclaration(statement) || !t.isStringLiteral(statement.moduleSpecifier)) continue;
      const spec = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (!clause) continue;
      if (spec.endsWith(".module.css")) {
        const path = sheetPath(config, spec, dirname(file));
        const binding = clause.name ?? (clause.namedBindings && t.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name : undefined);
        if (path && binding) modules.set(binding.text, path);
        continue;
      }
      const target = resolveSource(file, spec);
      const elsewhere = !target && outsideCode(file, spec);
      const add = (local: string, name: string) => {
        if (target) imports.set(local, { file: target, name });
        else if (elsewhere) outside.set(local, spec);
        else unresolved.set(local, spec);
      };
      if (clause.name) add(clause.name.text, "default");
      const named = clause.namedBindings;
      if (named && t.isNamespaceImport(named)) add(named.name.text, "*");
      else if (named) for (const element of named.elements) add(element.name.text, (element.propertyName ?? element.name).text);
    }
    const parsed: Parsed = { file, rel: toRel(file), source, sf, read, imports, unresolved, outside, modules, own: ownProperties(source) };
    parsedFiles.set(file, parsed);
    return parsed;
  };

  // Component definitions, and what each file exports.

  const definitionsCache = new Map<string, Map<string, Definition>>();
  const definitions = (parsed: Parsed): Map<string, Definition> => {
    const seen = definitionsCache.get(parsed.file);
    if (seen) return seen;
    const out = new Map<string, Definition>();
    const unwrapComponent = (expression: ts.Expression): ts.FunctionLikeDeclaration | string | undefined => {
      let inner = expression;
      while (t.isParenthesizedExpression(inner) || t.isAsExpression(inner) || t.isSatisfiesExpression(inner)) inner = inner.expression;
      if (t.isArrowFunction(inner) || t.isFunctionExpression(inner)) return inner;
      if (t.isCallExpression(inner) && /(?:^|\.)(?:forwardRef|memo)$/.test(inner.expression.getText(parsed.sf)) && inner.arguments[0]) {
        return unwrapComponent(inner.arguments[0]);
      }
      if (t.isIdentifier(inner)) return inner.text;
      return undefined;
    };
    const visit = (node: ts.Node) => {
      let name: string | undefined;
      let found: ts.FunctionLikeDeclaration | string | undefined;
      if (t.isFunctionDeclaration(node) && node.name && node.body) {
        name = node.name.text;
        found = node;
      } else if (t.isVariableDeclaration(node) && t.isIdentifier(node.name) && node.initializer) {
        name = node.name.text;
        found = unwrapComponent(node.initializer);
      }
      if (name && found && /^[A-Z]/.test(name) && !out.has(name)) {
        const definition: Definition = {
          parsed,
          name,
          line: lineOf(parsed, node),
          locals: new Map(),
          bindings: new Map(),
          defaults: new Map(),
          paramProps: new Set(),
          bodyRests: [],
          destructured: new Set(),
        };
        if (typeof found === "string") definition.alias = found;
        else {
          definition.fn = found;
          /** One destructuring of the props, the parameter's or the body's; the props it names, and its rest. */
          const destructure = (pattern: ts.ObjectBindingPattern, holds: (prop: string) => boolean) => {
            const props = new Set<string>();
            let rest: string | undefined;
            /** A prop this destructuring reads that an earlier one already named: a second read of it. */
            let again = false;
            for (const element of pattern.elements) {
              if (element.dotDotDotToken) {
                if (t.isIdentifier(element.name)) rest = element.name.text;
                continue;
              }
              const prop = element.propertyName ? propertyKey(element.propertyName, parsed.sf) : t.isIdentifier(element.name) ? element.name.text : undefined;
              if (prop === undefined) continue;
              props.add(prop);
              if (holds(prop) && definition.locals.has(prop)) again = true;
              if (!t.isIdentifier(element.name) || !holds(prop) || definition.locals.has(prop)) continue;
              definition.locals.set(prop, element.name.text);
              definition.bindings.set(element.name.text, prop);
              if (element.initializer && t.isStringLiteralLike(element.initializer)) definition.defaults.set(prop, element.initializer.text);
            }
            return { props, rest, again };
          };
          const parameter = found.parameters[0];
          if (parameter && t.isObjectBindingPattern(parameter.name)) {
            const { props, rest } = destructure(parameter.name, () => true);
            definition.paramProps = props;
            if (rest) definition.rest = rest;
          } else if (parameter && t.isIdentifier(parameter.name)) definition.whole = parameter.name.text;
          // The body's own destructurings of the props, in its top-level statements, as the parameter's:
          // `const { className, ...rest } = props`, in a plain function or inside forwardRef or memo.
          if (found.body && t.isBlock(found.body) && (definition.whole || definition.rest)) {
            for (const statement of found.body.statements) {
              if (!t.isVariableStatement(statement)) continue;
              for (const declaration of statement.declarationList.declarations) {
                const from = declaration.initializer && unwrap(declaration.initializer);
                if (!t.isObjectBindingPattern(declaration.name) || !from || !t.isIdentifier(from) || !holdsProps(definition, from.text)) continue;
                const holder = from.text;
                const { props, rest, again } = destructure(declaration.name, (prop) => carries(definition, holder, prop));
                // A second destructuring of a prop an earlier one named isn't read as the prop's own: what it
                // reads is a read the replay doesn't follow, listed as opaque where the prop is replayed.
                if (!again) definition.destructured.add(declaration);
                if (rest) definition.bodyRests.push({ rest, from: holder, props });
              }
            }
          }
        }
        out.set(name, definition);
      }
      t.forEachChild(node, visit);
    };
    visit(parsed.sf);
    // `const Shown = memo(Panel)` is Panel.
    for (const [name, definition] of out) {
      let target = definition;
      const seenNames = new Set([name]);
      while (target.alias && !seenNames.has(target.alias)) {
        seenNames.add(target.alias);
        const next = out.get(target.alias);
        if (!next) break;
        target = next;
      }
      if (target.alias) out.delete(name);
      else if (target !== definition) out.set(name, target);
    }
    definitionsCache.set(parsed.file, out);
    return out;
  };

  interface Exports {
    /**
     * `outside`: the path it's re-exported from, where that's outside the project's code (a package, a file that
     * isn't a script); `unresolved`: the project path it's re-exported from, where that resolves to no source file.
     * A namespace (`export * as ns from`) is the name `*` of its file.
     */
    named: Map<string, { local?: string; from?: { file: string; name: string }; outside?: string; unresolved?: string }>;
    stars: string[];
    /** The paths of `export *` from outside the project's code. */
    outsideStars: string[];
    /** The project paths of `export *` that resolve to no source file. */
    unresolvedStars: string[];
  }
  const exportsCache = new Map<string, Exports>();
  const exportsOf = (parsed: Parsed): Exports => {
    const seen = exportsCache.get(parsed.file);
    if (seen) return seen;
    const named: Exports["named"] = new Map();
    const stars: string[] = [];
    const outsideStars: string[] = [];
    const unresolvedStars: string[] = [];
    const isExported = (node: ts.Node) => (t.getCombinedModifierFlags(node as ts.Declaration) & t.ModifierFlags.Export) !== 0;
    const isDefault = (node: ts.Node) => (t.getCombinedModifierFlags(node as ts.Declaration) & t.ModifierFlags.Default) !== 0;
    for (const statement of parsed.sf.statements) {
      if ((t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement)) && statement.name && isExported(statement)) {
        named.set(isDefault(statement) ? "default" : statement.name.text, { local: statement.name.text });
      } else if (t.isVariableStatement(statement) && isExported(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (t.isIdentifier(declaration.name)) named.set(declaration.name.text, { local: declaration.name.text });
        }
      } else if (t.isExportAssignment(statement) && t.isIdentifier(statement.expression)) {
        named.set("default", { local: statement.expression.text });
      } else if (t.isExportDeclaration(statement)) {
        const spec = statement.moduleSpecifier && t.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
        const from = spec === undefined ? undefined : resolveSource(parsed.file, spec);
        const outside = spec !== undefined && !from && outsideCode(parsed.file, spec) ? spec : undefined;
        const unresolved = spec !== undefined && !from && !outside ? spec : undefined;
        if (!statement.exportClause) {
          if (from) stars.push(from);
          else if (outside) outsideStars.push(outside);
          else if (unresolved) unresolvedStars.push(unresolved);
        } else if (t.isNamespaceExport(statement.exportClause)) {
          const name = statement.exportClause.name.text;
          if (from) named.set(name, { from: { file: from, name: "*" } });
          else if (outside) named.set(name, { outside });
          else if (unresolved) named.set(name, { unresolved });
        } else if (t.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            const inner = (element.propertyName ?? element.name).text;
            if (statement.moduleSpecifier) {
              if (from) named.set(element.name.text, { from: { file: from, name: inner } });
              else if (outside) named.set(element.name.text, { outside });
              else if (unresolved) named.set(element.name.text, { unresolved });
            } else named.set(element.name.text, { local: inner });
          }
        }
      }
    }
    const out = { named, stars, outsideStars, unresolvedStars };
    exportsCache.set(parsed.file, out);
    return out;
  };

  const resolveExport = (file: string, name: string, seen = new Set<string>()): Definition | undefined => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const parsed = parse(file);
    const row = exportsOf(parsed).named.get(name);
    if (row?.local) {
      const local = definitions(parsed).get(row.local);
      if (local) return local;
      const imported = parsed.imports.get(row.local);
      if (imported && imported.name !== "*") return resolveExport(imported.file, imported.name, seen);
      return undefined;
    }
    if (row?.from) return row.from.name === "*" ? undefined : resolveExport(row.from.file, row.from.name, seen);
    if (row) return undefined;
    for (const star of exportsOf(parsed).stars) {
      const found = resolveExport(star, name, seen);
      if (found) return found;
    }
    return undefined;
  };

  /**
   * Whether a name a project file exports comes from outside the project's code, re-exported on the way:
   * `export { Check } from "@example/glyphs"`, an import of it exported again, or an `export *` from a package
   * where no project file it re-exports gives the name, and no `export *` on the way resolves to nothing, which
   * could give it too. Such a component is a package's.
   */
  const exportedFromOutside = (file: string, name: string, seen = new Set<string>()): boolean => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const parsed = parse(file);
    const exports = exportsOf(parsed);
    const row = exports.named.get(name);
    if (row?.outside) return true;
    if (row?.from) return row.from.name !== "*" && exportedFromOutside(row.from.file, row.from.name, seen);
    if (row?.local) {
      if (parsed.outside.has(row.local)) return true;
      const imported = parsed.imports.get(row.local);
      return imported !== undefined && imported.name !== "*" && exportedFromOutside(imported.file, imported.name, seen);
    }
    // `export *` passes on no default, and a name a project file gives is that file's.
    if (row || name === "default") return false;
    // A package's name passed on through a project file is the package's only where no `export *` on the way, here
    // or past another of this file's, resolves to nothing, which could give it too.
    for (const star of exports.stars) {
      if (exportedFromOutside(star, name, seen)) return lostStar(file) === undefined;
      if (exportsName(star, name)) return false;
    }
    return exports.outsideStars.length > 0 && lostStar(file) === undefined;
  };

  /**
   * The first `export *` a project file passes on from a project path that resolves to no source file, its own or
   * one of its `export *` files': a name none of them gives may come from there.
   */
  const lostStar = (file: string, seen = new Set<string>()): { file: string; spec: string } | undefined => {
    if (seen.has(file)) return undefined;
    seen.add(file);
    const exports = exportsOf(parse(file));
    const spec = exports.unresolvedStars[0];
    if (spec !== undefined) return { file, spec };
    for (const star of exports.stars) {
      const found = lostStar(star, seen);
      if (found) return found;
    }
    return undefined;
  };

  /**
   * Where a name a project file exports is lost on the way: re-exported or imported from a project path that
   * resolves to no source file, or, where no file on the way gives it, past an `export *` that does (lostStar).
   */
  const lostOrigin = (file: string, name: string, seen = new Set<string>()): { file: string; spec: string } | undefined => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const parsed = parse(file);
    const exports = exportsOf(parsed);
    const row = exports.named.get(name);
    if (row?.unresolved) return { file, spec: row.unresolved };
    if (row?.from) return row.from.name === "*" ? undefined : lostOrigin(row.from.file, row.from.name, seen);
    if (row?.local) {
      const spec = parsed.unresolved.get(row.local);
      if (spec !== undefined) return { file, spec };
      const imported = parsed.imports.get(row.local);
      return imported && imported.name !== "*" ? lostOrigin(imported.file, imported.name, seen) : undefined;
    }
    if (row || name === "default") return undefined;
    for (const star of exports.stars) if (exportsName(star, name)) return lostOrigin(star, name, seen);
    return lostStar(file);
  };

  /**
   * The project file a name a project file exports stands for as a namespace: `export * as ns from`, or
   * `import * as ns` exported again, followed through re-exports. Undefined for anything else.
   */
  const namespaceOf = (file: string, name: string, seen = new Set<string>()): string | undefined => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const parsed = parse(file);
    const exports = exportsOf(parsed);
    const row = exports.named.get(name);
    if (row?.from) return row.from.name === "*" ? row.from.file : namespaceOf(row.from.file, row.from.name, seen);
    if (row?.local) {
      const imported = parsed.imports.get(row.local);
      if (!imported) return undefined;
      return imported.name === "*" ? imported.file : namespaceOf(imported.file, imported.name, seen);
    }
    if (row || name === "default") return undefined;
    for (const star of exports.stars) {
      const found = namespaceOf(star, name, seen);
      if (found) return found;
    }
    return undefined;
  };

  /** Whether a project file exports a name at all, as anything. */
  const exportsName = (file: string, name: string, seen = new Set<string>()): boolean => {
    if (seen.has(file)) return false;
    seen.add(file);
    const exports = exportsOf(parse(file));
    if (exports.named.has(name)) return true;
    return name !== "default" && exports.stars.some((star) => exportsName(star, name, seen));
  };

  /** The project component a JSX tag names in a file, if it names one. */
  const resolveTag = (parsed: Parsed, tag: string): Definition | undefined => {
    const dot = tag.indexOf(".");
    if (dot < 0) {
      const local = definitions(parsed).get(tag);
      if (local) return local;
      const imported = parsed.imports.get(tag);
      return imported && imported.name !== "*" ? resolveExport(imported.file, imported.name) : undefined;
    }
    const imported = parsed.imports.get(tag.slice(0, dot));
    const member = tag.slice(dot + 1);
    if (!imported || member.includes(".")) return undefined;
    const space = imported.name === "*" ? imported.file : namespaceOf(imported.file, imported.name);
    return space === undefined ? undefined : resolveExport(space, member);
  };

  /**
   * Why a tag `resolveTag` doesn't follow is the project's all the same: it's imported from a project path
   * that resolves to no source file, it may come from one through a re-export, or it's imported from a file
   * where the replay reads no component the tag names. Undefined for a tag declared in the file, one from
   * outside the project's code (a project file passing on a package's component included), or one the config
   * passes through.
   */
  const unfollowedImport = (parsed: Parsed, tag: string): string | undefined => {
    if (passThrough.has(tag) || definitions(parsed).has(tag)) return undefined;
    const [name, member] = tag.split(".");
    const spec = parsed.unresolved.get(name!);
    if (spec !== undefined) return `${name} is imported from "${spec}", which resolves to no source file`;
    const imported = parsed.imports.get(name!);
    if (!imported) return undefined;
    // A namespace's member is its file's export; anything else is the import's own name.
    const space = imported.name === "*" ? imported.file : member !== undefined ? namespaceOf(imported.file, imported.name) : undefined;
    const [file, exported]: [string, string | undefined] = space !== undefined ? [space, member] : [imported.file, imported.name];
    if (exported && exportedFromOutside(file, exported)) return undefined;
    const lost = exported ? lostOrigin(file, exported) : undefined;
    if (lost) return `${tag} may come from "${lost.spec}" in ${toRel(lost.file)}, which resolves to no source file`;
    return `the replay reads no component ${tag} names in ${toRel(file)}`;
  };

  const exportedDefinitions = (parsed: Parsed): Set<Definition> => {
    const out = new Set<Definition>();
    for (const name of exportsOf(parsed).named.keys()) {
      const found = resolveExport(parsed.file, name);
      if (found && found.parsed === parsed) out.add(found);
    }
    return out;
  };

  // cva: a function a file declares with `cva(base, { variants, compoundVariants, defaultVariants })`.

  let synthetic = 0;
  const syntheticLeaf = (text: string, start: number, end: number): Leaf => ({
    id: -++synthetic,
    start,
    end,
    text,
    tokens: text.split(/\s+/).filter(Boolean),
    form: "string",
    interpolated: false,
  });
  const propertyKey = (name: ts.PropertyName, sf: ts.SourceFile): string | undefined =>
    t.isIdentifier(name) || t.isStringLiteralLike(name) || t.isNumericLiteral(name) ? name.text : t.isComputedPropertyName(name) ? undefined : name.getText(sf);
  const literalKey = (node: ts.Expression): string | undefined => {
    if (t.isStringLiteralLike(node) || t.isNumericLiteral(node)) return node.text;
    if (node.kind === t.SyntaxKind.TrueKeyword) return "true";
    if (node.kind === t.SyntaxKind.FalseKeyword) return "false";
    return undefined;
  };
  const unwrap = (node: ts.Expression): ts.Expression => {
    let inner = node;
    while (t.isParenthesizedExpression(inner) || t.isAsExpression(inner) || t.isSatisfiesExpression(inner) || t.isNonNullExpression(inner)) inner = inner.expression;
    return inner;
  };
  /** A Module class: `styles.x`, or `styles["x"]` with a plain string. A computed key is read as any other expression. */
  const moduleRead = (parsed: Parsed, text: string): Piece | undefined => {
    const read = memberReadOf(t, text);
    const sheet = read && parsed.modules.get(read.binding);
    if (!read || read.name === undefined || !sheet) return undefined;
    return { kind: "module", text: text.trim(), binding: read.binding, name: read.name, path: resolve(sheet) };
  };

  const valueTree = (parsed: Parsed, sf: ts.SourceFile, node: ts.Expression, cva: string): Tree => {
    const inner = unwrap(node);
    if (t.isStringLiteralLike(inner)) return { kind: "piece", piece: { kind: "leaf", leaf: syntheticLeaf(inner.text, inner.getStart(sf), inner.end), cva, file: parsed.file } };
    if (t.isArrayLiteralExpression(inner)) return { kind: "all", items: inner.elements.map((element) => valueTree(parsed, sf, element, cva)) };
    if (inner.kind === t.SyntaxKind.NullKeyword || inner.kind === t.SyntaxKind.FalseKeyword || (t.isIdentifier(inner) && inner.text === "undefined")) return EMPTY;
    const text = inner.getText(sf);
    const read = moduleRead(parsed, text);
    return { kind: "piece", piece: read ?? { kind: "opaque", text } };
  };

  const cvaCache = new Map<string, Map<string, CvaDef>>();
  const cvaDefs = (parsed: Parsed): Map<string, CvaDef> => {
    const seen = cvaCache.get(parsed.file);
    if (seen) return seen;
    const out = new Map<string, CvaDef>();
    const names = new Set(["cva"]);
    for (const statement of parsed.sf.statements) {
      if (!t.isImportDeclaration(statement) || !t.isStringLiteral(statement.moduleSpecifier)) continue;
      if (statement.moduleSpecifier.text !== "class-variance-authority") continue;
      const named = statement.importClause?.namedBindings;
      if (named && t.isNamedImports(named)) {
        for (const element of named.elements) if ((element.propertyName ?? element.name).text === "cva") names.add(element.name.text);
      }
    }
    const visit = (node: ts.Node) => {
      if (t.isVariableDeclaration(node) && t.isIdentifier(node.name) && node.initializer) {
        const call = unwrap(node.initializer);
        if (t.isCallExpression(call) && t.isIdentifier(call.expression) && names.has(call.expression.text)) {
          const name = node.name.text;
          const sf = parsed.sf;
          const def: CvaDef = { name, base: call.arguments[0] ? valueTree(parsed, sf, call.arguments[0], name) : EMPTY, variants: new Map(), compounds: [], defaults: new Map() };
          const options = call.arguments[1] && unwrap(call.arguments[1]);
          if (options && t.isObjectLiteralExpression(options)) {
            for (const property of options.properties) {
              if (!t.isPropertyAssignment(property)) continue;
              const key = propertyKey(property.name, sf);
              const value = unwrap(property.initializer);
              if (key === "variants" && t.isObjectLiteralExpression(value)) {
                for (const variant of value.properties) {
                  if (!t.isPropertyAssignment(variant)) continue;
                  const variantName = propertyKey(variant.name, sf);
                  const choices = unwrap(variant.initializer);
                  if (!variantName || !t.isObjectLiteralExpression(choices)) continue;
                  const map = new Map<string, Tree>();
                  for (const choice of choices.properties) {
                    if (!t.isPropertyAssignment(choice)) continue;
                    const choiceName = propertyKey(choice.name, sf);
                    if (choiceName !== undefined) map.set(choiceName, valueTree(parsed, sf, choice.initializer, name));
                  }
                  def.variants.set(variantName, map);
                }
              } else if (key === "compoundVariants" && t.isArrayLiteralExpression(value)) {
                for (const item of value.elements) {
                  const compound = unwrap(item);
                  if (!t.isObjectLiteralExpression(compound)) continue;
                  const when = new Map<string, string[]>();
                  let tree: Tree = EMPTY;
                  for (const part of compound.properties) {
                    if (!t.isPropertyAssignment(part)) continue;
                    const partName = propertyKey(part.name, sf);
                    if (partName === undefined) continue;
                    const partValue = unwrap(part.initializer);
                    if (partName === "class" || partName === "className") tree = valueTree(parsed, sf, partValue, name);
                    else if (t.isArrayLiteralExpression(partValue)) when.set(partName, partValue.elements.map((element) => literalKey(unwrap(element))).filter((k): k is string => k !== undefined));
                    else {
                      const literal = literalKey(partValue);
                      if (literal !== undefined) when.set(partName, [literal]);
                    }
                  }
                  def.compounds.push({ when, tree });
                }
              } else if (key === "defaultVariants" && t.isObjectLiteralExpression(value)) {
                for (const row of value.properties) {
                  if (!t.isPropertyAssignment(row)) continue;
                  const rowName = propertyKey(row.name, sf);
                  const literal = literalKey(unwrap(row.initializer));
                  if (rowName !== undefined && literal !== undefined) def.defaults.set(rowName, literal);
                }
              }
            }
          }
          out.set(name, def);
        }
      }
      t.forEachChild(node, visit);
    };
    visit(parsed.sf);
    cvaCache.set(parsed.file, out);
    return out;
  };

  /** A call to a file's cva function, read from its text: which variant each argument picks. */
  const cvaCall = (parsed: Parsed, text: string, definition: Definition | undefined, local: string | undefined): CvaCall | undefined => {
    const head = /^\s*([A-Za-z_$][\w$]*)\s*\(/.exec(text);
    const def = head && cvaDefs(parsed).get(head[1]!);
    if (!def) return undefined;
    const sf = t.createSourceFile("call.tsx", `(${text});`, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
    const statement = sf.statements[0];
    if (!statement || !t.isExpressionStatement(statement)) return undefined;
    const call = unwrap(statement.expression);
    if (!t.isCallExpression(call)) return undefined;
    const picks = new Map<string, Pick>();
    const extra: Tree[] = [];
    let slot = false;
    const argument = call.arguments[0] && unwrap(call.arguments[0]);
    const anything = () => {
      for (const variant of def.variants.keys()) picks.set(variant, { any: true });
    };
    if (argument && !t.isObjectLiteralExpression(argument)) {
      anything();
      extra.push({ kind: "piece", piece: { kind: "opaque", text: argument.getText(sf) } });
    } else if (argument && t.isObjectLiteralExpression(argument)) {
      for (const property of argument.properties) {
        let name: string | undefined;
        let value: ts.Expression | undefined;
        if (t.isShorthandPropertyAssignment(property)) {
          name = property.name.text;
          value = property.name;
        } else if (t.isPropertyAssignment(property)) {
          name = propertyKey(property.name, sf);
          value = unwrap(property.initializer);
        } else {
          anything();
          extra.push({ kind: "piece", piece: { kind: "opaque", text: property.getText(sf) } });
          continue;
        }
        if (name === undefined || value === undefined) continue;
        if (name === "class" || name === "className") {
          const valueText = value.getText(sf);
          if (local !== undefined && valueText === local) slot = true;
          else if (t.isStringLiteralLike(value)) extra.push({ kind: "piece", piece: { kind: "leaf", leaf: syntheticLeaf(value.text, 0, 0), cva: def.name, file: parsed.file } });
          else extra.push({ kind: "piece", piece: moduleRead(parsed, valueText) ?? { kind: "opaque", text: valueText, mentions: local !== undefined && mentions(valueText, local) } });
          continue;
        }
        if (!def.variants.has(name)) continue;
        const literal = literalKey(value);
        if (literal !== undefined) picks.set(name, { key: literal });
        else if (t.isIdentifier(value) && definition?.bindings.has(value.text)) {
          const prop = definition.bindings.get(value.text)!;
          const fallback = definition.defaults.get(prop);
          picks.set(name, fallback === undefined ? { prop } : { prop, fallback });
        } else picks.set(name, { any: true });
      }
    }
    return { def, picks, slot, extra };
  };

  /** A cva call as a tree, given what the caller's element says. Without a caller, every variant. */
  const cvaTree = (call: CvaCall, attrs: Attrs | undefined): Tree => {
    const items: Tree[] = [call.def.base];
    const chosen = new Map<string, string[]>();
    for (const [variant, values] of call.def.variants) {
      const pick = call.picks.get(variant);
      const fallback = call.def.defaults.get(variant);
      const byDefault = fallback === undefined ? [] : [fallback];
      let keys: string[] | null;
      if (!pick) keys = byDefault;
      else if ("key" in pick) keys = [pick.key];
      else if ("prop" in pick) {
        const given = attrs?.get(pick.prop);
        if (!attrs) keys = null;
        else if (!given) keys = pick.fallback !== undefined ? [pick.fallback] : byDefault;
        else keys = "key" in given ? [given.key] : null;
      } else keys = null;
      const list = keys ?? [...values.keys()];
      chosen.set(variant, list);
      const trees = list.map((key) => values.get(key) ?? EMPTY);
      if (trees.length === 1) items.push(trees[0]!);
      else if (trees.length > 1) items.push({ kind: "either", items: trees });
    }
    for (const compound of call.def.compounds) {
      let possible = true;
      let certain = true;
      for (const [variant, allowed] of compound.when) {
        const list = chosen.get(variant);
        if (!list) {
          certain = false;
          continue;
        }
        const hits = list.filter((key) => allowed.includes(key));
        if (hits.length === 0) possible = false;
        else if (hits.length < list.length) certain = false;
      }
      if (possible) items.push(certain ? compound.tree : { kind: "maybe", item: compound.tree });
    }
    items.push(...call.extra);
    if (call.slot) items.push({ kind: "piece", piece: { kind: "slot" } });
    return { kind: "all", items };
  };

  const fromClassTree = (tree: ClassTree, opaque: (text: string) => Tree, file: string): Tree => {
    switch (tree.kind) {
      case "literal":
        return { kind: "piece", piece: { kind: "leaf", leaf: tree.leaf, file } };
      case "opaque":
        return opaque(tree.text);
      case "maybe":
        return { kind: "maybe", item: fromClassTree(tree.item, opaque, file) };
      default:
        return { kind: tree.kind, items: tree.items.map((item) => fromClassTree(item, opaque, file)) };
    }
  };

  /** Every combination of pieces that can be on the element at once, up to the cap; null past it. */
  const combos = (tree: Tree, attrs: Attrs | undefined): Piece[][] | null => {
    const go = (node: Tree): Piece[][] | null => {
      switch (node.kind) {
        case "piece":
          return [[node.piece]];
        case "maybe": {
          const inner = go(node.item);
          return inner && [[], ...inner];
        }
        case "either": {
          const out: Piece[][] = [];
          for (const item of node.items) {
            const inner = go(item);
            if (!inner) return null;
            out.push(...inner);
            if (out.length > cap) return null;
          }
          return out;
        }
        case "all": {
          let out: Piece[][] = [[]];
          for (const item of node.items) {
            const inner = go(item);
            if (!inner) return null;
            const next: Piece[][] = [];
            for (const left of out) for (const right of inner) next.push([...left, ...right]);
            if (next.length > cap) return null;
            out = next;
          }
          return out;
        }
        case "cva":
          return go(cvaTree(node.call, attrs));
      }
    };
    const all = go(tree);
    if (!all) return null;
    const seen = new Set<string>();
    return all.filter((combo) => {
      const key = combo.map((piece) => (piece.kind === "leaf" ? `${piece.leaf.start}:${piece.leaf.text}` : piece.kind === "slot" ? "{}" : piece.text)).join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  /** Every piece a tree can hold, cva variants included. */
  const piecesOf = (tree: Tree, attrs: Attrs | undefined): Piece[] => {
    switch (tree.kind) {
      case "piece":
        return [tree.piece];
      case "maybe":
        return piecesOf(tree.item, attrs);
      case "cva":
        return piecesOf(cvaTree(tree.call, attrs), attrs);
      default:
        return tree.items.flatMap((item) => piecesOf(item, attrs));
    }
  };

  // Following what the site reader leaves opaque: joins it can read (a template, a list joined with
  // spaces, a trimmed string), a constant or a function's result from this file or another project file,
  // and what an object, or a list of objects, a file declares holds under a key. A string reached this way
  // is outside every class site, so a migration leaves it a utility: it stays.

  interface Located {
    parsed: Parsed;
    node: ts.Node;
  }
  interface Follow {
    /** The enclosing component's class prop: where the caller's classes go. */
    local?: string;
    /** A caller's own class prop, passed on. */
    forwarded?: string;
    definition?: Definition;
  }

  const declaredIn = (scope: ts.Node, name: string): ts.Node | undefined => {
    let found: ts.Node | undefined;
    const binds = (binding: ts.BindingName): boolean =>
      t.isIdentifier(binding) ? binding.text === name : binding.elements.some((element) => !t.isOmittedExpression(element) && binds(element.name));
    const look = (statement: ts.Statement) => {
      if (t.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) if (binds(declaration.name)) found = declaration;
      } else if ((t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement)) && statement.name?.text === name) found = statement;
    };
    if (t.isSourceFile(scope) || t.isBlock(scope) || t.isModuleBlock(scope)) scope.statements.forEach(look);
    if (t.isFunctionLike(scope)) {
      for (const parameter of scope.parameters) if (binds(parameter.name)) return parameter;
    }
    return found;
  };
  const topLevel = (parsed: Parsed, name: string): ts.Node | undefined => declaredIn(parsed.sf, name);
  const exportedValue = (file: string, name: string, seen = new Set<string>()): Located | undefined => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const parsed = parse(file);
    const row = exportsOf(parsed).named.get(name);
    if (row?.local) {
      const node = topLevel(parsed, row.local);
      if (node) return { parsed, node };
      const imported = parsed.imports.get(row.local);
      return imported && imported.name !== "*" ? exportedValue(imported.file, imported.name, seen) : undefined;
    }
    if (row?.from) return row.from.name === "*" ? undefined : exportedValue(row.from.file, row.from.name, seen);
    if (row) return undefined;
    for (const star of exportsOf(parsed).stars) {
      const found = exportedValue(star, name, seen);
      if (found) return found;
    }
    return undefined;
  };
  /** What a name stands for where it's read: its declaration in scope, or what it imports from a project file. */
  const valueOf = (parsed: Parsed, identifier: ts.Identifier): Located | undefined => {
    for (let scope: ts.Node | undefined = identifier.parent; scope; scope = scope.parent) {
      const found = declaredIn(scope, identifier.text);
      if (found) return { parsed, node: found };
    }
    const imported = parsed.imports.get(identifier.text);
    return imported && imported.name !== "*" ? exportedValue(imported.file, imported.name) : undefined;
  };
  const constInitializer = (node: ts.Node): ts.Expression | undefined =>
    t.isVariableDeclaration(node) && t.isIdentifier(node.name) && node.initializer && t.isVariableDeclarationList(node.parent) && (node.parent.flags & t.NodeFlags.Const) !== 0
      ? node.initializer
      : undefined;
  const functionBody = (node: ts.Node): ts.FunctionLikeDeclaration | undefined => {
    if (t.isFunctionDeclaration(node) && node.body) return node;
    const initializer = constInitializer(node);
    const inner = initializer && unwrap(initializer);
    return inner && (t.isArrowFunction(inner) || t.isFunctionExpression(inner)) ? inner : undefined;
  };
  const returnsOf = (fn: ts.FunctionLikeDeclaration): ts.Expression[] => {
    const body = fn.body;
    if (!body) return [];
    if (!t.isBlock(body)) return [body as ts.Expression];
    const out: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
      if (t.isFunctionLike(node)) return;
      if (t.isReturnStatement(node) && node.expression) out.push(node.expression);
      t.forEachChild(node, visit);
    };
    visit(body);
    return out;
  };

  type Holder = { parsed: Parsed; node: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression };
  /** The objects or lists an expression can be, and whether it can be nothing at all. */
  const holdersOf = (parsed: Parsed, expression: ts.Expression, seen: Set<ts.Node>): { list: Holder[]; missing: boolean } | null => {
    const inner = unwrap(expression);
    if (seen.size > 40) return null;
    if (t.isObjectLiteralExpression(inner) || t.isArrayLiteralExpression(inner)) return { list: [{ parsed, node: inner }], missing: false };
    const union = (parts: ({ list: Holder[]; missing: boolean } | null)[], missing = false) =>
      parts.some((part) => !part) ? null : { list: parts.flatMap((part) => part!.list), missing: missing || parts.some((part) => part!.missing) };
    if (t.isConditionalExpression(inner)) return union([holdersOf(parsed, inner.whenTrue, seen), holdersOf(parsed, inner.whenFalse, seen)]);
    if (t.isBinaryExpression(inner)) {
      const op = inner.operatorToken.kind;
      if (op === t.SyntaxKind.AmpersandAmpersandToken) return union([holdersOf(parsed, inner.right, seen)], true);
      if (op === t.SyntaxKind.BarBarToken || op === t.SyntaxKind.QuestionQuestionToken) return union([holdersOf(parsed, inner.left, seen), holdersOf(parsed, inner.right, seen)]);
      return null;
    }
    if (t.isIdentifier(inner)) {
      const found = valueOf(parsed, inner);
      const initializer = found && constInitializer(found.node);
      return found && initializer && !seen.has(found.node) ? holdersOf(found.parsed, initializer, new Set(seen).add(found.node)) : null;
    }
    if (t.isPropertyAccessExpression(inner) || t.isElementAccessExpression(inner)) {
      const values = accessValues(parsed, inner, seen);
      if (!values) return null;
      return union(values.map((value) => (value.node ? holdersOf(value.parsed, value.node, seen) : { list: [], missing: true })));
    }
    if (t.isCallExpression(inner)) {
      const callee = inner.expression;
      if (t.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const from = holdersOf(parsed, callee.expression, seen);
        if (!from || from.list.some((holder) => !t.isArrayLiteralExpression(holder.node))) return null;
        // One of the list's items, or none.
        if (["find", "findLast", "at"].includes(method)) {
          return union(from.list.flatMap((holder) => (holder.node as ts.ArrayLiteralExpression).elements.map((element) => (t.isSpreadElement(element) ? null : holdersOf(holder.parsed, element, seen)))), true);
        }
        // Some of the list's items, as a list.
        if (["filter", "slice", "toSorted", "toReversed"].includes(method)) return from;
        return null;
      }
      if (t.isIdentifier(callee)) {
        const found = valueOf(parsed, callee);
        const fn = found && functionBody(found.node);
        if (!found || !fn || seen.has(fn)) return null;
        const returned = returnsOf(fn);
        return returned.length > 0 ? union(returned.map((value) => holdersOf(found.parsed, value, new Set(seen).add(fn)))) : null;
      }
    }
    return null;
  };

  /** What `a.b`, `a[b]` or `list[i].b` can read: each value with the file it's in, none where a holder lacks the key. */
  function accessValues(parsed: Parsed, node: ts.PropertyAccessExpression | ts.ElementAccessExpression, seen: Set<ts.Node>): { parsed: Parsed; node?: ts.Expression }[] | null {
    const argument = t.isElementAccessExpression(node) ? unwrap(node.argumentExpression) : undefined;
    const key = t.isPropertyAccessExpression(node) ? node.name.text : argument && (t.isStringLiteralLike(argument) || t.isNumericLiteral(argument)) ? argument.text : null;
    const holders = holdersOf(parsed, node.expression, seen);
    if (!holders) return null;
    const out: { parsed: Parsed; node?: ts.Expression }[] = holders.missing || node.questionDotToken ? [{ parsed }] : [];
    for (const { parsed: owner, node: holder } of holders.list) {
      if (t.isArrayLiteralExpression(holder)) {
        if (key !== null && !/^\d+$/.test(key)) return null;
        for (const element of key === null ? holder.elements : holder.elements.slice(Number(key), Number(key) + 1)) {
          if (t.isSpreadElement(element)) return null;
          out.push({ parsed: owner, node: element });
        }
        if (key !== null && Number(key) >= holder.elements.length) out.push({ parsed: owner });
        continue;
      }
      let has = false;
      for (const property of holder.properties) {
        if (t.isSpreadAssignment(property)) return null;
        const name = property.name && propertyKey(property.name, owner.sf);
        if (name === undefined) return null;
        if (key !== null && name !== key) continue;
        if (t.isPropertyAssignment(property)) out.push({ parsed: owner, node: property.initializer });
        else if (t.isShorthandPropertyAssignment(property)) out.push({ parsed: owner, node: property.name });
        else return null;
        has = true;
      }
      if (key !== null && !has) out.push({ parsed: owner });
    }
    return out;
  }

  const LEAF_OF_SITE = "a string a class site converts, read here too";
  /** An expression as a tree of what it puts on the element. */
  const exprTree = (parsed: Parsed, node: ts.Expression, follow: Follow, seen: Set<ts.Node> = new Set()): Tree => {
    const inner = unwrap(node);
    const sf = parsed.sf;
    const text = inner.getText(sf);
    const opaque = (): Tree => ({ kind: "piece", piece: { kind: "opaque", text, ...(follow.local !== undefined ? { mentions: mentions(text, follow.local) } : {}) } });
    const again = (expression: ts.Expression) => exprTree(parsed, expression, follow, seen);
    if (follow.local !== undefined && text === follow.local) return { kind: "piece", piece: { kind: "slot" } };
    if (follow.forwarded !== undefined && text === follow.forwarded) return { kind: "piece", piece: { kind: "forwarded", text } };
    if (seen.size > 40) return opaque();
    const read = moduleRead(parsed, text);
    if (read) return { kind: "piece", piece: read };
    if (t.isStringLiteralLike(inner)) {
      const start = inner.getStart(sf);
      if (parsed.read.leaves.some((leaf) => leaf.start === start)) return { kind: "piece", piece: { kind: "opaque", text: `${text} (${LEAF_OF_SITE})` } };
      return { kind: "piece", piece: { kind: "leaf", leaf: syntheticLeaf(inner.text, start, inner.end), stays: { file: parsed.rel, line: lineOf(parsed, inner) }, file: parsed.file } };
    }
    if (inner.kind === t.SyntaxKind.NullKeyword || inner.kind === t.SyntaxKind.FalseKeyword || inner.kind === t.SyntaxKind.TrueKeyword) return EMPTY;
    if (t.isIdentifier(inner) && inner.text === "undefined") return EMPTY;
    if (t.isTemplateExpression(inner)) {
      const items: Tree[] = [];
      // A class name that runs into an interpolation is built at run time: it can't be read.
      const chunk = (literal: ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail, after: boolean, before: boolean): boolean => {
        const raw = literal.text;
        if (!raw.trim()) return true;
        if ((after && !/^\s/.test(raw)) || (before && !/\s$/.test(raw))) return false;
        const start = literal.getStart(sf) + 1;
        items.push({ kind: "piece", piece: { kind: "leaf", leaf: syntheticLeaf(raw, start, start + raw.length), stays: { file: parsed.rel, line: lineOf(parsed, literal) }, file: parsed.file } });
        return true;
      };
      if (!chunk(inner.head, false, inner.templateSpans.length > 0)) return opaque();
      for (const [index, span] of inner.templateSpans.entries()) {
        items.push(again(span.expression));
        if (!chunk(span.literal, true, index < inner.templateSpans.length - 1)) return opaque();
      }
      return { kind: "all", items };
    }
    if (t.isConditionalExpression(inner)) return { kind: "either", items: [again(inner.whenTrue), again(inner.whenFalse)] };
    if (t.isBinaryExpression(inner)) {
      const op = inner.operatorToken.kind;
      if (op === t.SyntaxKind.AmpersandAmpersandToken) return { kind: "maybe", item: again(inner.right) };
      if (op === t.SyntaxKind.BarBarToken || op === t.SyntaxKind.QuestionQuestionToken) return { kind: "either", items: [again(inner.left), again(inner.right)] };
      return opaque();
    }
    if (t.isArrayLiteralExpression(inner)) {
      if (inner.elements.some((element) => t.isSpreadElement(element))) return opaque();
      return { kind: "all", items: inner.elements.map(again) };
    }
    if (t.isCallExpression(inner)) {
      const callee = inner.expression;
      const calleeText = callee.getText(sf);
      if (joinFunctions.includes(calleeText) && !mergeFunctions.includes(calleeText)) return { kind: "all", items: inner.arguments.map(again) };
      if (t.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (method === "trim" && inner.arguments.length === 0) return again(callee.expression);
        const separator = inner.arguments[0] && unwrap(inner.arguments[0]);
        if (method === "join" && inner.arguments.length === 1 && separator && t.isStringLiteralLike(separator) && /^\s+$/.test(separator.text)) {
          let list = unwrap(callee.expression);
          if (t.isCallExpression(list) && t.isPropertyAccessExpression(list.expression) && list.expression.name.text === "filter" && list.arguments[0]?.getText(sf) === "Boolean") {
            list = unwrap(list.expression.expression);
          }
          return again(list);
        }
      }
      const call = cvaCall(parsed, text, follow.definition, follow.local);
      if (call) return { kind: "cva", call };
      if (t.isIdentifier(callee)) {
        const found = valueOf(parsed, callee);
        const fn = found && functionBody(found.node);
        if (found && fn && !seen.has(fn)) {
          const returned = returnsOf(fn);
          // Its parameters are its own: a return that reads one is opaque.
          const next = new Set(seen).add(fn);
          if (returned.length > 0) return { kind: "either", items: returned.map((value) => exprTree(found.parsed, value, {}, next)) };
        }
      }
      return opaque();
    }
    if (t.isIdentifier(inner)) {
      const found = valueOf(parsed, inner);
      const initializer = found && constInitializer(found.node);
      if (found && initializer && !seen.has(found.node)) return exprTree(found.parsed, initializer, found.parsed === parsed ? follow : {}, new Set(seen).add(found.node));
      return opaque();
    }
    if (t.isPropertyAccessExpression(inner) || t.isElementAccessExpression(inner)) {
      const values = accessValues(parsed, inner, seen);
      if (values) return { kind: "either", items: values.map((value) => (value.node ? exprTree(value.parsed, value.node, value.parsed === parsed ? follow : {}, seen) : EMPTY)) };
    }
    return opaque();
  };

  /** The expression a site reader's opaque text came from: in the site first, then where its names lead. */
  const findExpression = (parsed: Parsed, scopes: ts.Node[], text: string): ts.Expression | undefined => {
    for (const scope of scopes) {
      let found: ts.Expression | undefined;
      const visit = (node: ts.Node) => {
        if (found) return;
        const named = node.parent && "name" in node.parent && (node.parent as { name?: ts.Node }).name === node;
        if (node.end - node.pos >= text.length && !named && t.isExpression(node) && node.getText(parsed.sf) === text) {
          found = node;
          return;
        }
        t.forEachChild(node, visit);
      };
      visit(scope);
      if (found) return found;
    }
    return undefined;
  };

  // Components: where each one's class prop lands.

  const within = (node: ts.Node, outer: ts.Node) => node.pos >= outer.pos && node.end <= outer.end;
  const enclosingDefinition = (parsed: Parsed, node: ts.Node): Definition | undefined => {
    let best: Definition | undefined;
    for (const definition of new Set(definitions(parsed).values())) {
      if (definition.parsed !== parsed || !definition.fn || !within(node, definition.fn)) continue;
      if (!best || within(definition.fn, best.fn!)) best = definition;
    }
    return best;
  };
  /** How the component reads the prop: the name it's destructured as, or a member of what holds it (`props.className`). */
  const localFor = (definition: Definition, prop: string) => {
    const local = definition.locals.get(prop);
    if (local) return local;
    const holder = [definition.whole, definition.rest].find((name) => name && carries(definition, name, prop));
    return holder ? `${holder}.${prop}` : undefined;
  };
  const elementOf = (node: ts.Node): ts.JsxOpeningLikeElement | undefined => {
    const element = t.isJsxAttribute(node) || t.isJsxSpreadAttribute(node) ? node.parent.parent : undefined;
    return element && (t.isJsxOpeningElement(element) || t.isJsxSelfClosingElement(element)) ? element : undefined;
  };
  /** Whether an attribute named `name` comes after `node` on its element, so what `node` gives it is replaced. */
  const replacedAfter = (element: ts.JsxOpeningLikeElement, node: ts.Node, name: string, sf: ts.SourceFile) => {
    const properties = element.attributes.properties;
    const at = properties.findIndex((row) => row === node);
    return properties.some((row, index) => index > at && t.isJsxAttribute(row) && row.name.getText(sf) === name);
  };
  /**
   * A joining call that's a class property of an object a const holds, spread onto elements in the
   * component: `const held = { className: cn(…) }` … `<span {...held} />`. Where each spread lands.
   */
  const spreadTargets = (parsed: Parsed, call: ts.Node, fn: ts.Node): { element: ts.JsxOpeningLikeElement; attribute: string }[] | undefined => {
    let node: ts.Node = call;
    while (node.parent && (t.isParenthesizedExpression(node.parent) || t.isAsExpression(node.parent) || t.isSatisfiesExpression(node.parent))) node = node.parent;
    const property = node.parent;
    if (!property || !t.isPropertyAssignment(property) || property.initializer !== node) return undefined;
    const attribute = propertyKey(property.name, parsed.sf);
    if (!attribute || !CLASS_ATTRIBUTE.test(attribute)) return undefined;
    let holder: ts.Node = property.parent;
    while (holder.parent && (t.isParenthesizedExpression(holder.parent) || t.isAsExpression(holder.parent) || t.isSatisfiesExpression(holder.parent))) holder = holder.parent;
    const declaration = holder.parent;
    if (!declaration || !t.isVariableDeclaration(declaration) || !t.isIdentifier(declaration.name) || !constInitializer(declaration)) return undefined;
    const name = declaration.name.text;
    const out: { element: ts.JsxOpeningLikeElement; attribute: string }[] = [];
    const visit = (child: ts.Node) => {
      if (t.isJsxSpreadAttribute(child) && unwrap(child.expression).getText(parsed.sf) === name) {
        const element = elementOf(child);
        if (element && !replacedAfter(element, child, attribute, parsed.sf)) out.push({ element, attribute });
      }
      t.forEachChild(child, visit);
    };
    visit(fn);
    return out.length > 0 ? out : undefined;
  };

  const componentCache = new Map<string, ComponentInfo | null>();
  const componentOf = (definition: Definition, prop: string): ComponentInfo | null => {
    const key = `${definition.parsed.file}#${definition.name}#${prop}`;
    if (componentCache.has(key)) return componentCache.get(key)!;
    componentCache.set(key, null);
    const fn = definition.fn;
    if (!fn) return null;
    const parsed = definition.parsed;
    const local = localFor(definition, prop);
    const carriers = carriersOf(definition, prop);
    const info: ComponentInfo ={ def: definition, prop, sites: [], forwards: [], spread: false, unreached: [], unresolved: [] };
    const offElement: { line: number; text: string }[] = [];
    const place = (site: Site, tree: Tree, element: ts.JsxOpeningLikeElement, attribute: string) => {
      const tag = element.tagName.getText(parsed.sf);
      const target = passThrough.has(tag) ? undefined : resolveTag(parsed, tag);
      const why = target ? undefined : unfollowedImport(parsed, tag);
      if (target) info.forwards.push({ site, tree, tag, attribute, target, element });
      else if (why) info.unresolved.push({ line: site.line, tag, attribute, why, ...(site.id >= 0 ? { key: keyOf(parsed, site.node) } : {}) });
      else info.sites.push({ site, tree, tag, attribute });
    };
    if (local) {
      for (const site of parsed.read.sites) {
        if (!within(site.node, fn)) continue;
        const tree = fromClassTree(site.tree, (text) => componentOpaque(parsed, definition, local, text, [site.node, fn]), parsed.file);
        const pieces = piecesOf(tree, undefined);
        for (const piece of pieces) {
          if (piece.kind === "opaque" && piece.mentions) info.unreached.push({ line: site.line, text: piece.text });
        }
        if (!pieces.some((piece) => piece.kind === "slot")) continue;
        const element = site.tag && site.attribute ? elementOf(site.node) : undefined;
        if (element) {
          place(site, tree, element, site.attribute!);
          continue;
        }
        const spread = spreadTargets(parsed, site.node, fn);
        if (spread) {
          for (const row of spread) place(site, tree, row.element, row.attribute);
          continue;
        }
        // A joining call off any element: an attribute site that reads its result lands on its own.
        offElement.push({ line: site.line, text: clip(site.node.getText(parsed.sf)) });
      }
    }
    const lands = () => info.sites.length > 0 || info.forwards.length > 0 || info.unresolved.length > 0;
    if (!lands()) info.unreached.push(...offElement);
    if (fn.body) {
      // Any other read of the prop than `local`: a second destructuring, one in a nested block or function,
      // `props["className"]`, `props?.className`. Where that leads isn't followed.
      const visit = (node: ts.Node) => {
        if (definition.destructured.has(node)) return;
        let read = false;
        if (t.isPropertyAccessExpression(node) || t.isElementAccessExpression(node)) {
          const holder = unwrap(node.expression);
          const argument = t.isElementAccessExpression(node) ? unwrap(node.argumentExpression) : undefined;
          const key = t.isPropertyAccessExpression(node) ? node.name.text : argument && t.isStringLiteralLike(argument) ? argument.text : undefined;
          read = t.isIdentifier(holder) && carries(definition, holder.text, prop) && key === prop && node.getText(parsed.sf).replace(/\s+/g, "") !== local;
        } else if (t.isVariableDeclaration(node) && t.isObjectBindingPattern(node.name) && node.initializer) {
          const holder = unwrap(node.initializer);
          read =
            t.isIdentifier(holder) &&
            carries(definition, holder.text, prop) &&
            node.name.elements.some((element) => element.dotDotDotToken || (element.propertyName ? propertyKey(element.propertyName, parsed.sf) : t.isIdentifier(element.name) ? element.name.text : undefined) === prop);
        }
        if (read) {
          info.unreached.push({ line: lineOf(parsed, node), text: clip(node.getText(parsed.sf)) });
          return;
        }
        t.forEachChild(node, visit);
      };
      visit(fn.body);
    }
    if (carriers.length > 0) {
      // The props spread onto an element: the caller's classes land there alone, unless an attribute after it replaces them.
      const visit = (node: ts.Node) => {
        if (t.isJsxSpreadAttribute(node) && carriers.includes(unwrap(node.expression).getText(parsed.sf))) {
          info.spread = true;
          const element = elementOf(node);
          if (element && !replacedAfter(element, node, prop, parsed.sf)) {
            const site: Site = { id: -1, node, line: lineOf(parsed, node), tag: element.tagName.getText(parsed.sf), attribute: prop, merged: false, tree: { kind: "all", items: [] }, through: [] };
            place(site, { kind: "piece", piece: { kind: "slot" } }, element, prop);
          }
        }
        t.forEachChild(node, visit);
      };
      visit(fn);
    }
    if (local && !lands() && info.unreached.length === 0 && fn.body) {
      // Read somewhere, but never into a class site: where it's first read says where it goes.
      let first: ts.Node | undefined;
      const visit = (node: ts.Node) => {
        if (first) return;
        // A name in a name's place (an attribute's, a key's, a member's, a type's) isn't a read.
        const parent = node.parent;
        const named =
          t.isJsxAttribute(parent) ||
          ((t.isPropertyAssignment(parent) || t.isPropertySignature(parent) || t.isBindingElement(parent)) && parent.name === node) ||
          (t.isBindingElement(parent) && parent.propertyName === node) ||
          (t.isPropertyAccessExpression(parent) && parent.name === node);
        const reads =
          (t.isIdentifier(node) && node.text === local && !named) ||
          (t.isPropertyAccessExpression(node) && node.getText(parsed.sf) === local);
        if (reads) first = node;
        else t.forEachChild(node, visit);
      };
      visit(fn.body);
      if (first) {
        let context: ts.Node = first;
        while (context.parent && context.parent !== fn.body && !t.isStatement(context) && !t.isJsxAttribute(context) && !t.isPropertyAssignment(context)) context = context.parent;
        info.unreached.push({ line: lineOf(parsed, first), text: clip(context.getText(parsed.sf)) });
      }
    }
    if (!lands() && !info.spread && info.unreached.length === 0) return null;
    componentCache.set(key, info);
    return info;
  };

  function componentOpaque(parsed: Parsed, definition: Definition, local: string, text: string, scopes: ts.Node[]): Tree {
    if (text === local) return { kind: "piece", piece: { kind: "slot" } };
    const read = moduleRead(parsed, text);
    if (read) return { kind: "piece", piece: read };
    const call = cvaCall(parsed, text, definition, local);
    if (call) return { kind: "cva", call };
    const node = findExpression(parsed, scopes, text);
    if (node) return exprTree(parsed, node, { local, definition });
    return { kind: "piece", piece: { kind: "opaque", text, mentions: mentions(text, local) } };
  }

  /** The class sites of the components the classes pass through, to the one that puts them on the element. */
  const levelRefs = (levels: { def: Definition; site: Site }[]): SiteRef[] =>
    levels.filter((level) => level.site.id >= 0).map((level) => ({ file: level.def.parsed.rel, line: level.site.line, key: keyOf(level.def.parsed, level.site.node) }));
  /** A component's class sites the prop reaches, and those of the components it passes the prop on to. */
  const chainSites = (info: ComponentInfo, depth = 1, seen = new Set<ComponentInfo>()): SiteRef[] => {
    if (seen.has(info)) return [];
    seen.add(info);
    const parsed = info.def.parsed;
    const out = [...info.sites, ...info.forwards].filter((row) => row.site.id >= 0).map((row) => ({ file: parsed.rel, line: row.site.line, key: keyOf(parsed, row.site.node) }));
    if (depth < MAX_DEPTH) {
      for (const forward of info.forwards) {
        const next = componentOf(forward.target, forward.attribute);
        if (next) out.push(...chainSites(next, depth + 1, seen));
      }
    }
    return out;
  };

  const callerOpaque = (parsed: Parsed, enclosing: Definition | undefined, prop: string, text: string, scopes: ts.Node[]): Tree => {
    const own = enclosing && localFor(enclosing, prop);
    if (own && text === own) return { kind: "piece", piece: { kind: "forwarded", text } };
    const read = moduleRead(parsed, text);
    if (read) return { kind: "piece", piece: read };
    const call = cvaCall(parsed, text, enclosing, undefined);
    if (call) return { kind: "cva", call };
    const node = findExpression(parsed, scopes, text);
    if (node) return exprTree(parsed, node, { ...(own ? { forwarded: own } : {}), ...(enclosing ? { definition: enclosing } : {}) });
    return { kind: "piece", piece: { kind: "opaque", text } };
  };

  /**
   * What a spread on a caller's element gives the class prop: nothing, a value it can read (the
   * expression, and whether the spread can also leave the prop alone), or something it can't tell.
   */
  const spreadCarries = (parsed: Parsed, expression: ts.Expression, prop: string, depth = 0): "none" | "unknown" | { values: Located[]; missing: boolean } => {
    if (depth > 4) return "unknown";
    const holders = holdersOf(parsed, expression, new Set());
    if (!holders) return "unknown";
    const values: Located[] = [];
    let missing = holders.missing;
    for (const { parsed: owner, node } of holders.list) {
      if (!t.isObjectLiteralExpression(node)) return "unknown";
      let has = false;
      for (const property of node.properties) {
        if (t.isSpreadAssignment(property)) {
          const inner = spreadCarries(owner, property.expression, prop, depth + 1);
          if (inner === "unknown") return "unknown";
          if (inner !== "none") {
            values.push(...inner.values);
            has ||= !inner.missing;
          }
          continue;
        }
        const name = property.name && propertyKey(property.name, owner.sf);
        if (name === undefined) return "unknown";
        if (name !== prop) continue;
        if (t.isPropertyAssignment(property)) values.push({ parsed: owner, node: property.initializer });
        else if (t.isShorthandPropertyAssignment(property)) values.push({ parsed: owner, node: property.name });
        else return "unknown";
        has = true;
      }
      if (!has) missing = true;
    }
    return values.length === 0 ? "none" : { values, missing };
  };

  // Translation: what a migration would do to each file.

  const drafts = new Map<string, Draft | null>();
  const draftOf = (parsed: Parsed): Draft | null => {
    if (drafts.has(parsed.file)) return drafts.get(parsed.file)!;
    let draft: Draft | null = null;
    try {
      draft = translate(context, parsed.file, parsed.source, { oneClass: options.oneClass ?? false });
    } catch (error) {
      note({ file: parsed.rel, line: 0, reason: "translate", detail: error instanceof Error ? error.message : String(error) });
    }
    drafts.set(parsed.file, draft);
    return draft;
  };
  const sheetOf = (parsed: Parsed) => resolve(draftOf(parsed)?.moduleFile ?? join(dirname(parsed.file), `${basename(parsed.file, extname(parsed.file))}.module.css`));

  const known = (text: string) => text.split(/\s+/).filter((token) => token && oracle.classCss(token));
  // A class that's the project's for the file it's written in stays as written when its site converts, Tailwind's name
  // or not (classKind: the stylesheet, or a plain sheet that file imports, names it, fileClasses), as the migration
  // reads it: its utility, if Tailwind has one, and the project's rule both stay on the element.
  const project = projectClasses(config);
  const projects = new Map<string, Set<string>>();
  const projectIn = (file: string | undefined): Set<string> => {
    if (!file) return project;
    let found = projects.get(file);
    if (!found) projects.set(file, (found = fileClasses(config, t, parse(file).sf)));
    return found;
  };
  const isProject = (token: string, file?: string) => classKind(token, projectIn(file), () => true) === "project";
  const convertible = (text: string, file?: string) => known(text).filter((token) => !isProject(token, file));
  const staysWritten = (token: string, file?: string) => !oracle.classCss(token) || isProject(token, file);
  type LeafPiece = Extract<Piece, { kind: "leaf" }>;
  /** A leaf a migration turns into a rule when its site converts: one of the site's own, with Tailwind in it. */
  const convertsLeaf = (piece: Piece): boolean => piece.kind === "leaf" && !piece.cva && !piece.stays && convertible(piece.leaf.text, piece.file).length > 0;
  const converting = (piece: Piece): piece is LeafPiece => convertsLeaf(piece);
  const textOf = (combo: Piece[], slot = "") =>
    combo
      .map((piece) => (piece.kind === "leaf" ? piece.leaf.text.trim() : piece.kind === "slot" ? slot : ""))
      .filter(Boolean)
      .join(" ");

  const statusCache = new Map<Site, SiteStatus>();
  const statusOf = (parsed: Parsed, site: Site, tree: Tree): SiteStatus => {
    const seen = statusCache.get(site);
    if (seen) return seen;
    const pieces = piecesOf(tree, undefined);
    const cva = pieces.find((piece): piece is LeafPiece => piece.kind === "leaf" && Boolean(piece.cva) && known(piece.leaf.text).length > 0);
    const literal = pieces.some(converting);
    const held = site.id >= 0 ? config.refuse?.(site.node, parsed.sf, t) : undefined;
    let status: SiteStatus;
    if (held) status = { converts: false, held };
    else if (cva) status = { converts: false, refused: `its classes are in ${cva.cva}(), which a migration leaves as it is` };
    else if (!literal) status = { converts: false };
    else {
      const draft = draftOf(parsed);
      const refused = draft ? draft.refused.find((row) => row.line === site.line)?.reason : "the file wouldn't translate";
      status = refused ? { converts: false, refused } : { converts: true };
    }
    statusCache.set(site, status);
    return status;
  };

  /**
   * A converted site's rules for the leaves in one combination, in their sheet's order; null where a leaf isn't
   * converted. A string joined to a class the element already has (oneClass) is in its rules too: the same
   * declarations, printed in the same place, in the same sheet.
   */
  const ruleEntries = (draft: Draft, line: number, leaves: LeafPiece[]): Entry[] | null => {
    const out: Entry[] = [];
    const written = [...draft.rules, ...draft.joined];
    for (const { leaf } of leaves) {
      const rule = written.find((row) => row.uses.some((use) => use.line === line && use.classes === leaf.text));
      if (!rule) return null;
      for (const entry of rule.entries) out.push({ ...entry, order: rule.position * 10_000 + entry.order });
    }
    return out;
  };

  // Sheets. Each rule is placed in the stylesheet it ships in: the project's (Tailwind's utilities and its
  // kept global classes) or a Module. Where two sheets have rules in one layer, the order the bundler
  // puts them in decides between them, so every order of those sheets is tried.

  const GLOBAL = "\u0000global";
  const UNLAYERED = "\u0000unlayered";
  /** A rule written into a file's Module comes after what the Module already holds. */
  const NEW_RULES = SHEET_GAP / 2;
  /** The stylesheet's own classes, after Tailwind's utilities in it. */
  const KEPT_ORDER = 3_000_000;
  let globalRules: ModuleRules | null | undefined;
  const globalSheet = (): ModuleRules | null => {
    if (globalRules === undefined) {
      const path = resolve(root, config.stylesheet);
      try {
        globalRules = readStylesheet(path, root, rootOptions(config), applyFor(context));
      } catch (error) {
        globalRules = null;
        // Its layers and its kept classes are unknown: said, never dropped in silence.
        note({ file: toRel(path), line: 0, reason: "import", detail: `the stylesheet ${toRel(path)} can't be read: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    return globalRules;
  };
  // What the stylesheet imports and couldn't be read, from the root or a folder, is in no layer order and no kept
  // class. What the config says the site serves from elsewhere is said by the run, once.
  for (const row of globalSheet()?.unread ?? []) {
    note({ file: toRel(row.file), line: 0, reason: "import", detail: `@import "${row.spec}" isn't read: ${row.reason}` });
  }
  const moduleCache = new Map<string, ModuleRules | null>();
  const moduleRules = (path: string): ModuleRules | null => {
    if (!moduleCache.has(path)) {
      let rules: ModuleRules | null = null;
      try {
        rules = readModule(readFileSync(path, "utf8"), moduleAt(config, path));
      } catch {
        rules = null;
      }
      moduleCache.set(path, rules);
    }
    return moduleCache.get(path)!;
  };
  const cssFrom = (sheet: string, spec: string) => sheetPath(config, spec, dirname(sheet));
  const sheetLabel = (sheet: string) => (sheet === GLOBAL ? toRel(resolve(root, config.stylesheet)) : toRel(sheet));

  interface Placed {
    sheet: string;
    entries: Entry[];
  }

  /** A Module class's rules, with what it composes, each in its own sheet; and what can't be compared. */
  const moduleClassRules = (piece: Extract<Piece, { kind: "module" }>): { placed: Placed[]; problems: string[] } => {
    const placed: Placed[] = [];
    const problems: string[] = [];
    const path = piece.path;
    const add = (sheet: string, name: string, depth: number) => {
      const rules = moduleRules(sheet);
      if (!rules) {
        problems.push(`${toRel(sheet)} can't be read for .${name}`);
        return;
      }
      if (!rules.byClass.has(name) && !rules.composes.has(name) && !rules.classes.has(name)) {
        problems.push(`${piece.text} isn't in ${toRel(sheet)}`);
        return;
      }
      // A sheet the Module imports that wasn't read could hold rules for the class.
      for (const row of rules.unread ?? []) problems.push(`@import "${row.spec}" in ${toRel(row.file)} isn't read: ${row.reason}`);
      for (const reference of rules.composes.get(name) ?? []) {
        const from = reference.from ? cssFrom(sheet, reference.from) : sheet;
        if (!from || depth > 4) problems.push(`.${name} composes ${reference.name}${reference.from ? ` from ${reference.from}` : ""}, which can't be read`);
        else add(from, reference.name, depth + 1);
      }
      for (const rule of rules.otherRules) {
        if (!rule.subjectClasses.includes(name)) continue;
        if (rule.unread) problems.push(`${rule.selector}: ${rule.unread.split(" ")[0]} isn't read here, so what it gives .${name} can't be compared`);
        else problems.push(`${rule.selector} styles the element with .${name}, and can't be pinned to one element`);
      }
      placed.push({ sheet, entries: rules.byClass.get(name) ?? [] });
    };
    add(path, piece.name, 0);
    return { placed, problems };
  };

  // The replay.

  const findings: ReplayFinding[] = [];
  let pairs = 0;
  const ledgerless: ReplayContext = { ...context, config: { ...config, ledger: [] } };

  const readAttrs = (element: ts.JsxOpeningLikeElement, sf: ts.SourceFile): Attrs => {
    const out: Attrs = new Map();
    for (const attribute of element.attributes.properties) {
      if (!t.isJsxAttribute(attribute)) continue;
      const name = attribute.name.getText(sf);
      const init = attribute.initializer;
      if (!init) out.set(name, { key: "true" });
      else if (t.isStringLiteral(init)) out.set(name, { key: init.text });
      else if (t.isJsxExpression(init) && init.expression) {
        const literal = literalKey(unwrap(init.expression));
        out.set(name, literal !== undefined ? { key: literal } : { dynamic: true });
      } else out.set(name, { dynamic: true });
    }
    return out;
  };

  /** A caller's classes: from a class site where the reader takes it for one, else read here and never converted. */
  const callerTreeOf = (parsed: Parsed, value: ts.Node, enclosing: Definition | undefined, prop: string): { tree: Tree; site?: Site } => {
    const site = parsed.read.sites.find((row) => row.node === value);
    if (site) return { tree: fromClassTree(site.tree, (text) => callerOpaque(parsed, enclosing, prop, text, [site.node, enclosing?.fn ?? parsed.sf, parsed.sf]), parsed.file), site };
    let expression: ts.Node | undefined = value;
    if (t.isJsxAttribute(value)) {
      const init = value.initializer;
      if (!init) return { tree: EMPTY };
      expression = t.isJsxExpression(init) ? init.expression : init;
    }
    if (!expression || !t.isExpression(expression)) return { tree: EMPTY };
    const tree = exprTree(parsed, expression, { ...(enclosing && localFor(enclosing, prop) ? { forwarded: localFor(enclosing, prop)! } : {}), ...(enclosing ? { definition: enclosing } : {}) });
    return { tree };
  };

  interface CallerSide {
    parsed: Parsed;
    /** Where the classes are passed: the attribute's line, or the spread's. */
    line: number;
    prop: string;
    /** The element's tag, as the caller writes it. */
    tag: string;
    tree: Tree;
    /** The class site a migration converts for the caller. */
    site?: Site;
    /** The caller's class site, or the attribute, as `siteKey` names it. */
    key?: string;
  }
  interface Level {
    def: Definition;
    site: Site;
    tree: Tree;
    attrs: Attrs;
    status: SiteStatus;
  }

  const permutations = <T,>(list: T[]): T[][] =>
    list.length <= 1 ? [list] : list.flatMap((item, index) => permutations([...list.slice(0, index), ...list.slice(index + 1)]).map((rest) => [item, ...rest]));

  /**
   * One caller's classes through zero or more components to the element they land on: the element before,
   * against each set of parties a migration can convert, in every order of the sheets that share a layer.
   */
  const replayChain = (caller: CallerSide, levels: Level[]) => {
    const { parsed, line, prop } = caller;
    const last = levels.at(-1);
    const component = last?.def.name ?? caller.tag;
    const label = `<${levels.length ? levels.map((level) => level.def.name).join(" > ") : caller.tag} ${prop}>`;
    const callerSite = caller.site;
    const site = callerSite ? { line: callerSite.line, ...(callerSite.attribute ? { attribute: callerSite.attribute } : {}) } : { line, attribute: prop };
    const levelSites = levelRefs(levels);
    const say = (reason: NotFollowedReason, detail: string) =>
      note({ file: parsed.rel, line, component, reason, detail: `${label}: ${detail}`, site, ...(caller.key ? { siteKey: caller.key } : {}) }, levelSites);

    const callerCombos = combos(caller.tree, undefined);
    const levelCombos = levels.map((level) => combos(level.tree, level.attrs)?.filter((combo) => combo.some((piece) => piece.kind === "slot")) ?? null);
    if (!callerCombos || levelCombos.some((list) => !list)) {
      say("combinations", `more than ${cap} combinations on one side`);
      return;
    }
    const total = levelCombos.reduce((product, list) => product * list!.length, callerCombos.length);
    if (total === 0) return;
    if (total > cap * cap) {
      say("combinations", `${total} combinations across ${levels.length + 1} sides, more than ${cap * cap}`);
      return;
    }

    const callerDraft = callerSite ? draftOf(parsed) : null;
    const callerRefused = !callerSite || !callerDraft || callerDraft.refused.some((row) => row.line === callerSite.line);
    const callerConverts = piecesOf(caller.tree, undefined).some(converting);
    // A class site the migration holds back is converted by hand, if at all: what that would do is worth knowing.
    const heldBack =
      callerSite && callerRefused && callerConverts
        ? (callerDraft?.refused.find((row) => row.line === callerSite.line)?.reason ?? "the file wouldn't translate")
        : undefined;
    const files = [parsed, ...levels.map((level) => level.def.parsed)];
    const own = new Set(files.flatMap((file) => [...file.own]));
    const verifyContext: VerifyContext = { ...context, own, layers: layerOrder };
    const mapper: TokenMap = tokenMapper(ledgerless, undefined, false, own);
    // Tailwind's utilities stand in the stylesheet where it writes them, its kept classes in their own places there
    // (verify's utilitiesOrder); before them where it doesn't say.
    const utilitiesAt = globalSheet()?.utilitiesAt;
    const utilitiesStart = utilitiesAt === undefined ? 0 : KEPT_ORDER + utilitiesAt;
    const utilitiesLayer = (entries: Entry[]) => entries.map((entry) => ({ ...entry, order: utilitiesStart + entry.order, layer: UTILITIES }));
    // Utilities on the element as the model writes them. An important one (`p-4!`) keeps its weight, as it does in Tailwind's
    // sheet, after the others.
    const written = (tokens: string[]): Placed => {
      const strong = (token: string) => oracle.classCss(token)?.entries.some((entry) => entry.decls.some((decl) => decl.important)) ?? false;
      const normal = writeRules(entriesFor(oracle, tokens.filter((token) => !strong(token))), oracle, mapper);
      const important = writeRules(entriesFor(oracle, tokens.filter(strong)), oracle, mapper).map((entry) => ({
        ...entry,
        order: (utilitiesAt === undefined ? SHEET_GAP / 4 : normal.length) + entry.order,
        decls: entry.decls.map((decl) => ({ ...decl, important: true })),
      }));
      return { sheet: GLOBAL, entries: utilitiesLayer([...normal, ...important]) };
    };
    /** The rules a held-back caller would get, one per piece in order, as the translator writes them. */
    const modelled = (leaves: LeafPiece[]): Entry[] => {
      const out: Entry[] = [];
      leaves.forEach(({ leaf, file }, index) => {
        const text = callerSite?.merged ? oracle.merge(leaf.text) : leaf.text;
        const tokens = text.split(/\s+/).filter((token) => token && !isProject(token, file) && oracle.classCss(token) && !oracle.classCss(token)!.refused);
        for (const entry of writeRules(entriesFor(oracle, tokens), oracle, mapper)) out.push({ ...entry, order: index * 10_000 + entry.order });
      });
      return out;
    };
    const roles = ["caller", ...levels.map((level) => (levels.length === 1 ? "component" : level.def.name))];
    const merged = [callerSite?.merged ?? false, ...levels.map((level) => level.site.merged)];
    const sheets = files.map(sheetOf);
    const layers = files.map((file) => layerOfFile(file.file));
    const entriesOf = (index: number, leaves: LeafPiece[]): Entry[] | null => {
      if (index === 0) {
        if (!callerRefused && callerDraft && callerSite) return ruleEntries(callerDraft, callerSite.line, leaves);
        return heldBack ? modelled(leaves) : null;
      }
      const level = levels[index - 1]!;
      const draft = level.status.converts ? draftOf(level.def.parsed) : null;
      return draft ? ruleEntries(draft, level.site.line, leaves) : null;
    };
    const scenarioOf = (set: number[]) => (levels.length === 1 && set.length === 2 ? "both" : set.map((index) => roles[index]).join(" + "));

    const changes = new Map<string, Change>();
    const stays = new Map<string, { file: string; line: number; text: string }>();
    let example: { caller: string; component: string } | undefined;
    let compared = false;
    const addChange = (scenario: string, order: string | undefined, difference: Difference) => {
      const key = JSON.stringify([scenario, order, difference.condition, difference.subject, difference.prop, difference.before, difference.after]);
      const change = changes.get(key);
      if (change) {
        if (!change.themes.includes(difference.theme)) change.themes.push(difference.theme);
        return;
      }
      changes.set(key, {
        scenario,
        ...(order ? { order } : {}),
        themes: [difference.theme],
        condition: difference.condition,
        subject: difference.subject,
        prop: difference.prop,
        before: difference.before,
        after: difference.after,
      });
    };

    const tuples = function* (): Generator<Piece[][]> {
      const lists = [callerCombos, ...(levelCombos as Piece[][][])];
      const walk = function* (index: number, prefix: Piece[][]): Generator<Piece[][]> {
        if (index === lists.length) {
          yield prefix;
          return;
        }
        for (const combo of lists[index]!) yield* walk(index + 1, [...prefix, combo]);
      };
      yield* walk(0, []);
    };

    for (const tuple of tuples()) {
      // The element's classes as written, folded from the caller out: each component's join, merged where it
      // merges (`merging`), or every class as written.
      const fold = (converted: number[], merging = true) => {
        let text = "";
        tuple.forEach((combo, index) => {
          const own = combo
            .map((piece) =>
              piece.kind === "leaf"
                ? converted.includes(index) && converting(piece)
                  ? piece.leaf.tokens.filter((token) => staysWritten(token, piece.file)).join(" ")
                  : piece.leaf.text.trim()
                : piece.kind === "slot"
                  ? text
                  : "",
            )
            .filter(Boolean)
            .join(" ");
          text = merging && merged[index] ? oracle.merge(own) : own;
        });
        return text;
      };
      const movers: { index: number; entries: Entry[] }[] = [];
      tuple.forEach((combo, index) => {
        const leaves = combo.filter(converting);
        if (leaves.length === 0) return;
        const entries = entriesOf(index, leaves);
        if (entries) movers.push({ index, entries });
      });
      if (movers.length === 0) continue;

      // What else is on the element, and stays where it is whoever converts.
      const fixed: Placed[] = [];
      let sources = 0;
      for (const combo of tuple) {
        if (combo.some(converting)) sources++;
        if (combo.some((piece) => piece.kind === "leaf" && !convertsLeaf(piece) && known(piece.leaf.text).length > 0)) sources++;
        for (const piece of combo) {
          if (piece.kind !== "module") continue;
          const { placed, problems } = moduleClassRules(piece);
          for (const problem of problems) say("module-class", problem);
          if (placed.some((row) => row.entries.length > 0)) sources++;
          fixed.push(...placed);
        }
      }
      const kept = new Set(tuple.flat().flatMap((piece) => (piece.kind === "leaf" ? piece.leaf.tokens.filter((token) => staysWritten(token, piece.file)) : [])));
      // A class a plain sheet the file imports names has rules there the replay doesn't place among the element's: it's
      // listed, never passed.
      const files = [...new Set(tuple.flat().flatMap((piece) => (piece.kind === "leaf" && piece.file ? [piece.file] : [])))];
      const plain = [...kept].filter((token) => !isProject(token) && files.some((file) => isProject(token, file)));
      if (plain.length > 0) {
        say("unmodelled", `${plain.map((token) => `.${token}`).join(", ")}: a sheet the file imports defines ${plain.length > 1 ? "them" : "it"}, and the replay doesn't place that sheet's rules`);
      }
      // A class neither the stylesheet nor Tailwind defines (classKind) gives the element what CSS the replay
      // doesn't read says: it's listed, never passed, and the rest of the element is still replayed. The pieces of
      // a name built at run time are no class of their own; what passes them is listed as opaque already.
      const { whole } = splitBuilt(tuple.flat().flatMap((piece) => (piece.kind === "leaf" ? [piece.leaf] : [])));
      const unknown = [...kept].filter((token) => whole.includes(token) && !plain.includes(token) && classKind(token, project, (each) => Boolean(oracle.classCss(each)), config.markers) === "unknown");
      if (unknown.length > 0) {
        say("unmodelled", `${unknown.map((token) => `.${token}`).join(", ")}: neither the stylesheet nor Tailwind defines ${unknown.length > 1 ? "them" : "it"}, so what ${unknown.length > 1 ? "they give" : "it gives"} the element can't be replayed`);
      }
      for (const token of kept) {
        const entries = globalSheet()?.byClass.get(token);
        if (!entries?.length) continue;
        sources++;
        fixed.push({ sheet: GLOBAL, entries: entries.map((entry) => ({ ...entry, order: KEPT_ORDER + entry.order })) });
      }
      // With one source, nothing on the element is at odds with another; but a merge on the way can still drop
      // what that source's own classes say (`px-2 p-4` keeps `p-4`), and its rule keeps all of them. Only
      // where every merge keeps every class does the element read as the source's site, which verify proves.
      if (sources < 2 && new Set(known(fold([]))).size === new Set(known(fold([], false))).size) continue;

      const beforeText = fold([]);
      const before = known(beforeText);
      const callerText = textOf(tuple[0]!);
      const where = { line, classes: callerText };
      const oldSide: Placed[] = [{ sheet: GLOBAL, entries: utilitiesLayer(entriesFor(oracle, before)) }, ...fixed];
      const runs: { scenario: string; groups: Placed[] }[] = [];
      for (let mask = 1; mask < 1 << movers.length; mask++) {
        const set = movers.filter((_, bit) => mask & (1 << bit));
        const indices = set.map((mover) => mover.index);
        runs.push({
          scenario: scenarioOf(indices),
          groups: [
            written(known(fold(indices))),
            ...fixed,
            ...set.map((mover) => ({ sheet: sheets[mover.index]!, entries: mover.entries.map((entry) => ({ ...entry, layer: layers[mover.index], order: NEW_RULES + entry.order })) })),
          ],
        });
      }

      // The sheets whose rules share a layer: every order of them is tried.
      const layersBySheet = new Map<string, Set<string>>();
      for (const groups of [oldSide, ...runs.map((run) => run.groups)]) {
        for (const { sheet, entries } of groups) {
          const set = layersBySheet.get(sheet) ?? new Set<string>();
          for (const entry of entries) set.add(entry.layer ?? UNLAYERED);
          layersBySheet.set(sheet, set);
        }
      }
      const all = [...layersBySheet.keys()];
      const contested = all.filter((sheet) => all.some((other) => other !== sheet && [...layersBySheet.get(sheet)!].some((layer) => layersBySheet.get(other)!.has(layer))));
      if (contested.length > 4) {
        say("combinations", `${contested.length} stylesheets have rules in one layer: more chunk orders than are tried`);
        continue;
      }
      const orders = permutations(contested);
      const orderLabel = (order: string[]): string | undefined => {
        if (order.length < 2) return undefined;
        const callerSheet = sheets[0]!;
        const componentSheet = sheets.at(-1)!;
        if (order.length === 2 && levels.length > 0 && callerSheet !== componentSheet && order.includes(callerSheet) && order.includes(componentSheet)) {
          return order[0] === componentSheet ? "component first" : "caller first";
        }
        return order.map(sheetLabel).join(" before ");
      };
      const positions = (order: string[]): Map<string, number> => {
        const position = new Map(order.map((sheet, index) => [sheet, index]));
        for (const sheet of all) if (!position.has(sheet)) position.set(sheet, position.size);
        return position;
      };
      const flatten = (groups: Placed[], order: string[]): Entry[] => {
        const position = positions(order);
        return groups.flatMap(({ sheet, entries }) => entries.map((entry) => ({ ...entry, order: position.get(sheet)! * SHEET_GAP + entry.order })));
      };
      // What the project's base layer gives every element stands in the stylesheet right after the import that brings
      // Tailwind's reset (verify's baselineOrder).
      const baselineAt = (order: string[]): number => (positions(order).get(GLOBAL) ?? -1) * SHEET_GAP + KEPT_ORDER + (globalSheet()?.afterReset ?? 0) - 0.5;

      compared = true;
      // The model must give the element as it is before it can say what changes.
      const itself = compareEntries(flatten(oldSide, orders[0]!), flatten([written(before), ...fixed], orders[0]!), verifyContext, where, undefined, baselineAt(orders[0]!));
      const cutAt = (cut: { at: string[]; states: string[] }[], when: string) => {
        if (cut.length === 0) return;
        const named = cut.map((condition) => [...condition.at, ...condition.states].join(" ")).join("; ");
        say("combinations", `more than ${COMBINED_CONDITIONS} conditions on one box ${when}: where these meet another, nothing was worked out: ${named}`);
      };
      cutAt(itself.cut, "as it is");
      for (const reason of itself.unproved) say("unmodelled", reason);
      if (itself.differences.length > 0) {
        const first = itself.differences[0]!;
        say("unmodelled", `${first.condition} ${first.prop} reads ${first.before} as Tailwind gives it, ${first.after} as modelled`);
        continue;
      }
      let changed = false;
      for (const run of runs) {
        const seen = new Map<string, { difference: Difference; orders: number[] }>();
        orders.forEach((order, index) => {
          const result = compareEntries(flatten(oldSide, order), flatten(run.groups, order), verifyContext, where, undefined, baselineAt(order));
          cutAt(result.cut, `when the ${run.scenario} converts`);
          for (const reason of result.unproved) say("unmodelled", `when the ${run.scenario} converts, ${reason}`);
          for (const difference of result.differences) {
            const key = JSON.stringify([difference.theme, difference.condition, difference.subject, difference.prop, difference.before, difference.after]);
            const row = seen.get(key) ?? { difference, orders: [] };
            row.orders.push(index);
            seen.set(key, row);
          }
        });
        for (const { difference, orders: where } of seen.values()) {
          changed = true;
          if (where.length === orders.length) addChange(run.scenario, undefined, difference);
          else for (const index of where) addChange(run.scenario, orderLabel(orders[index]!), difference);
        }
      }
      if (changed) {
        example ??= levels.length
          ? { caller: callerText, component: textOf(tuple.at(-1)!, `{${prop}}`) }
          : { caller: tuple[0]!.filter(converting).map((piece) => piece.leaf.text.trim()).join(" "), component: tuple[0]!.filter((piece) => piece.kind === "leaf" && !convertsLeaf(piece)).map((piece) => (piece as LeafPiece).leaf.text.trim()).join(" ") };
        for (const piece of tuple.flat()) {
          if (piece.kind === "leaf" && piece.stays && known(piece.leaf.text).length > 0) stays.set(`${piece.stays.file}:${piece.stays.line}:${piece.leaf.text}`, { ...piece.stays, text: piece.leaf.text.trim() });
        }
      }
    }
    if (compared) pairs++;
    if (changes.size === 0) return;
    const list = [...changes.values()];
    const order = ["caller", "component", "both"];
    const scenarios = [...new Set(list.map((change) => change.scenario))].sort((a, b) => {
      const x = order.indexOf(a);
      const y = order.indexOf(b);
      return (x < 0 ? order.length : x) - (y < 0 ? order.length : y) || a.split(" + ").length - b.split(" + ").length || a.localeCompare(b);
    });
    const staying = [...stays.values()];
    findings.push({
      file: parsed.rel,
      line,
      prop,
      component,
      componentFile: last ? last.def.parsed.rel : (staying[0]?.file ?? parsed.rel),
      componentLine: last ? last.site.line : (staying[0]?.line ?? line),
      classes: example!,
      scenarios,
      changes: list,
      fix: suggestFix(levels.length ? component : (staying.map((row) => row.text).join(", ") || component), list, layers[0] ?? "unlayered", heldBack),
      ...(heldBack ? { heldBack } : {}),
      ...(site.line !== line || site.attribute !== prop ? { site } : {}),
      ...(caller.key ? { siteKey: caller.key } : {}),
      ...(last && last.site.id >= 0 ? { componentKey: keyOf(last.def.parsed, last.site.node) } : {}),
      ...(levels.length > 1
        ? { through: levels.slice(0, -1).map((level) => ({ component: level.def.name, file: level.def.parsed.rel, line: level.site.line, ...(level.site.id >= 0 ? { key: keyOf(level.def.parsed, level.site.node) } : {}) })) }
        : {}),
      ...(staying.length ? { stays: staying } : {}),
    });
  };

  // Callers: every element whose tag is an indexed component, in the files to replay.

  const replayed = new Set<ts.Node>();
  const MAX_DEPTH = 4;
  for (const file of callerFiles) {
    const parsed = parse(file);
    const visit = (node: ts.Node) => {
      if (t.isJsxOpeningElement(node) || t.isJsxSelfClosingElement(node)) visitElement(node);
      t.forEachChild(node, visit);
    };
    const visitElement = (element: ts.JsxOpeningLikeElement) => {
      const tag = element.tagName.getText(parsed.sf);
      if (!/^[A-Z]|\./.test(tag)) return;
      const definition = resolveTag(parsed, tag);
      // A component imported from the project that the replay can't read: what it does with the classes isn't known.
      const unfollowed = definition ? undefined : unfollowedImport(parsed, tag);
      if (!definition && !unfollowed) return;
      const enclosing = enclosingDefinition(parsed, element);
      const attrs = readAttrs(element, parsed.sf);
      const properties = element.attributes.properties;
      for (const prop of classProps) {
        const index = properties.findIndex((row) => t.isJsxAttribute(row) && row.name.getText(parsed.sf) === prop);
        const attribute = index >= 0 ? (properties[index] as ts.JsxAttribute) : undefined;
        const attributeSite = attribute ? { line: lineOf(parsed, attribute), attribute: prop } : undefined;
        const attributeKey = attribute ? { siteKey: keyOf(parsed, attribute) } : {};
        // A spread after the attribute can give the prop a value, unless it's a rest the prop was destructured out of.
        const spreads = properties.filter((row, at): row is ts.JsxSpreadAttribute => {
          if (!t.isJsxSpreadAttribute(row) || at <= index) return false;
          const text = unwrap(row.expression).getText(parsed.sf);
          return !(enclosing && holdsProps(enclosing, text) && !carries(enclosing, text, prop));
        });
        if (!definition) {
          const spread = spreads.find((row) => spreadCarries(parsed, row.expression, prop) !== "none");
          if (attribute || spread) {
            note({
              file: parsed.rel,
              line: attributeSite?.line ?? lineOf(parsed, spread!),
              component: tag,
              reason: "import",
              detail: `<${tag} ${prop}> passes classes to a component the replay can't follow: ${unfollowed}`,
              ...(attributeSite ? { site: attributeSite, ...attributeKey } : {}),
            });
          }
          continue;
        }
        const info = componentOf(definition, prop);
        if (!info) continue;
        // What reaches the prop: the attribute, unless a spread after it gives the prop a value of its own.
        const sources: { node: ts.Node; line: number; parsed: Parsed }[] = [];
        let attributeStands = Boolean(attribute);
        let unknown = false;
        for (const row of spreads) {
          const text = row.expression.getText(parsed.sf);
          const carried = spreadCarries(parsed, row.expression, prop);
          if (carried === "none") continue;
          if (carried === "unknown" || carried.values.length > 1 || sources.length > 0) {
            unknown = true;
            note(
              { file: parsed.rel, line: lineOf(parsed, row), component: definition.name, reason: "spread", detail: `{...${clip(text)}} may carry ${prop} into <${tag}>`, ...(attributeSite ? { site: attributeSite, ...attributeKey } : {}) },
              chainSites(info),
            );
            continue;
          }
          sources.push({ node: carried.values[0]!.node, line: lineOf(parsed, row), parsed: carried.values[0]!.parsed });
          if (!carried.missing) attributeStands = false;
        }
        const callers: CallerSide[] = [];
        if (attribute && attributeStands) {
          const read = callerTreeOf(parsed, attribute, enclosing, prop);
          callers.push({ parsed, line: attributeSite!.line, prop, tag, ...read, key: keyOf(parsed, read.site?.node ?? attribute) });
        }
        if (!unknown) {
          for (const source of sources) {
            // Read in the file it's written in: a migration converts it there, if it's a class site at all.
            const sourceEnclosing = source.parsed === parsed ? enclosing : undefined;
            const read = callerTreeOf(source.parsed, source.node, sourceEnclosing, prop);
            if (source.parsed !== parsed) callers.push({ parsed, line: source.line, prop, tag, tree: read.tree });
            else callers.push({ parsed, line: source.line, prop, tag, ...read, ...(read.site ? { key: keyOf(parsed, read.site.node) } : {}) });
          }
        }
        for (const caller of callers) {
          const site = caller.site ? { line: caller.site.line, ...(caller.site.attribute ? { attribute: caller.site.attribute } : {}) } : { line: caller.line, attribute: prop };
          const keyed = { site, ...(caller.key ? { siteKey: caller.key } : {}) };
          const pieces = piecesOf(caller.tree, undefined);
          for (const piece of pieces) {
            if (piece.kind === "opaque") note({ file: parsed.rel, line: caller.line, component: definition.name, reason: "opaque", detail: `<${tag} ${prop}> passes ${piece.text}`, ...keyed }, chainSites(info));
          }
          // Classes the component's own may meet: Tailwind's, the project's, a Module's, what can't be read, and one
          // nothing defines (classKind): only markers meet nothing.
          const passes = pieces.some(
            (piece) =>
              (piece.kind === "leaf" && piece.leaf.tokens.some((token) => classKind(token, project, (each) => Boolean(oracle.classCss(each)), config.markers) !== "marker")) ||
              piece.kind === "module" ||
              piece.kind === "opaque",
          );
          if (!passes) continue;
          if (caller.site) replayed.add(caller.site.node);
          // Down every path the prop takes, through components that pass it on.
          const follow = (current: ComponentInfo, levels: Level[], levelAttrs: Attrs, depth: number) => {
            if (current.forwards.length > 0 && depth >= MAX_DEPTH) {
              note(
                { file: parsed.rel, line: caller.line, component: current.def.name, reason: "forwarded", detail: `${current.def.name} passes ${current.prop} on through more than ${MAX_DEPTH} components: what lands there isn't replayed`, ...keyed },
                [...levelRefs(levels), ...chainSites(current)],
              );
            }
            for (const row of current.unreached) {
              note(
                { file: parsed.rel, line: caller.line, component: current.def.name, reason: "opaque", detail: `${current.def.name} (${current.def.parsed.rel}:${row.line}) reads ${current.prop} in ${row.text}, which the replay doesn't follow to an element`, ...keyed },
                [...levelRefs(levels), ...chainSites(current)],
              );
            }
            for (const row of current.unresolved) {
              note(
                { file: parsed.rel, line: caller.line, component: current.def.name, reason: "import", detail: `${current.def.name} (${current.def.parsed.rel}:${row.line}) passes ${current.prop} on to <${row.tag}> as ${row.attribute}, a component the replay can't follow: ${row.why}`, ...keyed },
                [...levelRefs(levels), ...(row.key !== undefined ? [{ file: current.def.parsed.rel, line: row.line, key: row.key }] : [])],
              );
            }
            if (current.sites.length === 0 && current.forwards.length === 0 && current.spread) {
              note({ file: parsed.rel, line: caller.line, component: current.def.name, reason: "spread", detail: `${current.def.name} spreads its props, ${current.prop} among them, onto an element`, ...keyed }, levelRefs(levels));
            }
            const status = (row: { site: Site; tree: Tree }) => statusOf(current.def.parsed, row.site, row.tree);
            for (const siteInfo of current.sites) {
              replayChain(caller, [...levels, { def: current.def, site: siteInfo.site, tree: siteInfo.tree, attrs: levelAttrs, status: status(siteInfo) }]);
            }
            if (depth >= MAX_DEPTH) return;
            for (const forward of current.forwards) {
              const next = levels.some((level) => level.def === forward.target) ? null : componentOf(forward.target, forward.attribute);
              if (!next) {
                note(
                  { file: parsed.rel, line: caller.line, component: current.def.name, reason: "forwarded", detail: `${current.def.name} passes ${current.prop} on to <${forward.tag}> as ${forward.attribute}, which lands nowhere the replay can follow`, ...keyed },
                  levelRefs([...levels, { def: current.def, site: forward.site }]),
                );
                continue;
              }
              const level: Level = { def: current.def, site: forward.site, tree: forward.tree, attrs: levelAttrs, status: status(forward) };
              follow(next, [...levels, level], readAttrs(forward.element, current.def.parsed.sf), depth + 1);
            }
          };
          follow(info, [], attrs, 1);
        }
      }
    };
    visit(parsed.sf);
  }

  // Values a migration leaves as utilities, beside a class site's own classes on a plain element: the
  // literals move to a Module while the values stay in the utilities layer, so the winner can flip.
  for (const file of callerFiles) {
    const parsed = parse(file);
    for (const site of parsed.read.sites) {
      if (replayed.has(site.node) || !site.tag || !site.attribute) continue;
      if (!hasOpaque(site.tree)) continue;
      const enclosing = enclosingDefinition(parsed, site.node);
      const tree = fromClassTree(site.tree, (text) => callerOpaque(parsed, enclosing, site.attribute!, text, [site.node, enclosing?.fn ?? parsed.sf, parsed.sf]), parsed.file);
      const pieces = piecesOf(tree, undefined);
      if (!pieces.some(converting) || !pieces.some((piece) => piece.kind === "leaf" && Boolean(piece.stays) && known(piece.leaf.text).length > 0)) continue;
      replayChain({ parsed, line: site.line, prop: site.attribute, tag: site.tag, tree, site }, []);
    }
  }

  // The index: every component a file defines that takes a class prop, whether or not anything calls it.

  const components: IndexedComponent[] = [];
  for (const file of files) {
    const parsed = parse(file);
    const exported = exportedDefinitions(parsed);
    for (const definition of new Set(definitions(parsed).values())) {
      if (definition.parsed !== parsed) continue;
      for (const prop of classProps) {
        const info = componentOf(definition, prop);
        if (!info) continue;
        const layer = layerOfFile(parsed.file);
        components.push({
          file: parsed.rel,
          name: definition.name,
          line: definition.line,
          exported: exported.has(definition),
          prop,
          ...(layer ? { layer } : {}),
          sites: info.sites.map((siteInfo) => {
            const status = statusOf(parsed, siteInfo.site, siteInfo.tree);
            const variants = combos(siteInfo.tree, undefined);
            return {
              line: siteInfo.site.line,
              element: siteInfo.tag,
              attribute: siteInfo.attribute,
              merged: siteInfo.site.merged,
              variants: variants ? variants.map((combo) => textOf(combo, `{${prop}}`)) : [`more than ${cap} combinations`],
              modules: [...new Set(piecesOf(siteInfo.tree, undefined).flatMap((piece) => (piece.kind === "module" ? [piece.text] : [])))],
              ...status,
            };
          }),
          ...(info.forwards.length > 0 ? { forwardsTo: info.forwards[0]!.tag } : {}),
          spread: info.spread,
        });
      }
    }
  }

  const elsewhere = [...moduleCache.values()].flatMap((rules) => rules?.elsewhere ?? []);
  return { layerOrder, components, pairs, findings, notFollowed, ...(elsewhere.length > 0 ? { elsewhere } : {}) };
}

/** A condition as `compare` writes it, back in its parts: `@media (width >= 40rem)`, `:hover`. */
/** Whether a name in a component holds its props, or some of them: the parameter taken whole, its rest, or a rest the body destructures from one. */
function holdsProps(definition: Definition, name: string): boolean {
  return name === definition.whole || name === definition.rest || definition.bodyRests.some((row) => row.rest === name);
}

/** Whether a name that holds a component's props still holds this one: a rest holds what its destructuring left out. */
function carries(definition: Definition, name: string, prop: string, depth = 0): boolean {
  if (name === definition.whole) return true;
  if (name === definition.rest) return !definition.paramProps.has(prop);
  const row = definition.bodyRests.find((each) => each.rest === name);
  return Boolean(row && depth < 8 && !row.props.has(prop) && carries(definition, row.from, prop, depth + 1));
}

/** The names a spread of which carries the prop onto an element. */
function carriersOf(definition: Definition, prop: string): string[] {
  return [definition.whole, definition.rest, ...definition.bodyRests.map((row) => row.rest)].filter((name): name is string => Boolean(name) && carries(definition, name!, prop));
}

function conditionParts(condition: string): string[] {
  if (condition === "(always)") return [];
  const parts: string[] = [];
  for (const word of splitTopLevel(condition, " ")) {
    const last = parts.length - 1;
    if (/^[@:[]/.test(word) || last < 0) parts.push(word);
    else parts[last] = `${parts[last]} ${word}`;
  }
  return parts;
}

/** Source text on one line, cut short. */
function clip(text: string, length = 100): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

function mentions(text: string, local: string): boolean {
  return new RegExp(`(?<![\\w$.])${local.replace(/[.$]/g, "\\$&")}(?![\\w$])`).test(text);
}

const FAMILIES: [string, string[]][] = [
  ["border-radius", ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"]],
  ["padding", ["padding-top", "padding-right", "padding-bottom", "padding-left"]],
  ["margin", ["margin-top", "margin-right", "margin-bottom", "margin-left"]],
  ["border-width", ["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"]],
  ["border-color", ["border-top-color", "border-right-color", "border-bottom-color", "border-left-color"]],
];

/** What would keep the element as it was, in words a reader acts on. */
function suggestFix(component: string, changes: Change[], callerLayer: string, heldBack: string | undefined): string {
  // The declarations as tailwind-merge left them, in the light theme where it has them: per box and
  // property, the value it had, under the broadest conditions that give it.
  const values = new Map<string, { subject: string; condition: string; prop: string; value: string }>();
  for (const change of changes) {
    const key = JSON.stringify([change.subject, change.condition, change.prop]);
    if (values.has(key) && !change.themes.includes("light")) continue;
    values.set(key, { subject: change.subject, condition: change.condition, prop: change.prop, value: change.before ?? "unset" });
  }
  const rows = [...values.values()];
  const broadest = rows.filter((row) => {
    const parts = conditionParts(row.condition);
    return !rows.some((other) => {
      if (other === row || other.subject !== row.subject || other.prop !== row.prop || other.value !== row.value) return false;
      const fewer = conditionParts(other.condition);
      return fewer.length < parts.length && fewer.every((part) => parts.includes(part));
    });
  });
  const wanted = new Map<string, Map<string, string>>();
  for (const row of broadest) {
    const where = `${row.condition === "(always)" ? "" : row.condition}${row.subject ? ` on ${row.subject.trim()}` : ""}`.trim();
    const props = wanted.get(where) ?? new Map<string, string>();
    props.set(row.prop, row.value);
    wanted.set(where, props);
  }
  const lines: string[] = [];
  for (const [where, props] of wanted) {
    for (const [shorthand, sides] of FAMILIES) {
      const found = sides.map((side) => props.get(side));
      if (found.every((value) => value !== undefined && value === found[0])) {
        for (const side of sides) props.delete(side);
        props.set(shorthand, found[0]!);
      }
    }
    const decls = [...props].map(([prop, value]) => `${prop}: ${value}`).join("; ");
    lines.push(where ? `${where} { ${decls} }` : decls);
  }
  const shown = 4;
  const say = lines.slice(0, shown).join(", ") + (lines.length > shown ? `, and ${lines.length - shown} more` : "");
  const scenarios = new Set(changes.map((change) => change.scenario));
  const orderOnly = changes.every((change) => change.order);
  if (orderOnly) {
    return `The caller's Module and ${component}'s share the ${callerLayer} layer, so the order the bundler loads them decides. Put the caller's Module in a layer above ${component}'s, or have its rule say ${say}.`;
  }
  const parts = [`tailwind-merge settled this element and the cascade won't: have the caller's classes say what the merge left (${say})`];
  if (heldBack) parts.push(`the migration holds this site back already, so whoever converts it by hand needs this`);
  else if (scenarios.has("caller")) parts.push(`until they do, hold this site back (refuseFindings) while ${component} is still Tailwind`);
  if (scenarios.has("component")) parts.push(`converting ${component} first changes it too, so convert this caller in the same batch`);
  return `${parts.join("; ")}.`;
}

/**
 * A `refuse` for a migration's config that holds back each site a finding names, with the finding as
 * its reason. Callers by default. `sides: ["caller", "component"]` holds, too, the site of each component
 * that a scenario changing the element converts (`component`, `both`, `caller + Panel`), so no party
 * converts into the finding, alone or with another. Given a report's `notFollowed` as `unresolved`, it also
 * holds each caller site whose classes reach an element by a path the replay couldn't follow, and, with the
 * components' side, the component sites they reach that way: the replay as a gate. Any other refusal the
 * config has goes in `otherwise`, and is asked first.
 *
 * A hold names its site by `siteKey`: a held site's own text, which a migration leaves as it is, so a report
 * holds the same sites after `migrate --write` has moved lines (an import added, a note above a held site).
 * Every site with that text in that file is held, and every hold on one line is kept. A report without keys
 * holds by line.
 */
export function refuseFindings(
  findings: ReplayFinding[],
  options: { root: string; sides?: ("caller" | "component")[]; otherwise?: MigrateConfig["refuse"]; unresolved?: NotFollowed[] },
): NonNullable<MigrateConfig["refuse"]> {
  const sides = options.sides ?? ["caller"];
  const callers = sides.includes("caller");
  const components = sides.includes("component");
  // By file and site key, or by file and line where a report has no key: each hold there, and the attribute
  // it's for (none: any class attribute, or a joining call standing alone).
  const holds = new Map<string, { attribute?: string; reason: string }[]>();
  const hold = (file: string, at: { line: number; attribute?: string; key?: string }, reason: string) => {
    // A key as a report saved it, read as a fresh one is (keyText): a report written before keys lost their
    // whitespace still holds the same sites.
    const id = at.key !== undefined ? `${file}\u0000${keyText(at.key)}` : `${file}:${at.line}`;
    const list = holds.get(id) ?? [];
    list.push(at.attribute ? { attribute: at.attribute, reason } : { reason });
    holds.set(id, list);
  };
  for (const finding of findings) {
    const first = finding.changes[0];
    const summary = first ? `${first.prop} ${first.before ?? "(none)"} -> ${first.after ?? "(none)"}${first.condition === "(always)" ? "" : ` at ${first.condition}`}` : "";
    const more = finding.changes.length > 1 ? ` and ${finding.changes.length - 1} more` : "";
    if (callers) {
      const site = finding.site ?? { line: finding.line, attribute: finding.prop };
      const reason = `held by the replay: with ${finding.component} (${finding.componentFile}:${finding.componentLine}), ${summary}${more} when ${finding.scenarios.join(" or ")} converts`;
      hold(finding.file, { ...site, ...(finding.siteKey !== undefined ? { key: finding.siteKey } : {}) }, reason);
    }
    if (!components) continue;
    // Who converts in each scenario that changes the element: by role where one component takes the
    // classes, by name where they pass through others first.
    const parties = new Set(finding.scenarios.flatMap((scenario) => (scenario === "both" ? ["caller", "component"] : scenario.split(" + "))));
    const levels = [
      ...(finding.through ?? []).map((row) => ({ name: row.component, file: row.file, line: row.line, key: row.key })),
      { name: finding.through?.length ? finding.component : "component", file: finding.componentFile, line: finding.componentLine, key: finding.componentKey },
    ];
    const reason = `held by the replay: its caller ${finding.file}:${finding.line} would get ${summary}${more}`;
    for (const level of levels) {
      if (parties.has(level.name)) hold(level.file, { line: level.line, ...(level.key !== undefined ? { key: level.key } : {}) }, reason);
    }
  }
  for (const row of options.unresolved ?? []) {
    if (callers && row.site) hold(row.file, { ...row.site, ...(row.siteKey !== undefined ? { key: row.siteKey } : {}) }, `held by the replay: not followed (${row.reason}): ${row.detail}`);
    if (!components) continue;
    for (const ref of row.componentSites ?? []) {
      hold(ref.file, ref, `held by the replay: a caller's classes reach it by a path not followed (${row.file}:${row.line}, ${row.reason}): ${row.detail}`);
    }
  }
  const root = resolve(options.root);
  return (node, sourceFile, typescript) => {
    const earlier = options.otherwise?.(node, sourceFile, typescript);
    if (earlier) return earlier;
    const file = relative(root, resolve(sourceFile.fileName)).split(sep).join("/");
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const candidates = [...(holds.get(`${file}\u0000${keyText(siteKey(node, sourceFile, typescript))}`) ?? []), ...(holds.get(`${file}:${line}`) ?? [])];
    for (const held of candidates) {
      // A joining call standing alone, such as a spread object's, is held only where no attribute is named.
      const fits = typescript.isJsxAttribute(node) ? !held.attribute || node.name.getText(sourceFile) === held.attribute : !held.attribute;
      if (fits) return held.reason;
    }
    return undefined;
  };
}
