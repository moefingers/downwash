// What a project tells the migration about itself.

import { dirname, relative, resolve, sep } from "node:path";
import type ts from "typescript";
import type { Condition } from "../css/cascade.ts";
import { canonical } from "../css/longhands.ts";
import { escapeClass } from "../css/selector.ts";
import { isRootPath, kindOf, packageSheet, readStylesheet, rootFile, type ModuleAt, type RootOptions } from "../css/sheet.ts";
import type { MergeSource } from "./oracle.ts";

/**
 * An intended change: where a value is one of `from`, write `to`. The ledger is both the rewrite
 * table and the list of what's allowed to differ, so nothing changes that isn't written down here.
 */
export interface LedgerEntry {
  id: string;
  /** What changes, in words a reviewer reads. */
  note: string;
  /** Physical longhand: `color` (an alias, `word-wrap`, names the property it is), or a pattern such as /^border-.*-color$/. */
  prop: string | RegExp;
  /** The value as the old CSS gives it, once compositions are worked out. */
  from: string[];
  to: string;
  /** Replace inside a longer value, such as one colour in a shadow, rather than the whole value. */
  within?: boolean;
  /** Limit this entry to some conditions, boxes, or to icons. */
  when?: (where: Condition & { subject: string; icon: boolean }) => boolean;
}

export interface MigrateConfig {
  /** The project's root: where its packages resolve from. */
  root: string;
  /** The CSS entry that imports Tailwind and holds the theme. */
  stylesheet: string;
  /** Sheets that hold the tokens the new CSS may read. */
  tokens: string[];
  /** Sheets that hold the old custom properties. Defaults to `stylesheet`. */
  oldTokens?: string[];
  /** Functions that join classes through tailwind-merge. */
  mergeFunctions?: string[];
  /**
   * What those functions run: the project's own merge, where its `cn` is built with `extendTailwindMerge` or
   * configures tailwind-merge in any way. A function, or a module (from the root) and the name it exports,
   * `{ module: "./merge.mjs", export: "cn" }`. Plain `twMerge` by default, which reads a class the project
   * taught its merge about as Tailwind's own would be read.
   */
  merge?: MergeSource;
  /** Functions that only join classes. */
  joinFunctions?: string[];
  /** The state a `dark:` variant compiles to. */
  darkStates?: string[];
  /** Modules whose components are icons: their sizes go on the icon scale. */
  iconModules?: string[];
  /** Which cascade layer a file's Module goes in. First match wins; no match means unlayered. */
  layers?: { match: RegExp; layer: string }[];
  ledger?: LedgerEntry[];
  /**
   * Whether a plain value goes on Downwash's scales: padding on `--pad-*`, margins and gaps on `--gap-*`,
   * font sizes on `--text-*`, an icon's size on `--icon-size-*`, durations on `--duration-*`. True by
   * default. False writes the plain value, for a project whose stylesheet doesn't hold Downwash's tokens
   * yet; the tokens check then finds each one, to move onto the scales once it does.
   */
  scales?: boolean;
  /**
   * Looks a shared Module already holds. A rule holding all of one's declarations composes it instead,
   * on a plain tag with every class in view, where nothing else competes with the shared class's layer.
   */
  shared?: SharedRule[];
  /**
   * What the project's base layer gives every element, though not its pseudo-elements, written as a rule
   * would say it: `{ "border-color": "var(--border)" }` for a `* { border-color: … }`. A rule needn't say it,
   * and one that does says nothing new, so either way reads the same.
   */
  baseline?: Record<string, string>;
  /** Components that put their className straight on one element, so a site on one is as closed as a plain tag. */
  passThrough?: string[];
  /**
   * Classes that style nothing on their own element, only name it for rules elsewhere, where the project's sheets
   * don't say so (a plugin's CSS, such as `not-prose`): they're read as markers, not as classes nothing defines.
   */
  markers?: string[];
  /** Import prefixes: `{ "@/": "" }` reads "@/a.module.css" from the project's root. */
  aliases?: Record<string, string>;
  /**
   * The folder the site serves at its root, from the project's root: a path from the root (`/fonts.css`,
   * `/ui/a.module.css`) that the project's root doesn't hold is looked for here. `public` by default, where
   * it exists.
   */
  publicFolder?: string;
  /**
   * Paths from the root that the site serves from outside the project, such as a sheet another server puts
   * there: `/fonts.css`, or `/vendor/` for every path under it. An `@import` of one isn't followed, by choice:
   * it's said once a run, and blocks nothing.
   */
  servedElsewhere?: string[];
  /** A reason a class site at this node must be converted by a person. */
  refuse?: (node: ts.Node, sourceFile: ts.SourceFile, typescript: typeof ts) => string | undefined;
  /**
   * A person's reason a site the proof leaves unproved is safe as converted: the selector that can't be
   * pinned is understood, the rule another file reaches with is known. Given a reason, `migrate --write`
   * writes the draft and its report lists the site as accepted, with the reason, never as proved; without
   * one, nothing changes. It's asked only about a row that couldn't be compared and names one class site, and
   * only about that site; a difference, a change in the file's structure, and a row that states a change
   * (plain classes, what's passed through, the number of combinations or of sites, a class with no rule) can't
   * be accepted (a difference that's meant goes on the ledger).
   */
  accept?: (request: AcceptRequest) => string | undefined;
}

