// One source file's class sites, to a CSS Module with placeholder names and the file rewritten to
// read it. Anything that can't be proved stays as it was and goes on the hard list.

import { createHash } from "node:crypto";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { readdirSync, readFileSync, type Dirent } from "node:fs";
import type ts from "typescript";
import { cascadeLonghands, conditionKey, conditionsOf, bySubject, entrySpecificity, type Condition, type Entry } from "../css/cascade.ts";
import { longhandsOf } from "../css/longhands.ts";
import { combinations, hasOpaque, leavesOf, readSites, type Leaf, type Site } from "./sites.ts";
import { combinations as heldTogether, downwashToken, iconToken, isPast, leftToBaseline, onBaseline, onNewTokens, orphans, ownProperties, writeRules, type TokenMap } from "./compose.ts";
import { entriesFor, type Oracle } from "./oracle.ts";
import { classKind, fileClasses, matchesProp, moduleAt, sheetPath, type LedgerEntry, type MigrateConfig, type SharedRule } from "./config.ts";
import { factorGroups, factorWith, type Block, type FactorGroup } from "./factor.ts";
import { printModule, printRule, type Composition } from "./print.ts";
import { asElementConditions } from "./reach.ts";
import { kindOf, readModule, type ModuleRules, type TokenTables } from "../css/sheet.ts";
import { tidy } from "../css/values.ts";

export interface DraftRule {
  /** The placeholder name. */
  id: string;
  /** Shared classes this rule composes, from where. */
  composes?: { name: string; from: string };
  /** Stable across runs while the rule's content is: names are reused by it. */
  hash: string;
  css: string;
  entries: Entry[];
  uses: { line: number; tag?: string; attribute?: string; classes: string; conditional: boolean }[];
  /** Where it prints among the rules the draft adds, first 0: the order the cascade reads them in. */
  position: number;
}

/** Declarations written under a class the file's own Module already held, at the sites that carry it. */
export interface JoinedRule {
  /** The class it already held: it keeps its name, and these sites now carry it alone. */
  name: string;
  css: string;
  entries: Entry[];
  uses: DraftRule["uses"];
  /** Where it prints among the rules the draft adds: the place the rule would have had under a name of its own. */
  position: number;
}

export interface Refusal {
  line: number;
  classes: string;
  reason: string;
  /** The comment written at the site saying why, when one was (holdComments). */
  comment?: string;
}

/** A group of rules left unfactored: sharing their block changed what an element gets. */
export interface Unfactored {
  /** The rules that would have shared a block, by the names the draft gives them. */
  names: string[];
  /** The first site whose element it changed. */
  line: number;
  reason: string;
}

export interface Draft {
  file: string;
  moduleFile: string;
  /** How the source reads the Module. */
  binding: string;
  source: string;
  output: string;
  /** The Module's text before this draft, byte for byte; empty when there was none. verify's `oldModuleCss`. */
  moduleBefore: string;
  moduleCss: string;
  /** Class names the Module already held before this draft. */
  moduleClasses: string[];
  /** New rules, each under a placeholder name for a namer. */
  rules: DraftRule[];
  /** Rules written under a class the Module already held (the `oneClass` option): they need no name. */
  joined: JoinedRule[];
  /** Shared blocks dropped because they didn't add up; every other group still shares its block. */
  unfactored: Unfactored[];
  refused: Refusal[];
  /** Class names left as strings because Tailwind doesn't know them. */
  kept: { line: number; classes: string }[];
  /** Strings outside any class site that read as Tailwind classes. */
  suspects: { line: number; text: string }[];
  ledger: Map<string, number>;
}

export interface MigrateContext {
  config: MigrateConfig;
  oracle: Oracle;
  typescript: typeof ts;
  tables: TokenTables;
}

export interface TranslateOptions {
  /** The file's own Module as it stands, in place of reading it from disk: for a run held in memory. */
  existingCss?: string;
  /**
   * One class per element: where a site already carries a class from the file's own Module, its new
   * declarations go under that class rather than a second one, when that is safe (see `joinable`). Off by
   * default. Such a site proves only against the Module as it was: pass the draft's `moduleBefore` to verify
   * as `oldModuleCss` (without it, verify reports the site unproved).
   */
  oneClass?: boolean;
  /** A short comment at each site held as written, saying why, unless one is there already. On by default. */
  holdComments?: boolean;
}

/** `own`: the custom properties the file sets for itself (ownProperties), which stay as written. */
export function tokenMapper(context: MigrateContext, hits?: Map<string, number>, icon = false, own: Set<string> = new Set()): TokenMap {
  const { config, oracle, tables } = context;
  const ledger: LedgerEntry[] = config.ledger ?? [];
  const shadowScale = [...tables.light]
    .filter(([name, held]) => /^--shadow-/.test(name) && !held.includes("var("))
    .map(([name, held]) => [name, tidy(held)] as const)
    .sort((a, b) => b[1].length - a[1].length);
  return (prop, value, where) => {
    const scoped = { ...where, icon };
    const applies = (row: LedgerEntry) => matchesProp(row.prop, prop) && (row.when?.(scoped) ?? true);
    const entry = ledger.find((row) => !row.within && applies(row) && row.from.includes(value));
    if (entry) {
      hits?.set(entry.id, (hits.get(entry.id) ?? 0) + 1);
      return entry.to;
    }
    let rewritten = value;
    for (const row of ledger) {
      if (!row.within || !applies(row)) continue;
      for (const from of row.from) {
        if (rewritten.includes(from)) {
          rewritten = rewritten.replaceAll(from, row.to);
          hits?.set(row.id, (hits.get(row.id) ?? 0) + 1);
        }
      }
    }
    let onTokens = onNewTokens(rewritten, tables.names, oracle.theme, own);
    if (prop === "box-shadow") {
      // A scale's shadow says its name, alone or beside a ring. Longest first: one may hold another.
      for (const [name, held] of shadowScale) onTokens = onTokens.replaceAll(held, `var(${name})`);
    }
    if (config.scales === false) return onTokens;
    return icon ? iconToken(prop, downwashToken(prop, onTokens)) : downwashToken(prop, onTokens);
  };
}

/** Whether two rule lists give the same value for every box, in every condition either one names and
 * every one that holds with another (hover with focus-visible). */
export function sameEffect(a: Entry[], b: Entry[], baseline?: Record<string, string>): boolean {
  // A rule written `<ancestor> &` (in-*) styles the element itself, in a state (asElementConditions).
  const left = bySubject(asElementConditions(a));
  const right = bySubject(asElementConditions(b));
  for (const subject of new Set([...left.keys(), ...right.keys()])) {
    const l = onBaseline(subject, left.get(subject) ?? [], baseline);
    const r = onBaseline(subject, right.get(subject) ?? [], baseline);
    const named = [...conditionsOf(l), ...conditionsOf(r)];
    const conditions = new Map<string, Condition>();
    for (const when of [...named, ...heldTogether(named)]) conditions.set(conditionKey(when), when);
    for (const when of conditions.values()) {
      const x = cascadeLonghands(l, when);
      const y = cascadeLonghands(r, when);
      for (const prop of new Set([...x.keys(), ...y.keys()])) {
        if (x.get(prop) !== y.get(prop)) return false;
      }
    }
  }
  return true;
}

/**
 * Whether two printings of the same rules keep the order of those that may meet on one element past the site's: two
 * subjects (`& h2 + *` and `& p`) of one weight that give a longhand two values, where the later wins. sameEffect
 * compares one subject at a time.
 */