/** One unproved site, as `accept` is asked about it. */
export interface AcceptRequest {
  /** From the root, `/`-separated. */
  file: string;
  /** Where the proof places it: a line of the file as it was before the conversion. */
  line: number;
  /** The class site the row is about, keyed as `siteKey` writes it (as holds are): one. */
  sites: string[];
  /** Why it isn't proved, as `verify` says it. */
  reason: string;
}

/** A class in a shared Module, and what it stands for. */
export interface SharedRule {
  /** The class to compose. */
  name: string;
  /** Where it is, as a stylesheet imports it. */
  from: string;
  /** Tailwind classes that together mean this class, compiled to compare. */
  classes: string[];
  /**
   * Where an element is this concept, decided by reading each one: a file (from the root) and the site's
   * classes as written. Given, a rule composes the class only where every one of its sites is listed, since
   * matching declarations is how candidates are found, not what makes one the concept.
   */
  sites?: { file: string; classes: string }[];
}

export const DEFAULT_DARK_STATE = ":where(.dark, .dark *)";

/**
 * Source text as a key reads it, whatever a formatter did to it: no whitespace outside quotes, and each run of it
 * inside one a single space (`cn(\n  "a b",\n  c\n)` and `cn("a b", c)` read alike).
 */
export function keyText(text: string): string {
  let out = "";
  let quote = "";
  let space = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (/\s/.test(ch)) {
        space = true;
        continue;
      }
      if (space) out += " ";
      space = false;
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === quote) quote = "";
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

/**
 * A class site as holds and accepts name it: the element's tag and the attribute as written
 * (`<Pill> className="text-[10px]"`), or a joining call's text, spacing collapsed. Unlike a line, it
 * survives what a migration does elsewhere in the file (an import added, a note above a held site).
 */
export function siteKey(node: ts.Node, sourceFile: ts.SourceFile, typescript: typeof ts): string {
  const t = typescript;
  const text = keyText(node.getText(sourceFile));
  if (t.isJsxAttribute(node)) {
    const element = node.parent.parent;
    if (t.isJsxOpeningElement(element) || t.isJsxSelfClosingElement(element)) return `<${element.tagName.getText(sourceFile)}> ${text}`;
  }
  return text;
}

/**
 * A proof's unproved rows put to the config's `accept`: those a person gave a reason for, and those still open.
 * Each row names the site of the file as it was (`source`) it's about, as verify tags it.
 */
export function settleUnproved<Row extends { line: number; reason: string; kind?: "change" | "unread"; site?: string }>(
  config: MigrateConfig,
  _typescript: typeof ts,
  input: { file: string; source: string; unproved: Row[] },
): { accepted: (Row & { accepted: string })[]; open: Row[] } {
  const accepted: (Row & { accepted: string })[] = [];
  const open: Row[] = [];
  if (!config.accept || input.unproved.length === 0) return { accepted, open: [...input.unproved] };
  const file = relative(resolve(config.root), resolve(config.root, input.file)).split(sep).join("/");
  for (const row of input.unproved) {
    // Only what couldn't be compared, about one class site of the file as it was, is put to it: a row that
    // states a change (a different class, a different count) is no one's to vouch for, and one that names no
    // site (the file's sites didn't pair, a read nothing compared reaches) isn't one site a person can read.
    const reason = row.kind !== "change" && row.site !== undefined ? config.accept({ file, line: row.line, sites: [row.site], reason: row.reason }) : undefined;
    if (reason) accepted.push({ ...row, accepted: reason });
    else open.push(row);
  }
  return { accepted, open };
}