export function sameOrder(a: Entry[], b: Entry[]): boolean {
  interface Row {
    subject: string;
    weight: number;
    order: number;
    text: string;
  }
  /** By longhand, then by subject and condition: the last rule that sets it. */
  const lastOf = (entries: Entry[]) => {
    const out = new Map<string, Map<string, Row>>();
    entries.forEach((entry, order) => {
      if (!isPast(entry.subject)) return;
      const weight = entrySpecificity(entry);
      const key = JSON.stringify([entry.subject, conditionKey(entry)]);
      for (const decl of entry.decls) {
        for (const longhand of longhandsOf(decl.prop)) {
          const rows = out.get(longhand) ?? new Map<string, Row>();
          rows.set(key, { subject: entry.subject, weight, order, text: `${decl.prop}: ${decl.value}` });
          out.set(longhand, rows);
        }
      }
    });
    return out;
  };
  const right = lastOf(b);
  for (const [longhand, rows] of lastOf(a)) {
    const list = [...rows];
    for (const [x, one] of list) {
      for (const [y, two] of list) {
        if (one.order >= two.order || one.subject === two.subject || one.weight !== two.weight || one.text === two.text) continue;
        const first = right.get(longhand)?.get(x);
        const second = right.get(longhand)?.get(y);
        if (first && second && first.order > second.order) return false;
      }
    }
  }
  return true;
}

/**
 * Whether a shared Module's layer is below this file's, so wherever both speak, the file's rule wins
 * whatever order the chunks arrive in. Unlayered is above every layer, so an unlayered Module is below
 * nothing. A project with no layers leaves the order to its bundler, which puts a composed sheet first.
 */
function sharedLayerIsBelow(config: MigrateConfig, from: string, layer: string | undefined): boolean {
  if (!config.layers?.length) return true;
  let path = from;
  for (const [prefix, target] of Object.entries(config.aliases ?? {})) {
    if (path.startsWith(prefix)) path = `${target}${path.slice(prefix.length)}`;
  }
  const sharedLayer = config.layers.find((row) => row.match.test(path))?.layer;
  if (!sharedLayer) return false;
  if (!layer) return true;
  // Layers rank in the order the config lists them, lowest first.
  const order = [...new Set(config.layers.map((row) => row.layer))];
  return order.indexOf(sharedLayer) < order.indexOf(layer);
}

/** Whether a site's classes are the ones listed, spacing aside. */
function sameClasses(a: string, b: string): boolean {
  return a.trim().split(/\s+/).join(" ") === b.trim().split(/\s+/).join(" ");
}

function layerFor(config: MigrateConfig, file: string): string | undefined {
  const path = relative(config.root, file).split(sep).join("/");
  return config.layers?.find((row) => row.match.test(path))?.layer;
}

interface ExistingModule {
  binding: string;
  path: string;
}

/** A file's own Module: the one beside it, named after it (`Thing.tsx`, `Thing.module.css`). */
function ownModulePath(file: string): string {
  return join(dirname(file), `${basename(file, extname(file))}.module.css`);
}

/**
 * The file's own Module, when the file already imports it, by any path: a relative one, an alias's, or one
 * from the root (sheetPath). Another Module it imports, one other files read too, is never its own: its
 * rules would land in a sheet those files share.
 */
function existingModule(t: typeof ts, sourceFile: ts.SourceFile, file: string, config: MigrateConfig): ExistingModule | null {
  const own = ownModulePath(file);
  for (const statement of sourceFile.statements) {
    if (
      t.isImportDeclaration(statement) &&
      t.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.endsWith(".module.css") &&
      statement.importClause?.name &&
      sheetPath(config, statement.moduleSpecifier.text, dirname(resolve(file))) === resolve(own)
    ) {
      return { binding: statement.importClause.name.text, path: own };
    }
  }
  return null;
}

/** Whether a piece of a site applies only sometimes. */
function isConditional(tree: Site["tree"], leaf: Leaf): boolean {
  const go = (node: Site["tree"], under: boolean): boolean | null => {
    switch (node.kind) {
      case "literal":
        return node.leaf.id === leaf.id ? under : null;
      case "opaque":
        return null;
      case "maybe":
        return go(node.item, true);
      case "either":
      case "all":
        for (const item of node.items) {
          const found = go(item, under || node.kind === "either");
          if (found !== null) return found;
        }
        return null;
    }
  };
  return go(tree, false) ?? false;
}

/** Names imported from the icon modules. */
function iconImports(t: typeof ts, sourceFile: ts.SourceFile, modules: string[]): Set<string> {
  const out = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!t.isImportDeclaration(statement) || !t.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!modules.includes(statement.moduleSpecifier.text)) continue;
    const named = statement.importClause?.namedBindings;
    if (named && t.isNamedImports(named)) for (const element of named.elements) out.add(element.name.text);
    if (statement.importClause?.name) out.add(statement.importClause.name.text);
  }
  return out;
}

/**
 * Tailwind as a migration reads it: a class that's the project's for the file (classKind: its stylesheet, or a plain
 * sheet the file imports, names it, fileClasses) stays as written, even where Tailwind knows the name too (`container`).
 */
export function keepingProjectClasses(oracle: Oracle, project: Set<string>): Oracle {
  if (project.size === 0) return oracle;
  const theirs = (token: string) => classKind(token, project, () => true) === "project";
  return {
    ...oracle,
    classCss: (token) => (theirs(token) ? null : oracle.classCss(token)),
    sorted: (tokens) => oracle.sorted(tokens.filter((token) => !theirs(token))),
    initial: (name) => oracle.initial(name),
    composed: (name) => oracle.composed(name),
    theme: (name) => oracle.theme(name),
    merge: (classes) => oracle.merge(classes),
  };
}

/**
 * Whether the project's merge drops one of two classes of a Module under the names bundlers give them
 * (`<file>-module__<hash>__<name>`, `<file>_<name>__<hash>`), said as a reason; undefined where it keeps both.
 * The names are made up, the Module's file name aside: only their shape counts.
 */
export function hashedNamesMerge(oracle: Pick<Oracle, "merge">, modulePath: string): string | undefined {
  const stem = basename(modulePath).replace(/\.module\.[a-z]+$/i, "").replace(/[^\w-]/g, "-");
  const schemes: [string, string][] = [
    [`${stem}-module__k3Xq9a__c0`, `${stem}-module__k3Xq9a__c1`],
    [`${stem}_c0__Ab3dE`, `${stem}_c1__Zq9xY`],
  ];
  for (const [a, b] of schemes) {
    const kept = oracle.merge(`${a} ${b}`).split(/\s+/).filter(Boolean);
    if (!kept.includes(a) || !kept.includes(b)) {
      return `a bundler names this Module's classes like ${a}, which the project's merge reads as a utility (given ${a} ${b}, it keeps ${kept.join(" ") || "nothing"})`;
    }
  }
  return undefined;
}

function classifyToken(oracle: Oracle, token: string): "known" | "unknown" | { refused: string } {
  const css = oracle.classCss(token);
  if (!css) return "unknown";
  return css.refused ? { refused: `${token} ${css.refused}` } : "known";
}