/**
 * The project's rows (verify's projectUnproved) put to the config's `accept`, each as a row about the sheet and the line
 * that say it, keyed to the at-rule as written: those a person gave a reason for, and those still open.
 */
export function settleProject<Row extends { file: string; line: number; reason: string; site: string }>(
  config: MigrateConfig,
  typescript: typeof ts,
  rows: Row[],
): { accepted: (Row & { accepted: string })[]; open: Row[] } {
  const accepted: (Row & { accepted: string })[] = [];
  const open: Row[] = [];
  for (const row of rows) {
    const settled = settleUnproved(config, typescript, { file: row.file, source: "", unproved: [row] });
    accepted.push(...settled.accepted);
    open.push(...settled.open);
  }
  return { accepted, open };
}

/** Whether a ledger row's property names this one: a name by the property it is (an alias is the property it names), a pattern as written. */
export function matchesProp(pattern: string | RegExp, prop: string): boolean {
  return typeof pattern === "string" ? pattern === prop || canonical(pattern) === canonical(prop) : pattern.test(prop);
}

/**
 * The stylesheet a path names where a file imports a Module (`import s from "…"`) or a Module composes
 * from one (`composes: x from "…"`): through the config's aliases, from `dir` (`./a.module.css`), or from
 * the root (`/a.module.css`) as an `@import` finds it, in the project's root, then its public folder.
 * Undefined for a package's name, and for a path from the root neither holds.
 */
export function sheetPath(config: MigrateConfig, spec: string, dir: string): string | undefined {
  for (const [prefix, target] of Object.entries(config.aliases ?? {})) {
    if (spec.startsWith(prefix)) return resolve(config.root, `${target}${spec.slice(prefix.length)}`);
  }
  if (spec.startsWith(".")) return resolve(dir, spec);
  if (!isRootPath(spec)) return undefined;
  const found = rootFile(spec, config.root, rootOptions(config));
  return "path" in found ? found.path : undefined;
}

/** Where the config says a path from the root is looked for, and which ones the site serves from elsewhere. */
export function rootOptions(config: MigrateConfig): RootOptions {
  return { publicFolder: config.publicFolder, servedElsewhere: config.servedElsewhere };
}

/** A stylesheet a file brings onto the page (cssImports). */
export interface SheetImport {
  spec: string;
  /** Undefined where it can't be found, is a preprocessor's, or is read as text or a URL. */
  path: string | undefined;
  /** It binds a default name, through which the file reads a Module's classes. */
  bound: boolean;
  /** A preprocessor's sheet (`.scss`, `.less`), which the proof doesn't read. */
  preprocessor?: boolean;
  /** A package's path with no extension that can't be resolved: whether it brings a stylesheet can't be told. */
  unresolved?: boolean;
  /** Read as text or a URL (`?inline`, `?url`, `?raw`): on the page only where the file puts it there. */
  injected?: boolean;
  /** The import's line in its file. */
  line: number;
}

/**
 * Every stylesheet a file brings onto the page, in import order: a Module however it's imported (a default, a namespace,
 * names, for its own sake) or re-exported, a plain sheet (`import "./x.css"`), a package's by its file or by a path the
 * package names one by (`import "@example/carousel/css"`), a preprocessor's sheet, and one read as text or a URL, which
 * the file may put on the page itself.
 */