export function translate(context: MigrateContext, file: string, source = readFileSync(file, "utf8"), options: TranslateOptions = {}): Draft {
  const { config, typescript: t } = context;
  const sourceFile = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  // A class the project's stylesheet, or a plain sheet this file imports, names stays as written, even where Tailwind
  // knows the name too (classKind, fileClasses).
  const oracle = keepingProjectClasses(context.oracle, fileClasses(config, t, sourceFile));
  const mergeFunctions = config.mergeFunctions ?? ["cn"];
  const joinFunctions = config.joinFunctions ?? ["clsx", "classnames"];
  const read = readSites(t, sourceFile, {
    mergeFunctions,
    joinFunctions,
    refuse: (node, sf) => config.refuse?.(node, sf, t),
  });

  const lineOf = (pos: number) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
  const refusals = new Map<number, string>();
  const refuse = (site: Site, reason: string) => {
    if (!refusals.has(site.id)) refusals.set(site.id, reason);
  };

  // What each leaf contributes, in each way it's used.
  const known = (leaf: Leaf) => leaf.tokens.filter((token) => classifyToken(oracle, token) === "known");
  const tokensFor = (leaf: Leaf, merged: boolean) => {
    const own = merged ? oracle.merge(leaf.text).split(/\s+/).filter(Boolean) : leaf.tokens;
    return own.filter((token) => classifyToken(oracle, token) === "known");
  };

  for (const site of read.sites) {
    if (site.refused) refuse(site, site.refused);
    for (const name of site.through) {
      const uses = read.sharedElsewhere.get(name);
      if (uses) refuse(site, `${name} is also used outside class names (line ${uses.join(", ")})`);
    }
    const leaves = leavesOf(site.tree);
    for (const leaf of leaves) {
      if (leaf.interpolated) refuse(site, "a class name is built by interpolation");
      for (const token of leaf.tokens) {
        const kind = classifyToken(oracle, token);
        if (typeof kind === "object") refuse(site, kind.refused);
      }
    }
    if (leaves.every((leaf) => known(leaf).length === 0)) continue;
    // A composition value is read only on its own element. On a plain tag where every class is in
    // view, one that nothing reads does nothing. On a component, what it renders might read it.
    const closed = Boolean(site.tag && /^[a-z]/.test(site.tag)) && !hasOpaque(site.tree);
    if (!closed) {
      for (const leaf of leaves) {
        const lonely = orphans(tokensFor(leaf, site.merged), oracle);
        if (lonely.length > 0) refuse(site, `${lonely.join(" ")} sets a value nothing in its string reads`);
      }
    }
    if (!combinations(site.tree)) refuse(site, "too many combinations to prove");
  }

  // The bundler names the Module's classes after its file. Where the project's merge reads such a name as
  // a utility, a merging call drops one of two, or the class beside a utility of its kind: a site whose
  // classes would meet anything else in a merging call keeps them.
  const collapse = hashedNamesMerge(oracle, ownModulePath(file));
  if (collapse) {
    const passThroughTags = new Set(config.passThrough ?? []);
    for (const site of read.sites) {
      const leaves = leavesOf(site.tree);
      const converting = leaves.filter((leaf) => known(leaf).length > 0);
      if (converting.length === 0) continue;
      const plain = Boolean(site.tag && (/^[a-z]/.test(site.tag) || passThroughTags.has(site.tag)));
      const alone =
        !hasOpaque(site.tree) &&
        (combinations(site.tree) ?? [[]]).every((combo) => combo.filter((leaf) => known(leaf).length > 0).length + combo.filter((leaf) => leaf.tokens.length > known(leaf).length).length <= 1);
      if (!plain) refuse(site, `${collapse}, and these classes may reach a merging call ${site.tag ? `inside <${site.tag}>` : "where they're used"}`);
      else if (site.merged && !alone) refuse(site, `${collapse}, and these classes meet others in a merging call`);
    }
  }

  // A leaf has one replacement, so a leaf used two ways, or one site refused, holds the others back.
  const usedAs = new Map<number, Set<string>>();
  for (const site of read.sites) {
    for (const leaf of leavesOf(site.tree)) {
      const key = tokensFor(leaf, site.merged).join(" ");
      const set = usedAs.get(leaf.id) ?? new Set();
      set.add(key);
      usedAs.set(leaf.id, set);
    }
  }
  const spread = () => {
    let changed = false;
    const blocked = new Map<number, string>();
    for (const site of read.sites) {
      const reason = refusals.get(site.id);
      if (reason) for (const leaf of leavesOf(site.tree)) blocked.set(leaf.id, reason);
      for (const leaf of leavesOf(site.tree)) {
        if ((usedAs.get(leaf.id)?.size ?? 0) > 1) {
          blocked.set(leaf.id, "the same string is merged in one place and not in another");
        }
      }
    }
    for (const site of read.sites) {
      if (refusals.has(site.id)) continue;
      for (const leaf of leavesOf(site.tree)) {
        const reason = blocked.get(leaf.id);
        if (reason) {
          refuse(site, reason);
          changed = true;
        }
      }
    }
    return changed;
  };
  while (spread());

  // Rules, shared where two strings come to the same thing, in the order the file first uses them.
  const hits = new Map<string, number>();
  const iconNames = iconImports(t, sourceFile, config.iconModules ?? []);
  const isIcon = (site: Site) => Boolean(site.tag && iconNames.has(site.tag));
  const own = ownProperties(source);
  const quiet = { plain: tokenMapper(context, undefined, false, own), icon: tokenMapper(context, undefined, true, own) };
  const counted = { plain: tokenMapper(context, hits, false, own), icon: tokenMapper(context, hits, true, own) };
  const mapFor = (site: Site) => (isIcon(site) ? quiet.icon : quiet.plain);
  const countFor = (site: Site) => (isIcon(site) ? counted.icon : counted.plain);
  const ruleOf = new Map<number, string>();
  /** `leaves` runs beside `uses`: the leaf each use is. */
  const rules = new Map<string, { id: string; entries: Entry[]; uses: DraftRule["uses"]; leaves: number[] }>();
  const existing = existingModule(t, sourceFile, file, config);
  const modulePath = existing?.path ?? ownModulePath(file);
  const existingCss = options.existingCss ?? (kindOf(modulePath) === "file" ? readFileSync(modulePath, "utf8") : "");
  const held = readModule(existingCss, moduleAt(config, resolve(modulePath)));
  // Every class the Module names, a nested or `@scope` rule's too: a new rule's name can't be one of them.
  const taken = held.mentioned ?? held.classes;
  let counter = 0;
  const nextId = () => {
    let id = `c${counter++}`;
    while (taken.has(id)) id = `c${counter++}`;
    return id;
  };

  const assign = () => {
    ruleOf.clear();
    rules.clear();
    hits.clear();
    counter = 0;
    for (const site of read.sites) {
      if (refusals.has(site.id)) continue;
      for (const leaf of leavesOf(site.tree)) {
        const tokens = tokensFor(leaf, site.merged);
        if (tokens.length === 0) continue;
        const entries = writeRules(entriesFor(oracle, tokens), oracle, countFor(site));
        if (entries.length === 0) continue;
        const key = printRule("x", entries);
        let rule = rules.get(key);
        if (!rule) {
          rule = { id: nextId(), entries, uses: [], leaves: [] };
          rules.set(key, rule);
        }
        ruleOf.set(leaf.id, rule.id);
        rule.leaves.push(leaf.id);
        rule.uses.push({
          line: site.line,
          ...(site.tag ? { tag: site.tag } : {}),
          ...(site.attribute ? { attribute: site.attribute } : {}),
          classes: leaf.text,
          conditional: isConditional(site.tree, leaf),
        });
      }
    }
  };
  /** Which of two conflicting pieces goes last: merging says the later one, Tailwind's own order otherwise. */
  function winnerLast(site: Site, first: string, second: string): [string, string] {
    if (site.merged) return [first, second];
    const leaves = leavesOf(site.tree);
    const tokensOf = (id: string) => leaves.filter((leaf) => ruleOf.get(leaf.id) === id).flatMap((leaf) => tokensFor(leaf, false));
    const entriesOf = (id: string) => [...rules.values()].find((rule) => rule.id === id)?.entries ?? [];
    const joined = writeRules(entriesFor(oracle, [...tokensOf(first), ...tokensOf(second)]), oracle, mapFor(site));
    const inOrder = (a: string, b: string) => {
      let order = 0;
      return [...entriesOf(a), ...entriesOf(b)].map((entry) => ({ ...entry, order: order++ }));
    };
    return sameEffect(joined, inOrder(first, second), config.baseline) ? [first, second] : [second, first];
  }

  // Rules go in the order the cascade needs: where two pieces of one element set the same thing, the
  // later piece's rule comes later in the file, whichever string the file met first.
  function placeInOrder() {
    const list = [...rules.entries()];
    const byId = new Map(list.map(([key, rule]) => [rule.id, { key, rule }]));
    const after = new Map<string, Set<string>>();
    const sets = (id: string) => {
      const out = new Set<string>();
      for (const entry of byId.get(id)?.rule.entries ?? []) {
        const condition = JSON.stringify([entry.subject, conditionKey(entry)]);
        for (const { prop } of entry.decls) for (const longhand of longhandsOf(prop)) out.add(`${condition} ${longhand}`);
      }
      return out;
    };
    for (const site of read.sites) {
      if (refusals.has(site.id)) continue;
      const ids = leavesOf(site.tree).map((leaf) => ruleOf.get(leaf.id)).filter((id): id is string => Boolean(id));
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const first = ids[i]!;
          const second = ids[j]!;
          if (first === second) continue;
          const mine = sets(second);
          if ([...sets(first)].some((key) => mine.has(key))) {
            const [earlier, later] = winnerLast(site, first, second);
            const edges = after.get(later) ?? new Set();
            edges.add(earlier);
            after.set(later, edges);
          }
        }
      }
    }
    const placed = new Set<string>();
    const out: [string, (typeof list)[number][1]][] = [];
    const visiting = new Set<string>();
    const place = (id: string) => {
      if (placed.has(id) || visiting.has(id)) return;
      visiting.add(id);
      for (const before of after.get(id) ?? []) place(before);
      visiting.delete(id);
      placed.add(id);
      const row = byId.get(id)!;
      out.push([row.key, row.rule]);
    };
    for (const [, rule] of list) place(rule.id);
    rules.clear();
    for (const [key, rule] of out) rules.set(key, rule);
  }

  assign();
  placeInOrder();

  // A Module renames the animations it names, so a keyframe held globally has to come through a token.
  for (const site of read.sites) {
    if (refusals.has(site.id)) continue;
    for (const leaf of leavesOf(site.tree)) {
      const id = ruleOf.get(leaf.id);
      const rule = id && [...rules.values()].find((row) => row.id === id);
      const named = rule && rule.entries.some((entry) => entry.decls.some(({ prop, value }) => (prop === "animation" || prop === "animation-name") && !value.startsWith("var(") && value !== "none"));
      if (named) refuse(site, "names an animation a Module would rename: give it a token");
    }
  }
  while (spread());
  assign();
  placeInOrder();

  // Pieces that can be on one element at once must add up to what Tailwind gave them together.
  const moduleOrder = () => {
    const position = new Map([...rules.values()].map((rule, index) => [rule.id, index]));
    return position;
  };
  const interacts = (site: Site): boolean => {
    const position = moduleOrder();
    const byId = new Map([...rules.values()].map((rule) => [rule.id, rule]));
    for (const combo of combinations(site.tree) ?? []) {
      if (combo.length < 2) continue;
      const text = combo.map((leaf) => leaf.text).join(" ");
      const tokens = (site.merged ? oracle.merge(text) : text)
        .split(/\s+/)
        .filter((token) => token && classifyToken(oracle, token) === "known");
      const expected = writeRules(entriesFor(oracle, tokens), oracle, mapFor(site));
      const pieces = combo
        .map((leaf) => ruleOf.get(leaf.id))
        .filter((id): id is string => Boolean(id))
        .sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));
      let order = 0;
      const actual = pieces.flatMap((id) =>
        (byId.get(id)?.entries ?? []).map((entry) => ({ ...entry, order: order++ })),
      );
      if (!sameEffect(expected, actual, config.baseline)) return true;
    }
    return false;
  };
  let settled = false;
  while (!settled) {
    settled = true;
    for (const site of read.sites) {
      if (refusals.has(site.id) || leavesOf(site.tree).length < 2) continue;
      if (interacts(site)) {
        refuse(site, "its pieces interact, so they can't be separate rules");
        settled = false;
      }
    }
    if (!settled) {
      while (spread());
      assign();
      placeInOrder();
    }
  }

  // What a shared Module already says, on a plain tag with every class in view, it can keep saying.
  // Never in the shared Module's own layer: there, chunk order would decide between it and the rule.
  // A shared class in this file's own Module is the exception, on any site: one sheet, so its order is the source's.
  const passThrough = new Set(config.passThrough ?? []);
  const closedRules = new Set([...rules.values()].map((rule) => rule.id));
  for (const site of read.sites) {
    const open = !site.tag || (!/^[a-z]/.test(site.tag) && !passThrough.has(site.tag)) || hasOpaque(site.tree);
    if (open) for (const leaf of leavesOf(site.tree)) closedRules.delete(ruleOf.get(leaf.id) ?? "");
  }
  const layer = layerFor(config, file);
  const ownSheet = resolve(modulePath);
  const fromRoot = relative(config.root, file).split(sep).join("/");
  const atomOf = (entry: Entry, decl: { prop: string; value: string }) => JSON.stringify([entry.subject, conditionKey(entry), decl.prop, decl.value]);
  const sharedBlocks = (config.shared ?? [])
    .map((row) => ({ row, local: sheetPath(config, row.from, dirname(file)) === ownSheet }))
    .filter(({ row, local }) => local || sharedLayerIsBelow(config, row.from, layer))
    .map(({ row, local }) => {
      const entries = writeRules(entriesFor(oracle, row.classes), oracle, quiet.plain);
      return { row, local, entries, atoms: new Set(entries.flatMap((entry) => entry.decls.map((decl) => atomOf(entry, decl)))) };
    });
  const listed = (row: SharedRule, uses: DraftRule["uses"]) =>
    !row.sites || uses.every((use) => row.sites!.some((site) => site.file === fromRoot && sameClasses(site.classes, use.classes)));
  const compositions: Composition[] = [];
  const sharedOf = new Map<string, Entry[]>();
  const blockSource = [...rules.values()].map((rule) => {
    const closed = closedRules.has(rule.id);
    // What the base layer gives the element counts as held: composing a class that says it again changes nothing.
    const own = new Set([
      ...rule.entries.flatMap((entry) => entry.decls.map((decl) => atomOf(entry, decl))),
      ...leftToBaseline(rule.entries, config.baseline).map((decl) => atomOf({ at: [], states: [], subject: "", decls: [], order: 0 }, decl)),
    ]);
    // The biggest that fits: a rule holding a whole concept, at sites that are that concept, is that concept.
    const fit = sharedBlocks
      .filter(({ row, local, atoms }) => (closed || local) && listed(row, rule.uses) && atoms.size > 0 && [...atoms].every((atom) => own.has(atom)))
      .sort((x, y) => y.atoms.size - x.atoms.size)[0];
    if (!fit) return { id: rule.id, entries: rule.entries };
    compositions.push({ name: rule.id, classes: [fit.row.name], ...(fit.local ? {} : { from: fit.row.from }) });
    sharedOf.set(rule.id, fit.entries);
    const entries = rule.entries
      .map((entry) => ({ ...entry, decls: entry.decls.filter((decl) => !fit.atoms.has(atomOf(entry, decl))) }))
      .filter((entry) => entry.decls.length > 0);
    return { id: rule.id, entries };
  });

  // One class per element (the oneClass option): a site that already carries a class from the file's own
  // Module takes its new declarations under that class, where nothing else could tell (joinable). The rule
  // prints where it would have, under that name: the same declarations, the same place, the same weight.
  const joined = new Map<number, { name: string; root: ts.Expression }>();
  if (options.oneClass && existing && rules.size > 0) {
    const found = joinable({
      t,
      sourceFile,
      sites: read.sites,
      leaves: read.leaves,
      binding: existing.binding,
      held,
      ruleOf,
      joiners: new Set([...mergeFunctions, ...joinFunctions]),
      refused: (site) => refusals.has(site.id),
      composing: new Set(compositions.map((row) => row.name)),
      readers: () => otherReaders(config, modulePath, file),
    });
    for (const [id, row] of found) joined.set(id, row);
  }
  const ruleById = new Map([...rules.values()].map((rule) => [rule.id, rule]));
  const joinsOf = (id: string) => [
    ...new Set((ruleById.get(id)?.leaves ?? []).map((leaf) => joined.get(leaf)?.name).filter((name): name is string => Boolean(name))),
  ];
  const stillRead = (id: string) => (ruleById.get(id)?.leaves ?? []).some((leaf) => !joined.has(leaf));
  /** The names a rule prints under: its own while a site still reads it, and each class it joined. */
  const namesOf = (id: string) => [...(stillRead(id) ? [id] : []), ...joinsOf(id)];
  const renamed = (blocks: Block[]): Block[] => blocks.map((block) => ({ ...block, names: block.names.flatMap(namesOf) }));
  const classOf = (leaf: Leaf) => joined.get(leaf.id)?.name ?? ruleOf.get(leaf.id);

  // What a printing gives an element, read back as the sheet would be: each class a site's pieces carry
  // (as joined, or as the rules themselves), what it composes lowest.
  const effects = (blocks: Block[], joins: boolean) => {
    const printed = readModule(printModule(blocks, undefined, [], { fold: false }));
    const idOf = joins ? classOf : (leaf: Leaf) => ruleOf.get(leaf.id);
    return (combo: Leaf[]): Entry[] => {
      let lowest = -1_000_000;
      const ids = combo.map(idOf).filter((id): id is string => Boolean(id));
      return [...new Set(ids)]
        .flatMap((id) => [...(sharedOf.get(id) ?? []).map((entry) => ({ ...entry, order: lowest++ })), ...(printed.byClass.get(id) ?? [])])
        .sort((a, b) => a.order - b.order);
    };
  };
  /**
   * The first site whose element two printings treat differently, or null. Each way of printing is held to
   * the plain one, the proof's own subject, both read back alike: a site the plain one gets wrong in a
   * model's eyes (a global class written `:global(…)`) then counts against neither.
   */
  const firstChange = (before: (combo: Leaf[]) => Entry[], after: (combo: Leaf[]) => Entry[]): number | null => {
    for (const site of read.sites) {
      if (refusals.has(site.id)) continue;
      for (const combo of combinations(site.tree) ?? []) {
        const was = before(combo);
        const is = after(combo);
        if (!sameEffect(was, is, config.baseline) || !sameOrder(was, is)) return site.line;
      }
    }
    return null;
  };
  const factorable = blockSource.filter((rule) => rule.entries.length > 0);
  const plain = factorable.map((rule) => ({ names: [rule.id], entries: rule.entries }));
  // A join is the rule under the name the element already has, so it changes nothing. Were that ever not
  // so, every site keeps its two classes.
  if (joined.size > 0 && firstChange(effects(plain, false), effects(renamed(plain), true)) !== null) joined.clear();

  // Shared blocks, each kept only while every element still gets what it would unfactored. One that
  // doesn't is left out on its own and reported; the others keep theirs.
  const unfactoredEffects = effects(renamed(plain), true);
  const changedBy = (groups: FactorGroup[]) => firstChange(unfactoredEffects, effects(renamed(factorWith(factorable, groups)), true));
  const groups = factorGroups(factorable);
  let sharing: FactorGroup[] = groups;
  const unfactored: Unfactored[] = [];
  if (groups.length > 0 && changedBy(groups) !== null) {
    sharing = [];
    for (const group of groups) {
      const line = changedBy([...sharing, group]);
      if (line === null) sharing.push(group);
      else unfactored.push({ names: group.names.flatMap(namesOf), line, reason: `one shared block would change what the element at line ${line} gets` });
    }
  }
  const blocks = renamed(factorWith(factorable, sharing));

  // The rewrite.
  const usedNames = new Set<string>();
  const collect = (node: ts.Node) => {
    if (t.isIdentifier(node)) usedNames.add(node.text);
    t.forEachChild(node, collect);
  };
  collect(sourceFile);
  const binding = existing?.binding ?? (usedNames.has("styles") ? "moduleStyles" : "styles");
  const access = (id: string) => `${binding}.${id}`;

  const edits: Edit[] = [];
  const kept: Draft["kept"] = [];
  const restOf = (leaf: Leaf) => leaf.tokens.filter((token) => classifyToken(oracle, token) !== "known");
  const replaceLeaf = (leaf: Leaf) => {
    const id = ruleOf.get(leaf.id);
    if (!id) return;
    const rest = restOf(leaf);
    if (rest.length > 0) kept.push({ line: lineOf(leaf.start), classes: rest.join(" ") });
    const restText = rest.join(" ");
    let text: string;
    switch (leaf.form) {
      case "attribute":
        text = rest.length ? `{\`\${${access(id)}} ${restText}\`}` : `{${access(id)}}`;
        break;
      case "chunk": {
        const lead = /^\s/.test(leaf.text) ? " " : "";
        const trail = /\s$/.test(leaf.text) ? " " : "";
        text = `${lead}\${${access(id)}}${rest.length ? ` ${restText}` : ""}${trail}`;
        break;
      }
      case "key":
        text = rest.length ? `[\`\${${access(id)}} ${restText}\`]` : `[${access(id)}]`;
        break;
      default: {
        // Inside a template this string's edge space is what separates it from what's beside it.
        const lead = !leaf.directArgOf && /^\s/.test(leaf.text) ? " " : "";
        const trail = !leaf.directArgOf && /\s$/.test(leaf.text) ? " " : "";
        if (!rest.length && !lead && !trail) text = access(id);
        else if (leaf.directArgOf) text = `${access(id)}, "${restText}"`;
        else text = `\`${lead}\${${access(id)}}${rest.length ? ` ${restText}` : ""}${trail}\``;
      }
    }
    edits.push({ start: leaf.start, end: leaf.end, text });
  };
  const seenLeaves = new Set<number>();
  for (const leaf of read.leaves) {
    if (seenLeaves.has(leaf.id)) continue;
    seenLeaves.add(leaf.id);
    const join = joined.get(leaf.id);
    if (!join) {
      replaceLeaf(leaf);
      continue;
    }
    // A joined string leaves its site: the class beside it now says what it said.
    const rest = restOf(leaf);
    if (rest.length > 0) kept.push({ line: lineOf(leaf.start), classes: rest.join(" ") });
    edits.push(...leaveSite(t, sourceFile, join.root, leaf, rest));
  }

  // `cn("a b")` with one string has nothing to join any more.
  const dropJoiner = new Set<number>();
  for (const leaf of read.leaves) {
    const call = leaf.directArgOf;
    if (!call || call.arguments.length !== 1 || !ruleOf.has(leaf.id) || joined.has(leaf.id)) continue;
    if (leaf.tokens.some((token) => classifyToken(oracle, token) !== "known")) continue;
    edits.push({ start: call.getStart(sourceFile), end: leaf.start, text: "" });
    edits.push({ start: leaf.end, end: call.end, text: "" });
    dropJoiner.add(leaf.id);
  }

  // A held site says why where it stands, so nobody finishes it by hand. A note this tool wrote on an
  // earlier run says why the site is held now, and goes once the site converts.
  const comments = new Map<number, string>();
  {
    const byNode = new Map<ts.Node, { sites: Site[]; reasons: string[] }>();
    // Every site, so a note above one converted already (no classes of its own left) goes too.
    for (const site of read.sites) {
      const row = byNode.get(site.node) ?? { sites: [], reasons: [] };
      row.sites.push(site);
      const reason = refusals.get(site.id);
      if (reason && leavesOf(site.tree).some((leaf) => leaf.text.trim()) && !row.reasons.includes(reason)) row.reasons.push(reason);
      byNode.set(site.node, row);
    }
    // Short: the classes are right there below it, so a long list of them is named by its first two.
    const brief = (reason: string) => {
      const words = reason.split(" ");
      let lead = 0;
      while (lead < words.length && oracle.classCss(words[lead]!)) lead++;
      return lead > 2 ? [...words.slice(0, 2), `(and ${lead - 2} more)`, ...words.slice(lead)].join(" ") : reason;
    };
    for (const [node, row] of byNode) {
      const old = writtenHoldNote(sourceFile, node);
      if (row.reasons.length === 0) {
        if (old) edits.push({ start: old.start, end: old.end, text: "" });
        continue;
      }
      if (!(options.holdComments ?? true)) continue;
      const note = holdNote(sourceFile, node, row.reasons.map(brief).join("; "), Boolean(old));
      // The note already there says it as this one would: nothing is written.
      if (!note || (old && source.slice(old.start, old.end) === note.text)) continue;
      edits.push(old ? { start: old.start, end: old.end, text: note.text } : { start: note.at, end: note.at, text: note.text });
      for (const site of row.sites) if (refusals.has(site.id)) comments.set(site.id, note.comment);
    }
  }

  let output = applyEdits(source, edits);

  if (ruleOf.size > 0 && !existing) {
    output = addImport(t, output, file, binding, `./${basename(modulePath)}`);
  }
  output = removeUnusedImports(t, output, file, [...mergeFunctions, ...joinFunctions]);

  const draftRules: DraftRule[] = [];
  const joinedRules: JoinedRule[] = [];
  for (const [position, rule] of [...rules.values()].entries()) {
    const composed = compositions.find((row) => row.name === rule.id);
    const uses = rule.uses.filter((_, index) => !joined.has(rule.leaves[index]!));
    if (uses.length > 0) {
      draftRules.push({
        id: rule.id,
        hash: createHash("sha1").update(printRule("x", rule.entries)).digest("hex").slice(0, 12),
        css: printRule(rule.id, rule.entries),
        entries: rule.entries,
        uses,
        position,
        ...(composed ? { composes: { name: composed.classes[0]!, from: composed.from ?? `./${basename(modulePath)}` } } : {}),
      });
    }
    for (const name of joinsOf(rule.id)) {
      joinedRules.push({
        name,
        css: printRule(name, rule.entries),
        entries: rule.entries,
        uses: rule.uses.filter((_, index) => joined.get(rule.leaves[index]!)?.name === name),
        position,
      });
    }
  }

  const newCss = rules.size > 0 ? printModule(blocks, layer, compositions, { scales: context.config.scales ?? true }) : "";
  const moduleCss = withNewRules(existingCss, newCss, basename(file));

  const refused: Refusal[] = [];
  for (const site of read.sites) {
    const reason = refusals.get(site.id);
    if (!reason) continue;
    const classes = leavesOf(site.tree).map((leaf) => leaf.text).join(" | ");
    const comment = comments.get(site.id);
    if (classes.trim()) refused.push({ line: site.line, classes, reason, ...(comment ? { comment } : {}) });
  }

  const suspects = read.stringsOutside
    .filter((row) => readsAsClasses(row.text, oracle))
    .map((row) => ({ line: row.line, text: row.text }));

  return {
    file,
    moduleFile: modulePath,
    binding,
    source,
    output: normalizeEol(output, source),
    moduleBefore: existingCss,
    moduleCss,
    moduleClasses: [...taken],
    rules: draftRules,
    joined: joinedRules,
    unfactored,
    refused,
    kept,
    suspects,
    ledger: hits,
  };
}