export function cssImports(t: typeof ts, sourceFile: ts.SourceFile, config: MigrateConfig, dir: string): SheetImport[] {
  const out: SheetImport[] = [];
  for (const statement of sourceFile.statements) {
    const declaration = t.isImportDeclaration(statement) || t.isExportDeclaration(statement) ? statement : undefined;
    if (!declaration?.moduleSpecifier || !t.isStringLiteral(declaration.moduleSpecifier)) continue;
    if (t.isImportDeclaration(declaration) ? declaration.importClause?.isTypeOnly : declaration.isTypeOnly) continue;
    const spec = declaration.moduleSpecifier.text;
    const bound = t.isImportDeclaration(declaration) && Boolean(declaration.importClause?.name);
    const bare = !spec.startsWith(".") && !spec.startsWith("/");
    const line = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile)).line + 1;
    if (/\.(?:css|scss|sass|less|styl)\?(?:[^#]*&)?(?:inline|url|raw)\b/.test(spec)) out.push({ spec, path: undefined, bound, injected: true, line });
    else if (/\.(?:scss|sass|less|styl)(?:[?#].*)?$/.test(spec)) out.push({ spec, path: undefined, bound, preprocessor: true, line });
    else if (/\.css(?:[?#].*)?$/.test(spec)) out.push({ spec, path: sheetPath(config, spec, dir) ?? (bare ? (packageSheet(spec, config.root) ?? undefined) : undefined), bound, line });
    else if (bare && t.isImportDeclaration(declaration) && !declaration.importClause) {
      // A package's import for its own sake by a path with no extension: a stylesheet where it resolves to one, and
      // unknown where the package is there but the path can't be resolved.
      const path = packageSheet(spec, config.root);
      if (path) out.push({ spec, path, bound: false, line });
      else if (path === undefined) out.push({ spec, path: undefined, bound: false, unresolved: true, line });
    }
  }
  return out;
}

const projectNames = new WeakMap<MigrateConfig, Set<string>>();
const plainNames = new WeakMap<MigrateConfig, Map<string, Set<string>>>();

/**
 * Every class that's the project's for one file (classKind): what the stylesheet names (projectClasses), and what each
 * plain sheet the file imports names (`import "./card.css"`, a package's sheet), its imports followed. The migration,
 * the proof and the replay read a file's classes by it.
 */
export function fileClasses(config: MigrateConfig, typescript: typeof ts, sourceFile: ts.SourceFile): Set<string> {
  const at = resolve(config.root, sourceFile.fileName);
  const sheets = cssImports(typescript, sourceFile, config, dirname(at)).flatMap((row) => (row.path && !row.path.endsWith(".module.css") ? [row.path] : []));
  if (sheets.length === 0) return projectClasses(config);
  let cache = plainNames.get(config);
  if (!cache) plainNames.set(config, (cache = new Map()));
  const out = new Set(projectClasses(config));
  for (const path of sheets) {
    let names = cache.get(path);
    if (!names) {
      try {
        names = kindOf(path) === "file" ? (readStylesheet(path, config.root, rootOptions(config), undefined, true).mentioned ?? new Set()) : new Set();
      } catch {
        names = new Set();
      }
      cache.set(path, names);
    }
    for (const name of names) out.add(name);
  }
  return out;
}

/**
 * Every class the project's stylesheet names, in any selector, nested or in an at-rule, its imports followed:
 * read once per config. A stylesheet that can't be read names none here; the proof and the replay say why.
 */
export function projectClasses(config: MigrateConfig): Set<string> {
  let names = projectNames.get(config);
  if (!names) {
    const path = resolve(config.root, config.stylesheet);
    try {
      names = kindOf(path) === "file" ? (readStylesheet(path, config.root, rootOptions(config)).mentioned ?? new Set()) : new Set();
    } catch {
      names = new Set();
    }
    projectNames.set(config, names);
  }
  return names;
}

/** Tailwind's marker classes, which its `group-*` and `peer-*` variants name on another element: they style nothing on their own. */
const MARKER = /^(?:group|peer)(?:\/[\w-]+)?$/;

/** Whether a class is a marker: Tailwind's `group` and `peer`, or one the config lists (`markers`). */
function isMarker(word: string, markers: readonly string[]): boolean {
  return MARKER.test(word) || markers.includes(word);
}

/**
 * What a class on an element is, one rule for the migration, the proof and the replay:
 * - `project` where the project's stylesheet names it (projectClasses), whether or not Tailwind knows the name
 *   too: a migration leaves it as written, and the proof puts the stylesheet's rules for it on the element, on
 *   each side it's on, beside Tailwind's utility where Tailwind has one;
 * - `tailwind` where only Tailwind knows it: a migration converts it;
 * - `marker` for Tailwind's `group` and `peer`, and the names the config lists as `markers`, which style nothing
 *   on their own element;
 * - `unknown` where neither defines it: what it gives the element comes from CSS the proof doesn't read, so a
 *   site the conversion touches that carries one is unproved, and the replay lists it.
 * The stylesheet names a class in a selector, a `@custom-variant`'s or `@scope`'s, or as `[class~="…"]` (mentioned).
 */
export function classKind(word: string, project: Set<string>, tailwind: (word: string) => boolean, markers: readonly string[] = []): "project" | "tailwind" | "marker" | "unknown" {
  if (project.has(word) || project.has(escapeClass(word))) return "project";
  if (tailwind(word)) return "tailwind";
  return isMarker(word, markers) ? "marker" : "unknown";
}

/** Where a Module at `file` is, so the sheets it imports are read with it (readModule). */
export function moduleAt(config: MigrateConfig, file: string): ModuleAt {
  return { file, root: config.root, options: rootOptions(config) };
}