/**
 * The Module with the new rules after it. What was there stays byte for byte; the new rules follow a
 * blank line and a note saying where they came from, in the Module's own line endings.
 */
function withNewRules(before: string, added: string, from: string): string {
  if (!added) return before;
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const text = added.replace(/\r?\n/g, eol);
  if (!before.trim()) return before + text;
  let joint = before;
  if (!joint.endsWith("\n")) joint += eol;
  if (!/\n[ \t]*\r?\n$/.test(joint)) joint += eol;
  return `${joint}/* Translated from the Tailwind utility classes in ${from} (downwash). */${eol}${text}`;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** A site's root expression, where the site is a class attribute that is one: `className={…}`. */
function classRoot(t: typeof ts, site: Site): ts.Expression | undefined {
  if (!site.attribute || site.attribute.includes(".") || !t.isJsxAttribute(site.node)) return undefined;
  const init = site.node.initializer;
  if (!init || !t.isJsxExpression(init) || !init.expression) return undefined;
  let root = init.expression;
  while (t.isParenthesizedExpression(root)) root = root.expression;
  return root;
}

interface JoinInput {
  t: typeof ts;
  sourceFile: ts.SourceFile;
  sites: Site[];
  leaves: Leaf[];
  /** The binding the file reads its own Module through. */
  binding: string;
  /** The Module as it was. */
  held: ModuleRules;
  ruleOf: Map<number, string>;
  joiners: Set<string>;
  refused: (site: Site) => boolean;
  /** Rules that compose a shared class. */
  composing: Set<string>;
  /** Other files that read the Module: asked only when there's something to join. */
  readers: () => string[];
}

/**
 * The strings whose declarations can go under the Module class their site already carries, by leaf. A
 * class takes them when every one of these holds:
 * - the Module defines it, and no other class in it composes it;
 * - no other file reads the Module, and this one reads the class only by name (`styles.x`), never the
 *   Module as a whole, and only as a direct piece of a class attribute (`className={cn(…, styles.x)}`);
 * - every such site is converted, carries no other class from the Module directly, and has exactly one
 *   string of its own with a rule, a direct piece too (so as unconditional as the class), used by no
 *   other site, its rule composing nothing;
 * - and that rule is the same at each of them, so the class says the same thing everywhere it is.
 */
function joinable(input: JoinInput): Map<number, { name: string; root: ts.Expression }> {
  const { t, sourceFile, binding } = input;
  const out = new Map<number, { name: string; root: ts.Expression }>();
  const nameOf = (node: ts.Node): string | undefined => {
    if (t.isPropertyAccessExpression(node) && t.isIdentifier(node.expression) && node.expression.text === binding) return node.name.text;
    if (t.isElementAccessExpression(node) && t.isIdentifier(node.expression) && node.expression.text === binding && t.isStringLiteralLike(node.argumentExpression)) {
      return node.argumentExpression.text;
    }
    return undefined;
  };

  // Every read of the binding: a class by name, or the Module as a whole, which could reach any class.
  const reads = new Map<string, ts.Node[]>();
  let whole = false;
  const scan = (node: ts.Node) => {
    if (t.isIdentifier(node) && node.text === binding) {
      const parent = node.parent;
      const named = "name" in parent && (parent as { name?: ts.Node }).name === node;
      if (
        t.isImportClause(parent) ||
        (named && !t.isShorthandPropertyAssignment(parent) && !t.isVariableDeclaration(parent) && !t.isParameter(parent) && !t.isBindingElement(parent) && !t.isExportSpecifier(parent))
      ) {
        // The import itself, or a property or attribute that only shares its name.
      } else if ((t.isPropertyAccessExpression(parent) || t.isElementAccessExpression(parent)) && parent.expression === node && nameOf(parent) !== undefined) {
        const name = nameOf(parent)!;
        reads.set(name, [...(reads.get(name) ?? []), parent]);
      } else whole = true;
    }
    t.forEachChild(node, scan);
  };
  scan(sourceFile);
  // `export { styles }` hands the whole Module to whoever imports it, as does re-exporting a Module itself.
  const reexportsModule = sourceFile.statements.some(
    (statement) => t.isExportDeclaration(statement) && statement.moduleSpecifier && t.isStringLiteral(statement.moduleSpecifier) && /\.module\.[a-z]+$/i.test(statement.moduleSpecifier.text),
  );
  if (whole || reexportsModule) return out;

  // What each class attribute holds directly: its pieces, each on the element whenever the site is.
  const leafAt = new Map(input.leaves.map((leaf) => [leaf.start, leaf]));
  const sitesOf = new Map<number, number>();
  for (const site of input.sites) {
    for (const id of new Set(leavesOf(site.tree).map((leaf) => leaf.id))) sitesOf.set(id, (sitesOf.get(id) ?? 0) + 1);
  }
  interface Placement {
    site: Site;
    root: ts.Expression;
    names: string[];
    leaves: Leaf[];
  }
  const directAt = new Map<ts.Node, Placement>();
  for (const site of input.sites) {
    const root = classRoot(t, site);
    if (!root) continue;
    const placement: Placement = { site, root, names: [], leaves: [] };
    const piece = (node: ts.Expression) => {
      const name = nameOf(node);
      if (name !== undefined) {
        placement.names.push(name);
        directAt.set(node, placement);
      } else if (t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) {
        const leaf = leafAt.get(node.getStart(sourceFile));
        if (leaf) placement.leaves.push(leaf);
      }
    };
    if (t.isCallExpression(root) && input.joiners.has(root.expression.getText(sourceFile))) root.arguments.forEach(piece);
    else if (t.isTemplateExpression(root)) {
      for (const span of root.templateSpans) piece(span.expression);
      for (const chunk of [root.head, ...root.templateSpans.map((span) => span.literal)]) {
        const leaf = leafAt.get(chunk.getStart(sourceFile) + 1);
        if (leaf?.form === "chunk") placement.leaves.push(leaf);
      }
    } else piece(root);
  }

  const composedHere = (name: string) => [...input.held.composes.values()].some((list) => list.some((row) => row.name === name && !row.from));
  for (const [name, nodes] of reads) {
    if (!input.held.classes.has(name) || composedHere(name)) continue;
    const at = nodes.map((node) => directAt.get(node));
    if (at.some((placement) => !placement)) continue;
    let rule: string | undefined;
    const found: [Leaf, Placement][] = [];
    for (const placement of new Set(at as Placement[])) {
      const ruled = placement.leaves.filter((leaf) => input.ruleOf.has(leaf.id));
      const leaf = ruled.length === 1 ? ruled[0]! : undefined;
      const id = leaf && input.ruleOf.get(leaf.id);
      const fits =
        !input.refused(placement.site) &&
        placement.names.length === 1 &&
        leaf &&
        id &&
        sitesOf.get(leaf.id) === 1 &&
        !input.composing.has(id) &&
        (rule === undefined || rule === id);
      if (!fits) {
        found.length = 0;
        break;
      }
      rule = id;
      found.push([leaf, placement]);
    }
    for (const [leaf, placement] of found) out.set(leaf.id, { name, root: placement.root });
  }
  if (out.size > 0 && input.readers().length > 0) return new Map();
  return out;
}

/** The edits that take a joined string out of its site, leaving any class Tailwind doesn't know. */
function leaveSite(t: typeof ts, sourceFile: ts.SourceFile, root: ts.Expression, leaf: Leaf, rest: string[]): Edit[] {
  if (t.isCallExpression(root)) {
    if (rest.length > 0) {
      const quote = sourceFile.text[leaf.start]!;
      return [{ start: leaf.start, end: leaf.end, text: `${quote}${rest.join(" ")}${quote}` }];
    }
    const args = root.arguments;
    const index = args.findIndex((arg) => arg.getStart(sourceFile) === leaf.start);
    // `cn("a", styles.x)` is `styles.x`: one piece has nothing to join.
    if (args.length === 2) return [{ start: root.getStart(sourceFile), end: root.end, text: args[1 - index]!.getText(sourceFile) }];
    return index < args.length - 1
      ? [{ start: leaf.start, end: args[index + 1]!.getStart(sourceFile), text: "" }]
      : [{ start: args[index - 1]!.end, end: leaf.end, text: "" }];
  }
  if (t.isTemplateExpression(root)) {
    const chunks = [root.head, ...root.templateSpans.map((span) => span.literal)];
    const at = chunks.findIndex((chunk) => chunk.getStart(sourceFile) + 1 === leaf.start);
    const lead = /^\s/.test(leaf.text) ? " " : "";
    const trail = /\s$/.test(leaf.text) ? " " : "";
    if (rest.length > 0) return [{ start: leaf.start, end: leaf.end, text: `${lead}${rest.join(" ")}${trail}` }];
    // Between two pieces it is what keeps them apart.
    if (at > 0 && at < chunks.length - 1) return [{ start: leaf.start, end: leaf.end, text: " " }];
    if (root.templateSpans.length === 1 && chunks.every((chunk, index) => index === at || !chunk.text.trim())) {
      return [{ start: root.getStart(sourceFile), end: root.end, text: root.templateSpans[0]!.expression.getText(sourceFile) }];
    }
    return [{ start: leaf.start, end: leaf.end, text: "" }];
  }
  return [];
}

const HOLD_WORDS = /downwash|tailwind|on purpose|held|by hand/i;
const COMMENT = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
const NOTE_LINE = /^[ \t]*\/\/ Left as written on purpose \(downwash\):[^\n]*\n$/;
const NOTE_INLINE = /\/\* Left as written on purpose \(downwash\):(?:(?!\*\/)[\s\S])*\*\/ $/;

/** The note `holdNote` wrote for this node on an earlier run, where it still stands: the line above it, or just before it. */
function writtenHoldNote(sourceFile: ts.SourceFile, node: ts.Node): { start: number; end: number } | null {
  const source = sourceFile.text;
  const start = node.getStart(sourceFile);
  const own = source.lastIndexOf("\n", start - 1) + 1;
  const lead = source.slice(own, start);
  if (lead.trim()) {
    const inline = NOTE_INLINE.exec(lead);
    return inline ? { start: own + inline.index, end: start } : null;
  }
  if (own === 0) return null;
  const above = source.lastIndexOf("\n", own - 2) + 1;
  return NOTE_LINE.test(source.slice(above, own)) ? { start: above, end: own } : null;
}

/**
 * Where to say why a site is held, and what: on a line of its own above it where it starts a line, just
 * before it otherwise. Always a comment the parser skips, never a JSX child, so the file's shape stays.
 * Nothing when a comment on the line above, or before it on its own line, already speaks of it, unless
 * that comment is this tool's own earlier note (`replacing`), which this one takes the place of.
 */
function holdNote(sourceFile: ts.SourceFile, node: ts.Node, reason: string, replacing = false): { at: number; text: string; comment: string } | null {
  const source = sourceFile.text;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const comment = `Left as written on purpose (downwash): ${reason.replace(/\s+/g, " ").trim().replaceAll("*/", "* /")}`;
  const lineStart = (pos: number) => source.lastIndexOf("\n", pos - 1) + 1;
  const start = node.getStart(sourceFile);
  const own = lineStart(start);
  const ownLine = !source.slice(own, start).trim();
  const at = ownLine ? own : start;
  const text = ownLine ? `${source.slice(own, start)}// ${comment}${eol}` : `/* ${comment} */ `;
  const top = own === 0 ? 0 : lineStart(own - 1);
  if (!replacing) for (const match of source.slice(top, start).matchAll(COMMENT)) if (HOLD_WORDS.test(match[0])) return null;
  return { at, text, comment };
}

// Who else reads a Module's classes: files that name it in an import (`from`, `import(…)`, `require(…)`),
// a `composes … from`, an `@value … from` or an `@import`, found by a walk of the project kept for the run
// (beside the Module, a fresh look every time). A path in any other string, such as a test reading the
// sheet's text, puts no class on anything; nor does a test, which ships nothing and finds a class by a
// name that a join leaves as it was.
const READER_FILE = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|mdx)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
// Only installed packages are skipped: a reader in build/, out/, coverage/ or a dot-folder (.storybook/) ships
// as much as any. `.git` holds git's own objects, never a file a bundler reads.
const SKIPPED_DIR = /^(?:node_modules|\.git)$/;
const MODULE_SPEC =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|@import\s+(?:url\(\s*)?)["']([^"'\s]+\.module\.(?:css|scss|sass|less))["']|@import\s+url\(\s*([^"'\s()]+\.module\.(?:css|scss|sass|less))\s*\)/g;
const projectReaders = new Map<string, Map<string, Set<string>>>();

const pathKey = (path: string) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));

function readersIn(config: MigrateConfig, dir: string, deep: boolean, into: Map<string, Set<string>>) {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (deep && !SKIPPED_DIR.test(entry.name)) readersIn(config, path, true, into);
      continue;
    }
    if (!entry.isFile() || !READER_FILE.test(entry.name) || TEST_FILE.test(entry.name) || entry.name.startsWith(".env")) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (!text.includes(".module.")) continue;
    for (const match of text.matchAll(MODULE_SPEC)) {
      const spec = (match[1] ?? match[2])!;
      const target = sheetPath(config, spec, dirname(path));
      // A path this can't follow (a package's, or one from the root that neither the root nor the public
      // folder holds) counts by its file name: better a join missed than one misplaced. A bare file name
      // imports nothing: it's only a string.
      if (!target && !spec.includes("/")) continue;
      const key = target ? pathKey(target) : `?${basename(spec).toLowerCase()}`;
      const set = into.get(key) ?? new Set<string>();
      set.add(pathKey(path));
      into.set(key, set);
    }
  }
}

/** Files other than `file` that read the Module at `modulePath`. */
function otherReaders(config: MigrateConfig, modulePath: string, file: string): string[] {
  const rootKey = pathKey(config.root);
  let project = projectReaders.get(rootKey);
  if (!project) {
    project = new Map();
    readersIn(config, config.root, true, project);
    projectReaders.set(rootKey, project);
  }
  const beside = new Map<string, Set<string>>();
  readersIn(config, dirname(modulePath), false, beside);
  const self = pathKey(file);
  const out = new Set<string>();
  for (const map of [project, beside]) {
    for (const key of [pathKey(modulePath), `?${basename(modulePath).toLowerCase()}`]) {
      for (const reader of map.get(key) ?? []) if (reader !== self) out.add(reader);
    }
  }
  return [...out];
}

function normalizeEol(output: string, source: string): string {
  return source.includes("\r\n") ? output.replace(/\r?\n/g, "\r\n") : output;
}

/** A string that could only be classes: all of it Tailwind's, and unlike a word in a sentence. */
function readsAsClasses(text: string, oracle: Oracle): boolean {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (!tokens.every((token) => oracle.classCss(token))) return false;
  return tokens.length >= 2 || /[-:/\[]/.test(tokens[0]!);
}

function applyEdits(source: string, edits: { start: number; end: number; text: string }[]): string {
  let out = source;
  for (const edit of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

/** The stylesheet goes last among a file's imports, as CSS order follows import order. */
function addImport(t: typeof ts, source: string, file: string, binding: string, path: string): string {
  const sourceFile = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const line = `import ${binding} from "${path}";`;
  const imports = sourceFile.statements.filter((s) => t.isImportDeclaration(s));
  const last = imports.at(-1);
  if (last) return `${source.slice(0, last.end)}${eol}${line}${source.slice(last.end)}`;
  const directives = sourceFile.statements.filter(
    (s) => t.isExpressionStatement(s) && t.isStringLiteral(s.expression),
  );
  const after = directives.at(-1);
  if (after) return `${source.slice(0, after.end)}${eol}${eol}${line}${source.slice(after.end)}`;
  return `${line}${eol}${eol}${source}`;
}

/** A joining function nothing calls any more leaves the imports. */
function removeUnusedImports(t: typeof ts, source: string, file: string, names: string[]): string {
  const sourceFile = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const uses = new Map<string, number>();
  const count = (node: ts.Node) => {
    if (t.isIdentifier(node) && !t.isImportSpecifier(node.parent)) uses.set(node.text, (uses.get(node.text) ?? 0) + 1);
    t.forEachChild(node, count);
  };
  count(sourceFile);
  const edits: { start: number; end: number; text: string }[] = [];
  for (const statement of sourceFile.statements) {
    if (!t.isImportDeclaration(statement)) continue;
    const named = statement.importClause?.namedBindings;
    if (!named || !t.isNamedImports(named)) continue;
    const unused = named.elements.filter((el) => names.includes(el.name.text) && !uses.get(el.name.text));
    if (unused.length === 0) continue;
    if (unused.length === named.elements.length && !statement.importClause?.name) {
      let end = statement.end;
      if (source.slice(end, end + 2) === "\r\n") end += 2;
      else if (source[end] === "\n") end += 1;
      edits.push({ start: statement.getStart(sourceFile), end, text: "" });
    } else {
      const kept = named.elements.filter((el) => !unused.includes(el));
      edits.push({
        start: named.getStart(sourceFile),
        end: named.end,
        text: `{ ${kept.map((el) => el.getText(sourceFile)).join(", ")} }`,
      });
    }
  }
  return applyEdits(source, edits);
}
