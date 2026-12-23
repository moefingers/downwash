// The proof, kept apart from what it checks: a converted file's logic and words are untouched, and
// each element's new rules give what its old classes gave, in every theme and condition. A
// difference that isn't on the ledger fails.

import { readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type ts from "typescript";
import { cascadeWinners, conditionKey, conditionsOf, bySubject, entrySpecificity, type Condition, type Entry, type LayerOrder, type Winner } from "../css/cascade.ts";
import {
  globalsUnwrapped,
  isImported,
  kindOf,
  localMentions,
  matchedIn,
  moduleClass,
  readModule,
  readStylesheet,
  valuesOut,
  withoutGlobals,
  type Apply,
  type ModuleRules,
  type TokenTables,
  type UnreadImport,
} from "../css/sheet.ts";
import { escapeClass, specificity, writeSelector } from "../css/selector.ts";
import { comparable, mapVars, reduceCalc, splitTopLevel, tidy } from "../css/values.ts";
import { longhandChanges } from "../css/longhands.ts";
import { baseline, baselineReading, combine, COMBINED_CONDITIONS, onBaseline, ownProperties, resolveCompositions, settle } from "./compose.ts";
import { entriesFor, type Oracle } from "./oracle.ts";
import { combinations, readPath, readPathOf, readSites, splitBuilt, unwrap, type ClassTree, type ReadPath, type Site } from "./sites.ts";
import { classKind, cssImports, DEFAULT_DARK_STATE, matchesProp, moduleAt, projectClasses, rootOptions, sheetPath, siteKey, type MigrateConfig } from "./config.ts";
import {
  aroundWords,
  asElementConditions,
  classAttributeReason,
  checkReach,
  classStateReason,
  compareRanked,
  landOn,
  layoutOf,
  matchedOf,
  ownClasses,
  pairRules,
  passedFlips,
  plainClasses,
  rankOn,
  rootFlips,
  RULE,
  ruleOf,
  selectorOf,
  testsClassAttribute,
  classAttributeWords,
  uncertainReason,
  unreadReason,
  type Classes,
  type Layout,
  type Place,
  type PlacedRule,
  type ReachInput,
  type RuleLanding,
  type Ruled,
  type RuleText,
} from "./reach.ts";

export type Theme = "light" | "dark";

export interface Difference {
  line: number;
  classes: string;
  theme: Theme;
  subject: string;
  condition: string;
  prop: string;
  before: string | undefined;
  after: string | undefined;
}

export interface VerifyReport {
  file: string;
  /** Places the file's logic or words moved. Must be empty. */
  structure: string[];
  /** Values that changed without a ledger entry. Must be empty. */
  differences: Difference[];
  /**
   * What couldn't be compared, and why. A person looks at each. Called without `oldModuleCss`, a converted
   * site that reads a class from the file's own Module is one, and its reason says to pass it.
   */
  unproved: UnprovedRow[];
  /** Sites proved equal, and how many values differ under each ledger entry. */
  proved: number;
  ledger: Map<string, number>;
  /**
   * The rows about the project this proof assumes (projectUnproved), the same for every file: while one stands open
   * (settleProject), the file isn't proved, whatever its own rows say.
   */
  project?: ProjectRow[];
  /** Imports the file's Modules make of paths the site serves from elsewhere (servedElsewhere): not followed, by choice. */
  elsewhere?: UnreadImport[];
}

/** One unproved row: where, on a line of the file as it was, and why. */
export interface UnprovedRow {
  line: number;
  reason: string;
  /**
   * `change` where the row states a change (plain classes, what's passed through, the number of combinations or
   * of class sites, a class with no rule): `accept` never takes one. `unread` where something couldn't be compared.
   */
  kind?: "change" | "unread";
  /** The class site of the file as it was that the row is about, as siteKey names it: absent where it's about none. */
  site?: string;
}

export interface VerifyContext {
  config: MigrateConfig;
  oracle: Oracle;
  typescript: typeof ts;
  /** Tokens the new CSS reads. */
  tables: TokenTables;
  /** Custom properties the old CSS read, the theme's aside. */
  oldTables: TokenTables;
  /** Custom properties the file sets for itself (ownProperties): both sides keep them unresolved. */
  own?: Set<string>;
  /**
   * Cascade layers lowest first. verify() reads them from the project's stylesheet and the file's
   * Modules; without them the cascade ranks every rule as if in one layer.
   */
  layers?: LayerOrder;
}

/** The layer Tailwind writes its utilities in. */
const UTILITIES = "utilities";
/** Document order between sheets: the global stylesheet (Tailwind's utilities first), then each Module. */
const GLOBAL_ORDER = 3_000_000;
const SHEET_ORDER = 10_000_000;
const COMPOSED_ORDER = -1_000_000;

/**
 * Where what the project's base layer gives every element (config.baseline) stands: as its stylesheet's `*` rule, right
 * after Tailwind's reset (its preflight's own rules, at any depth it's imported), before anything the stylesheet says or
 * imports after it. `start` is where the stylesheet's rules start in the order they're placed on. Where the stylesheet
 * brings no reset, its place can't be read: the first of baselinePlaces, the start.
 */
export function baselineOrder(context: VerifyContext, start = GLOBAL_ORDER): number {
  return start + (globalSheet(context)?.afterReset ?? 0) - 0.5;
}

/**
 * Each place the baseline may stand among the rules compared, their orders `shift`ed as reach boxes them: right after
 * the reset (baselineOrder); where the stylesheet brings none, anywhere in it, so at its start, at its end, and right
 * after each rule of no weight in the base layer that ranks there (the only places where which of them it beats
 * changes), each compared, and the site said where they differ (BASELINE_UNPLACED).
 */
export function baselinePlaces(context: VerifyContext, entries: Entry[] = [], shift = 0): number[] {
  const start = GLOBAL_ORDER + shift;
  const end = SHEET_ORDER + shift;
  if (context.config.baseline === undefined || globalSheet(context)?.afterReset !== undefined) return [baselineOrder(context, start)];
  const after = entries.filter((entry) => entry.layer === "base" && entry.order >= start && entry.order < end && entrySpecificity(entry) === 0).map((entry) => entry.order + 0.5);
  return [...new Set([start - 0.5, ...after, end - 0.5])].sort((a, b) => a - b);
}

/** Why a site whose comparison turns on where the baseline stands, where that can't be read, is unproved. */
export const BASELINE_UNPLACED = "the stylesheet brings no Tailwind reset, so where `baseline`'s `*` rule stands among its base rules can't be read, and that changes what wins here";

/** A row about the project rather than one file: what each proof assumes until a person accepts it (`accept`). */
export interface ProjectRow {
  /** The sheet that says it, from the root, `/`-separated. */
  file: string;
  line: number;
  /** What the row is keyed to, as `accept` is asked about it: the at-rule as written (`@plugin "@example/forms"`). */
  site: string;
  reason: string;
  /** The reason a person gave for it in the config's `accept` (settleProject), where one did: the run's report says so. */
  accepted?: string;
}

/**
 * The rows about the project its files' proofs share: each `@plugin` and `@config` the stylesheet names, as a plugin
 * can add rules to the base layer that no sheet the proof reads holds. Each proof assumes it adds none; while a row
 * stands open, no run is proved, though each file's own rows stay as they are.
 */
export function projectUnproved(context: VerifyContext): ProjectRow[] {
  const { root } = context.config;
  return (globalSheet(context)?.plugins ?? []).map(({ text, file, line }) => ({
    file: relative(root, file).split(sep).join("/"),
    line,
    site: text,
    reason: `${text}: a plugin's base styles aren't read here, so each file's proof assumes it adds none`,
  }));
}

/** A comparison's differences as one text: two comparisons that say the same. */
export function sameRows(comparison: Comparison): string {
  return JSON.stringify(comparison.differences.map((row) => [row.theme, row.condition, row.subject, row.prop, row.before, row.after]));
}

/**
 * Where Tailwind's utilities start in the order rules are placed on: where the stylesheet writes them (`@tailwind
 * utilities`, its import of `tailwindcss`), each then in Tailwind's own order; before the stylesheet where it doesn't say.
 */
export function utilitiesOrder(context: VerifyContext, start = GLOBAL_ORDER): number {
  const at = globalSheet(context)?.utilitiesAt;
  return at === undefined ? 0 : start + at;
}

const NEW_DARK = /^:where\(\s*:global\(\.dark\)\s*,\s*:global\(\.dark\)\s*\*\s*\)$/;

/** A theme's view of some rules: a dark-only rule always applies in the dark, never in the light. */
function inTheme(entries: Entry[], theme: Theme, darkStates: string[]): Entry[] {
  const isDark = (state: string) => darkStates.includes(state) || NEW_DARK.test(state);
  const out: Entry[] = [];
  for (const entry of entries) {
    if (entry.states.some(isDark)) {
      if (theme === "dark") out.push({ ...entry, states: entry.states.filter((s) => !isDark(s)) });
    } else out.push(entry);
  }
  return out;
}

function resolveWith(
  value: string,
  table: Map<string, string>,
  theme?: (name: string) => string | undefined,
  own?: Set<string>,
): string {
  return mapVars(value, (name, fallback) => {
    if (own?.has(name)) return null;
    const held = table.get(name) ?? theme?.(name);
    if (held !== undefined) return held;
    return fallback ?? null;
  });
}

/** A value as compared: one that won by `!important` isn't the same as one that didn't, whatever it says. */
function marked(value: string, winner: Winner | undefined): string {
  return winner?.important ? `${value} !important` : value;
}

/** What the `transition` shorthand resets, and to what, when it doesn't say it. */
const TRANSITION_RESETS = new Map([
  ["transition-delay", "0s"],
  ["transition-behavior", "normal"],
]);

/**
 * A `transition` shorthand into `out`, as longhands. A delay or behaviour it doesn't say goes back to its
 * initial value, which is what a side that sets none has too (unset).
 */
function setTransition(out: Map<string, string>, value: string, winner: Winner | undefined) {
  for (const [longhand, part] of expandTransition(reduceCalc(tidy(value)))) out.set(longhand, marked(comparable(part), winner));
}

/** What a longhand is where nothing sets it, where the comparison needs it: the reset's, or the shorthand's resets. */
export function unset(longhand: string): string | undefined {
  const initial = TRANSITION_RESETS.get(longhand);
  return baseline(longhand) ?? (initial === undefined ? undefined : comparable(initial));
}

/**
 * How the comparison reads a longhand of a box that no rule there sets: on the element, what the project's base layer
 * gives it where the config says (baseline, as onBaseline puts it beneath both sides); else as unset says; undefined
 * where it reads nothing, or a shorthand it can't read by value.
 */
export function unsetReading(config: MigrateConfig): (longhand: string, box: string) => string | undefined {
  const given = baselineReading(config.baseline);
  return (longhand, box) => (box === "" && given.has(longhand) ? given.get(longhand) : unset(longhand));
}

function oldValues(entries: Entry[], when: Condition, context: VerifyContext, theme: Theme): Map<string, string> {
  const table = context.oldTables[theme];
  const out = new Map<string, string>();
  const winners = cascadeWinners(entries, when, context.layers);
  const values = new Map([...winners].map(([prop, winner]) => [prop, winner.value]));
  const resolved = resolveCompositions(values, context.oracle);
  for (const [prop, value] of resolved) {
    let settled = settle(prop, value);
    // An intended change inside a longer value is made before comparing, and counted where it's allowed.
    for (const row of context.config.ledger ?? []) {
      if (!row.within || !matchesProp(row.prop, prop)) continue;
      for (const from of row.from) settled = settled.replaceAll(from, row.to);
    }
    const resolvedTable = (name: string) => table.get(name) ?? context.tables[theme].get(name) ?? context.oracle.theme(name);
    const own = context.own;
    const plain = mapVars(settled, (name, fallback) => (own?.has(name) ? null : resolvedTable(name) ?? fallback ?? null));
    if (prop === "transition") setTransition(out, plain, winners.get(prop));
    else out.set(prop, marked(comparable(settle(prop, plain)), winners.get(prop)));
  }
  return out;
}

/**
 * A Module renames every class its selectors name outside `:global(…)`. One the Module defines is
 * renamed alike wherever it's written; any other matches nothing once renamed, so the rule it's in is
 * dead, though compared unrenamed it would prove equal.
 */
function strayLocals(rules: ModuleRules, before: Set<string>): string[] {
  const found: string[] = [];
  const check = (selector: string, label: string) => {
    const bare = withoutGlobals(valuesOut(selector));
    for (const match of bare.matchAll(/\.(-?(?:[_a-zA-Z]|\\.)(?:[\w-]|\\.)*)/g)) {
      if (!rules.classes.has(match[1]!) && !before.has(match[1]!)) found.push(`${label}: .${match[1]} is local and the Module defines no .${match[1]}, so it matches nothing`);
    }
  };
  for (const [owner, entries] of rules.byClass) {
    for (const entry of entries) {
      const selector = [...entry.states, entry.subject].join("");
      check(selector, `.${owner} ${selector}`);
    }
  }
  // A nested rule that names another box is read apart from its class, and checked the same.
  for (const rule of rules.otherRules) if (!rule.unread) check(rule.selector, rule.selector);
  return found;
}

/**
 * A sheet's rule for a class as the proof matches it (RULE): in a Module (`path`), its own classes marked as that sheet's
 * (matchedIn); in a global sheet, read through `:global`. `key` writes the class out, one text per rule; `form` keeps it
 * as `&`, so what the rule asks of the element beside its own class reads apart from it.
 */
function ruleText(path: string | undefined, name: string, entry: Pick<Entry, "states" | "subject">): RuleText {
  const written = writeSelector(entry.states, entry.subject);
  const matched = (text: string) => (path ? matchedIn(path, text) : globalsUnwrapped(text));
  return { key: matched(written.replaceAll("&", `.${escapeClass(name)}`)), form: matched(written) };
}

/** A Module's `:global(.x)` is the plain `.x` the old selector named (plainClasses). */
function plainGlobals(entries: Entry[]): Entry[] {
  return entries.map((entry) => ({ ...entry, subject: plainClasses(entry.subject), states: entry.states.map(plainClasses) }));
}

const TIME = /^-?(?:\d+(?:\.\d+)?|\.\d+)m?s$/;
const EASE = /^(?:ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)$|^(?:cubic-bezier|steps|linear)\(/;

/**
 * `transition: a 1s ease 2s, b 1s ease` as the longhands it sets. Every one of them: the first time is the
 * duration, the second the delay, and what an item doesn't say is its initial value. A repeated value is
 * one value.
 */
export function expandTransition(value: string): [string, string][] {
  const properties: string[] = [];
  const durations: string[] = [];
  const delays: string[] = [];
  const eases: string[] = [];
  const behaviors: string[] = [];
  for (const item of splitTopLevel(value, ",")) {
    let property = "";
    let duration = "";
    let delay = "";
    let ease = "";
    let behavior = "";
    for (const part of splitTopLevel(item, " ")) {
      if (TIME.test(part)) {
        if (!duration) duration = part;
        else if (!delay) delay = part;
      } else if (EASE.test(part)) ease = part;
      else if (part === "allow-discrete" || part === "normal") behavior = part;
      else property = part;
    }
    properties.push(property || "all");
    durations.push(duration || "0s");
    delays.push(delay || "0s");
    eases.push(ease || "ease");
    behaviors.push(behavior || "normal");
  }
  const one = (list: string[]) => (list.every((entry) => entry === list[0]) ? list[0]! : list.join(", "));
  return [
    ["transition-property", properties.join(", ")],
    ["transition-duration", one(durations)],
    ["transition-timing-function", one(eases)],
    ["transition-delay", one(delays)],
    ["transition-behavior", one(behaviors)],
  ];
}

/** What one side's rules give a box in a condition, each value as compared. */
export type SideValues = (entries: Entry[], when: Condition, context: VerifyContext, theme: Theme) => Map<string, string>;

export function newValues(entries: Entry[], when: Condition, context: VerifyContext, theme: Theme): Map<string, string> {
  const table = context.tables[theme];
  const out = new Map<string, string>();
  const winners = cascadeWinners(entries, when, context.layers);
  // Tailwind stays loaded after: a `--tw-*` composition a kept class or a utility left as it was reads is
  // worked out as on the old side.
  const values = resolveCompositions(new Map([...winners].map(([prop, winner]) => [prop, winner.value])), context.oracle);
  for (const [prop, value] of values) {
    const winner = winners.get(prop);
    const resolved = resolveWith(value, table, undefined, context.own);
    if (prop === "transition") setTransition(out, resolved, winner);
    else out.set(prop, marked(comparable(settle(prop, resolved)), winner));
  }
  return out;
}

/** The ledger entry that allows this change, if one does. */
function ledgerFor(context: VerifyContext, prop: string, before: string, after: string, theme: Theme): string | undefined {
  for (const row of context.config.ledger ?? []) {
    if (!matchesProp(row.prop, prop)) continue;
    const to = comparable(resolveWith(row.to, context.tables[theme]));
    if (to !== after) continue;
    for (const from of row.from) {
      const was = comparable(settle(prop, resolveWith(from, context.oldTables[theme], context.oracle.theme)));
      if (was === before) return row.id;
    }
  }
  return undefined;
}

/** Tailwind's rules for some classes, in its utilities layer, where the stylesheet writes them (utilitiesOrder). */
function utilities(context: VerifyContext, tokens: string[]): Entry[] {
  const start = utilitiesOrder(context);
  return entriesFor(context.oracle, tokens).map((entry) => ({ ...entry, order: start + entry.order, layer: UTILITIES }));
}

export interface Comparison {
  differences: Difference[];
  ledger: Map<string, number>;
  /** Conditions past the tenth on one box: never combined with each other, so not proved where they meet. */
  cut: Condition[];
  /** Why some value couldn't be compared: one that resolves by the cascade's layers (`revert-layer`). */
  unproved: string[];
  /** Each condition a difference names, by its text there. */
  conditions: Map<string, Condition>;
}

/** A value that rolls back to what a lower layer gives: what that is depends on every layer below, not on its text. */
const REVERT_LAYER = /^revert-layer\b/;

/** Old classes against new rules, for one element. */
export function compare(tokens: string[], newEntries: Entry[], context: VerifyContext, where: { line: number; classes: string }): Comparison {
  return compareEntries(utilities(context, tokens), newEntries, context, where);
}

/**
 * Old rules against new rules, for one element. `newSide` reads the new side's values: newValues, or the
 * reach's own, which values a utility the conversion left as the old side does (reach.ts).
 */
export function compareEntries(
  oldEntries: Entry[],
  newEntries: Entry[],
  context: VerifyContext,
  where: { line: number; classes: string },
  newSide: SideValues = newValues,
  /** Where the project's base layer (baseline) ranks among the rules given, in their order (baselineOrder). */
  baselineAt: number = baselineOrder(context),
): Comparison {
  const dark = context.config.darkStates ?? [DEFAULT_DARK_STATE];
  const differences: Difference[] = [];
  const ledger = new Map<string, number>();
  const cut = new Map<string, Condition>();
  const unproved = new Set<string>();
  const named = new Map<string, Condition>();
  // A rule written `<ancestor> &` (in-*) styles the element itself, in a state (asElementConditions).
  const oldOnes = asElementConditions(oldEntries);
  const newOnes = asElementConditions(newEntries);
  for (const theme of ["light", "dark"] as const) {
    const before = bySubject(inTheme(plainGlobals(oldOnes), theme, dark));
    const after = bySubject(inTheme(plainGlobals(newOnes), theme, dark));
    for (const subject of new Set([...before.keys(), ...after.keys()])) {
      const a = onBaseline(subject, before.get(subject) ?? [], context.config.baseline, baselineAt);
      const b = onBaseline(subject, after.get(subject) ?? [], context.config.baseline, baselineAt);
      // What either side names, and what holds together (hover with focus-visible): a value composed
      // from two classes can differ only there, with no rule on either side naming it.
      const conditions = new Map<string, Condition>();
      for (const when of [...conditionsOf(a), ...conditionsOf(b)]) conditions.set(conditionKey(when), when);
      const together = combine([...conditions.values()]);
      for (const when of together.cut) cut.set(conditionKey(when), when);
      for (const when of together.combinations) conditions.set(conditionKey(when), when);
      for (const when of conditions.values()) {
        const x = oldValues(a, when, context, theme);
        const y = newSide(b, when, context, theme);
        // `revert-layer` is what the layers below give, on each side: it's said, never compared as text.
        for (const [prop, value] of [...x, ...y]) {
          if (REVERT_LAYER.test(value)) unproved.add(`${prop}: revert-layer on ${subject || "the element"} rolls back to what the layers below give, which isn't worked out here`);
        }
        // Per longhand: the same declaration must set each one on both sides (longhandChanges).
        for (const { prop, before, after, values } of longhandChanges(x, y, unset)) {
          const id = values ? ledgerFor(context, values.prop, values.before, values.after, theme) : undefined;
          if (id) ledger.set(id, (ledger.get(id) ?? 0) + 1);
          else {
            const condition = [...when.at, ...when.states].join(" ") || "(always)";
            named.set(condition, when);
            differences.push({
              ...where,
              theme,
              subject,
              condition,
              prop,
              before,
              after,
            });
          }
        }
      }
    }
  }
  return { differences, ledger, cut: [...cut.values()], unproved: [...unproved], conditions: named };
}

// Structure: the file with its class sites blanked must read the same.

const BLANK = "«classes»";

function isModuleImport(t: typeof ts, node: ts.Node): node is ts.ImportDeclaration {
  return t.isImportDeclaration(node) && t.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.endsWith(".module.css");
}

function moduleBindings(t: typeof ts, sourceFile: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (isModuleImport(t, statement) && statement.importClause?.name) out.add(statement.importClause.name.text);
  }
  return out;
}

/** A file as a flat list: every token of its syntax, class sites as one blank, in order. */
export function fingerprint(t: typeof ts, source: string, file: string, joiners: string[], merge: string[]): string[] {
  return readShape(t, source, file, joiners, merge).tokens;
}

/** The fingerprint, and the nodes each blank in it stands for. */
function readShape(t: typeof ts, source: string, file: string, joiners: string[], merge: string[]): { tokens: string[]; blanks: ts.Node[][] } {
  const sourceFile = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const read = readSites(t, sourceFile, { mergeFunctions: merge, joinFunctions: joiners });
  const leafAt = new Set(read.leaves.map((leaf) => leaf.start));
  const bindings = moduleBindings(t, sourceFile);
  const allJoiners = new Set([...joiners, ...merge]);
  const out: string[] = [];
  const blanks: ts.Node[][] = [];

  const isStyle = (node: ts.Node): boolean =>
    (t.isPropertyAccessExpression(node) || t.isElementAccessExpression(node)) &&
    t.isIdentifier(node.expression) &&
    bindings.has(node.expression.text);

  const isBlank = (node: ts.Node): boolean => {
    if (isStyle(node)) return true;
    if ((t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) && leafAt.has(node.getStart(sourceFile))) return true;
    if (t.isParenthesizedExpression(node)) return isBlank(node.expression);
    if (t.isTemplateExpression(node)) {
      const chunks = [node.head, ...node.templateSpans.map((span) => span.literal)];
      const anyWords = chunks.some((chunk) => chunk.text.trim() && !leafAt.has(chunk.getStart(sourceFile) + 1));
      return !anyWords && node.templateSpans.every((span) => isBlank(span.expression));
    }
    if (t.isCallExpression(node) && allJoiners.has(node.expression.getText(sourceFile))) {
      return node.arguments.every(isBlank);
    }
    return false;
  };

  const emitBlank = (node: ts.Node) => {
    if (out.at(-1) !== BLANK) {
      out.push(BLANK);
      blanks.push([node]);
    } else blanks.at(-1)!.push(node);
  };

  const walk = (node: ts.Node) => {
    if (isModuleImport(t, node)) return;
    if (t.isImportDeclaration(node)) {
      const named = node.importClause?.namedBindings;
      if (named && t.isNamedImports(named)) {
        const rest = named.elements.filter((el) => !allJoiners.has(el.name.text));
        if (rest.length === 0 && !node.importClause?.name) return;
        out.push(`import ${node.importClause?.name?.text ?? ""} {${rest.map((el) => el.getText(sourceFile)).join(",")}} from ${node.moduleSpecifier.getText(sourceFile)}`);
        return;
      }
    }
    if (t.isJsxAttribute(node)) {
      const name = node.name.getText(sourceFile);
      if (name.startsWith("data-")) return;
      out.push(`attr:${name}`);
      const init = node.initializer;
      if (init && t.isStringLiteral(init) && leafAt.has(init.getStart(sourceFile))) {
        emitBlank(init);
        return;
      }
      if (init) walk(init);
      return;
    }
    if (t.isJsxExpression(node) && node.expression && isBlank(node.expression)) {
      emitBlank(node.expression);
      return;
    }
    if (isBlank(node)) {
      emitBlank(node);
      return;
    }
    if (t.isPropertyAssignment(node) && (t.isStringLiteralLike(node.name) ? leafAt.has(node.name.getStart(sourceFile)) : t.isComputedPropertyName(node.name) && isBlank(node.name.expression))) {
      emitBlank(node.name);
      out.push(":");
      walk(node.initializer);
      return;
    }
    if (t.isCallExpression(node) && allJoiners.has(node.expression.getText(sourceFile))) {
      out.push("join(");
      for (const argument of node.arguments) walk(argument);
      out.push(")");
      return;
    }
    if (t.isTemplateExpression(node) && [node.head, ...node.templateSpans.map((s) => s.literal)].some((chunk) => leafAt.has(chunk.getStart(sourceFile) + 1) || !chunk.text.trim())) {
      // In reading order, with a class chunk and a Module read counting the same.
      out.push("template(");
      if (node.head.text.trim()) emitBlank(node.head);
      for (const span of node.templateSpans) {
        walk(span.expression);
        if (span.literal.text.trim()) emitBlank(span.literal);
      }
      out.push(")");
      return;
    }
    // Every token, punctuation and operators too: an AST's children alone would miss a `!`.
    const children = node.getChildren(sourceFile);
    if (children.length > 0) {
      for (const child of children) walk(child);
      return;
    }
    if (t.isJsxText(node) && node.containsOnlyTriviaWhiteSpaces) return;
    const text = node.getText(sourceFile);
    if (text) out.push(t.isJsxText(node) ? `text:${text.replace(/\s+/g, " ").trim()}` : text);
  };
  walk(sourceFile);
  return { tokens: out, blanks };
}

function dataAttributes(t: typeof ts, source: string, file: string): string[] {
  const sourceFile = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const out: string[] = [];
  const walk = (node: ts.Node) => {
    if (t.isJsxAttribute(node) && node.name.getText(sourceFile).startsWith("data-")) out.push(node.getText(sourceFile));
    t.forEachChild(node, walk);
  };
  walk(sourceFile);
  return out;
}

/** The `data-*` attributes the new file has that the old source didn't, each with its name and node. */
function addedAttributes(t: typeof ts, oldSource: string, newFile: ts.SourceFile): { name: string; text: string; node: ts.JsxAttribute }[] {
  const left = new Map<string, number>();
  for (const text of dataAttributes(t, oldSource, newFile.fileName)) left.set(text, (left.get(text) ?? 0) + 1);
  const out: { name: string; text: string; node: ts.JsxAttribute }[] = [];
  const walk = (node: ts.Node) => {
    if (t.isJsxAttribute(node) && node.name.getText(newFile).startsWith("data-")) {
      const text = node.getText(newFile);
      const count = left.get(text) ?? 0;
      if (count > 0) left.set(text, count - 1);
      else out.push({ name: node.name.getText(newFile), text, node });
    }
    t.forEachChild(node, walk);
  };
  walk(newFile);
  return out;
}

export function compareStructure(t: typeof ts, oldSource: string, newSource: string, file: string, config: MigrateConfig): string[] {
  const joiners = config.joinFunctions ?? ["clsx", "classnames"];
  const merge = config.mergeFunctions ?? ["cn"];
  const a = fingerprint(t, oldSource, file, joiners, merge);
  const b = fingerprint(t, newSource, file, joiners, merge);
  const problems: string[] = [];
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) {
      problems.push(`moved at token ${i}: was ${a.slice(Math.max(0, i - 1), i + 2).join(" ")} now ${b.slice(Math.max(0, i - 1), i + 2).join(" ")}`);
      break;
    }
  }
  const before = dataAttributes(t, oldSource, file);
  const after = dataAttributes(t, newSource, file);
  for (const attribute of before) {
    if (!after.includes(attribute)) problems.push(`data attribute gone: ${attribute}`);
  }
  return problems;
}

// Sheets: which Module a binding reads, and the project's stylesheet.

/** A Module a file imports: the name it binds, what it imports, and the file that names, if found. */
interface ModuleImport {
  binding: string;
  spec: string;
  path: string | undefined;
}

/** A class a site reads from a Module, through the binding that names it. */
interface ModuleClass {
  binding: string;
  name: string;
}

/** A read from a Module by a computed key (`styles[key]`): any class the Module holds; or one past a class (`styles.x.y`). */
interface KeyedRead {
  binding: string;
  text: string;
  /** Past a class: the class it reads first (`x`), where that's named. */
  first?: string;
}

/**
 * One combination of a site: its Module classes, its literal words, its Module reads by a computed key, and its reads
 * into a Module's class (`styles.x.y`, `styles.x.trim()`), which give what no sheet says.
 */
interface ModuleCombination {
  classes: ModuleClass[];
  plain: string[];
  keyed: KeyedRead[];
  nested: KeyedRead[];
}

/** A selector that names a class but can't be pinned to one element. */
interface Other {
  selector: string;
  name: string;
  /** The box it styles has the class (its last compound names it), not only a box around or beside it. */
  onIt: boolean;
  /** An at-rule the sheet reader doesn't read: what it gives the class can't be compared at all. */
  unread?: string;
}

interface Sheet {
  rules: ModuleRules;
  dir: string;
}

/** The file before the conversion, or after. */
type Side = "old" | "new";

const stylesheets = new WeakMap<MigrateConfig, ModuleRules | null>();

/**
 * What an `@apply` in the project's stylesheet writes: Tailwind's rules for the classes it names, in its
 * order. Not where one of them is unknown or refused: that `@apply` is reported, not read. Tailwind's theme
 * variables are written in, as they read on both sides; a token the tables hold, and a `--tw-*`
 * composition, are left for each side to resolve.
 */
export function applyFor(context: Pick<VerifyContext, "oracle" | "tables" | "oldTables">): Apply {
  const { oracle, tables, oldTables } = context;
  const held = (name: string) => name.startsWith("--tw-") || tables.names.has(name) || oldTables.names.has(name);
  const written = (value: string) => mapVars(value, (name) => (held(name) ? null : (oracle.theme(name) ?? null)));
  return (classes) => {
    const tokens = classes.split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || tokens.some((token) => !oracle.classCss(token) || oracle.classCss(token)!.refused)) return undefined;
    return entriesFor(oracle, tokens).map(({ order: _order, layer: _layer, ...entry }) => ({
      ...entry,
      decls: entry.decls.map((decl) => ({ ...decl, value: written(decl.value) })),
    }));
  };
}

/** The project's stylesheet, read once per config, `@apply` written out (applyFor). */
function globalSheet(context: VerifyContext): ModuleRules | undefined {
  const { config } = context;
  if (!stylesheets.has(config)) {
    const path = resolve(config.root, config.stylesheet);
    stylesheets.set(config, kindOf(path) === "file" ? readStylesheet(path, config.root, rootOptions(config), applyFor(context)) : null);
  }
  return stylesheets.get(config) ?? undefined;
}

function moduleImports(t: typeof ts, sourceFile: ts.SourceFile, config: MigrateConfig, dir: string): ModuleImport[] {
  const out: ModuleImport[] = [];
  for (const statement of sourceFile.statements) {
    if (isModuleImport(t, statement) && statement.importClause?.name) {
      const spec = (statement.moduleSpecifier as ts.StringLiteral).text;
      out.push({ binding: statement.importClause.name.text, spec, path: sheetPath(config, spec, dir) });
    }
  }
  return out;
}

/** The Modules whose texts verify is given for a file: each it imports by a relative path, and its own by any path, in import order. */
function givenModules(imports: ModuleImport[], ownPath: string): string[] {
  return imports.flatMap((row) => (row.path !== undefined && (row.spec.startsWith(".") || row.path === ownPath) ? [row.path] : []));
}

/**
 * The paths of the Modules a driver hands verify as a file's `moduleCss`, in that order: each the file imports by a
 * relative path, and its own Module (`Thing.module.css` beside `Thing.tsx`) by any path, an alias's or one from the
 * root included.
 */
export function moduleTextsFor(t: typeof ts, source: string, file: string, config: MigrateConfig): string[] {
  const at = resolve(config.root, file);
  const sourceFile = t.createSourceFile(at, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  return givenModules(moduleImports(t, sourceFile, config, dirname(at)), join(dirname(at), `${basename(at, extname(at))}.module.css`));
}

/** Layer names, each where it first appears across the lists. */
function layerOrder(lists: string[][]): string[] {
  const out: string[] = [];
  for (const list of lists) for (const name of list) if (!out.includes(name)) out.push(name);
  return out;
}

// Sites, old against new.

/** A tree's parts this file can't see, each with where it stands in its file. */
function opaqueTexts(tree: ClassTree): { text: string; at?: number }[] {
  switch (tree.kind) {
    case "opaque":
      return [tree.at === undefined ? { text: tree.text } : { text: tree.text, at: tree.at }];
    case "literal":
      return [];
    case "maybe":
      return opaqueTexts(tree.item);
    default:
      return tree.items.flatMap(opaqueTexts);
  }
}

/** What a text reads off a Module: one class by name, any class by a computed key, or past a class (`styles.x.y`). */
type ModuleRead = { kind: "class"; binding: string; name: string } | { kind: "keyed" | "nested"; binding: string; text: string; first?: string };

/** Where a name reads a Module from: the import's name it stands for, and the class it is where it's one (`card` in `const { card } = styles`). */
interface ModuleAlias {
  binding: string;
  name?: string;
}

/**
 * A file's reads off its Modules (bound: the names its imports bind): through an import's name, a const that holds it
 * (`const s = styles`), or a name destructured from it (`const { card } = styles`), through parentheses and type
 * assertions too. A name is read as what declares it where it's read, scope by scope: a parameter or a local of that
 * name hides the Module's.
 */
function moduleReader(t: typeof ts, sourceFile: ts.SourceFile, bound: Set<string>): ModuleReader {
  /** What each const that reads a Module binds, by the node that declares the name: a declaration, or a destructured element. */
  const aliases = new Map<ts.Node, ModuleAlias>();
  const destructured: ModuleReader["destructured"] = [];
  /** The node that declares a name in a binding, where it does. */
  const inBinding = (binding: ts.BindingName, name: string, holder: ts.Node): ts.Node | undefined => {
    if (t.isIdentifier(binding)) return binding.text === name ? holder : undefined;
    for (const element of binding.elements) {
      if (t.isOmittedExpression(element)) continue;
      const found = inBinding(element.name, name, element);
      if (found) return found;
    }
    return undefined;
  };
  const imports = (clause: ts.ImportClause, name: string) =>
    clause.name?.text === name ||
    (clause.namedBindings !== undefined &&
      (t.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name.text === name : clause.namedBindings.elements.some((element) => element.name.text === name)));
  /** What declares a name where it's read, from the nearest scope out: "import" for an import's binding. */
  const declaring = (name: string, from: ts.Node): ts.Node | "import" | undefined => {
    for (let scope: ts.Node | undefined = from; scope; scope = scope.parent) {
      if (t.isFunctionLike(scope)) {
        for (const parameter of scope.parameters) {
          const found = inBinding(parameter.name, name, parameter);
          if (found) return found;
        }
      }
      const lists: ts.VariableDeclarationList[] = [];
      if (t.isCatchClause(scope) && scope.variableDeclaration) {
        const found = inBinding(scope.variableDeclaration.name, name, scope.variableDeclaration);
        if (found) return found;
      }
      if ((t.isForStatement(scope) || t.isForOfStatement(scope) || t.isForInStatement(scope)) && scope.initializer && t.isVariableDeclarationList(scope.initializer)) lists.push(scope.initializer);
      const statements = t.isSourceFile(scope) || t.isBlock(scope) || t.isModuleBlock(scope) || t.isCaseClause(scope) || t.isDefaultClause(scope) ? scope.statements : [];
      for (const statement of statements) {
        if (t.isVariableStatement(statement)) lists.push(statement.declarationList);
        else if ((t.isFunctionDeclaration(statement) || t.isClassDeclaration(statement) || t.isEnumDeclaration(statement)) && statement.name?.text === name) return statement;
        else if (t.isImportDeclaration(statement) && statement.importClause && imports(statement.importClause, name)) return "import";
      }
      for (const list of lists) {
        for (const declaration of list.declarations) {
          const found = inBinding(declaration.name, name, declaration);
          if (found) return found;
        }
      }
    }
    return undefined;
  };
  /** What a name reads off a Module where it's read: from the file as a whole where that isn't known. */
  const byName = new Map<string, ModuleAlias>();
  const resolve = (name: string, from: ts.Node | undefined): ModuleAlias | undefined => {
    if (!from) return bound.has(name) ? { binding: name } : byName.get(name);
    const declared = declaring(name, from);
    if (declared === "import") return bound.has(name) ? { binding: name } : undefined;
    return declared ? aliases.get(declared) : undefined;
  };
  const declarations: ts.VariableDeclaration[] = [];
  const walk = (node: ts.Node) => {
    if (t.isVariableDeclaration(node) && node.initializer && t.isVariableDeclarationList(node.parent) && (node.parent.flags & t.NodeFlags.Const) !== 0) declarations.push(node);
    t.forEachChild(node, walk);
  };
  walk(sourceFile);
  // A const can hold one that another const holds: read until nothing new is found.
  for (let grew = true; grew; ) {
    grew = false;
    const set = (node: ts.Node, name: string, alias: ModuleAlias) => {
      if (aliases.has(node)) return;
      aliases.set(node, alias);
      if (!byName.has(name) && !bound.has(name)) byName.set(name, alias);
      grew = true;
    };
    for (const declaration of declarations) {
      const initializer = unwrap(t, declaration.initializer!);
      const from = t.isIdentifier(initializer) ? resolve(initializer.text, initializer) : undefined;
      if (!from || from.name !== undefined) continue;
      if (t.isIdentifier(declaration.name)) set(declaration, declaration.name.text, from);
      else if (t.isObjectBindingPattern(declaration.name)) {
        for (const element of declaration.name.elements) {
          if (!t.isIdentifier(element.name)) continue;
          if (element.dotDotDotToken) {
            set(element, element.name.text, from);
            continue;
          }
          const key = element.propertyName ?? element.name;
          const name = t.isIdentifier(key) || t.isStringLiteralLike(key) ? key.text : undefined;
          if (name !== undefined && !aliases.has(element)) destructured.push({ node: element, binding: from.binding, name });
          set(element, element.name.text, name === undefined ? from : { binding: from.binding, name });
        }
      }
    }
  }
  /** The deepest node of the file that holds a position. */
  const nodeAt = (position: number): ts.Node => {
    let node: ts.Node = sourceFile;
    for (let next: ts.Node | undefined = node; next; ) {
      node = next;
      next = node.getChildren(sourceFile).find((child) => child.getStart(sourceFile) <= position && position < child.end);
    }
    return node;
  };
  const readOf = (path: ReadPath | undefined, from: ts.Node | undefined, text: () => string): ModuleRead | undefined => {
    const alias = path && resolve(path.root, from);
    if (!path || !alias) return undefined;
    const steps = alias.name === undefined ? path.steps : [alias.name, ...path.steps];
    if (path.call || steps.length !== 1) return { kind: "nested", binding: alias.binding, text: text(), ...(steps[0] !== undefined ? { first: steps[0] } : {}) };
    // A computed key could read any class the Module holds.
    return steps[0] === undefined ? { kind: "keyed", binding: alias.binding, text: text() } : { kind: "class", binding: alias.binding, name: steps[0] };
  };
  return {
    text: (text, at) => readOf(readPathOf(t, text), at === undefined ? undefined : nodeAt(at), () => text),
    node: (node) => readOf(readPath(t, node), node, () => node.getText(sourceFile)),
    destructured,
  };
}

/** A file's reads off its Modules (moduleReader). */
interface ModuleReader {
  /** What an opaque part's text reads, read where it starts (`at`) where that's known. */
  text: (text: string, at?: number) => ModuleRead | undefined;
  /** What an expression of the file reads. */
  node: (node: ts.Expression) => ModuleRead | undefined;
  /** Each class a const destructures from a Module (`card` in `const { card } = styles`), where it's read. */
  destructured: { node: ts.Node; binding: string; name: string }[];
}

/**
 * Each combination of a site, walked as sites.ts walks it: its Module classes, read from the text of its
 * opaque parts (`styles.x`, or `styles["x"]` with a plain string), its literal words, its Module reads
 * by a computed key, and its reads into a Module's class.
 */
function moduleCombinations(tree: ClassTree, read: (text: string, at?: number) => ModuleRead | undefined): ModuleCombination[] {
  const none = (): ModuleCombination => ({ classes: [], plain: [], keyed: [], nested: [] });
  const go = (node: ClassTree): ModuleCombination[] => {
    switch (node.kind) {
      case "literal":
        return [{ ...none(), plain: node.leaf.tokens }];
      case "opaque": {
        const found = read(node.text, node.at);
        if (!found) return [none()];
        if (found.kind === "class") return [{ ...none(), classes: [{ binding: found.binding, name: found.name }] }];
        // Anything else read off a Module (`styles.x.y`): no class the sheet holds says what it is.
        const row: KeyedRead = { binding: found.binding, text: found.text, ...(found.first !== undefined ? { first: found.first } : {}) };
        return [found.kind === "keyed" ? { ...none(), keyed: [row] } : { ...none(), nested: [row] }];
      }
      case "maybe":
        return [none(), ...go(node.item)];
      case "either":
        return node.items.flatMap(go);
      case "all": {
        let out: ModuleCombination[] = [none()];
        for (const item of node.items) {
          const inner = go(item);
          const next: typeof out = [];
          for (const left of out) {
            for (const right of inner) {
              next.push({
                classes: [...left.classes, ...right.classes],
                plain: [...left.plain, ...right.plain],
                keyed: [...left.keyed, ...right.keyed],
                nested: [...left.nested, ...right.nested],
              });
            }
          }
          out = next;
        }
        return out;
      }
    }
  };
  return go(tree);
}

const sortedWords = (words: string[]) => [...words].sort().join(" ");

export interface VerifyInput {
  file: string;
  oldSource: string;
  newSource: string;
  /**
   * The file's Modules after the conversion: its own Module, or one text per Module it imports by a relative path,
   * and its own by any path, in import order (moduleTextsFor).
   */
  moduleCss: string[];
  /**
   * The file's own Module as it was before the conversion: "" when it had none. Given, a class the old file
   * read from its own Module is compared as this text gave it, so a site whose new declarations join a class
   * the element already had proves against what that class said before. A driver passes the draft's
   * `moduleBefore`. Absent, a converted site that reads a class from the file's own Module is unproved: the old
   * side could read that class only from the new text, where anything joined to it would prove against itself.
   */
  oldModuleCss?: string;
}

export function verify(context: VerifyContext, input: VerifyInput): VerifyReport {
  // What the file sets for itself is the element's own at run time, on either side.
  const own = new Set([...(context.own ?? []), ...ownProperties(input.oldSource), ...ownProperties(input.newSource)]);
  const { typescript: t, config, oracle } = context;
  const { file, oldSource, newSource } = input;
  const joinFunctions = config.joinFunctions ?? ["clsx", "classnames"];
  const mergeFunctions = config.mergeFunctions ?? ["cn"];
  const structure = compareStructure(t, oldSource, newSource, file, config);

  const oldFile = t.createSourceFile(file, oldSource, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const newFile = t.createSourceFile(file, newSource, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const oldRead = readSites(t, oldFile, { mergeFunctions, joinFunctions });
  const newRead = readSites(t, newFile, { mergeFunctions, joinFunctions });

  const differences: Difference[] = [];
  /** Each row, with the sheet's rule it's about where it's one rule's (RULE), so a site keeps one row per rule. */
  const unproved: (UnprovedRow & { rule?: string })[] = [];
  const ledger = new Map<string, number>();
  let proved = 0;

  // Which sheet each binding reads. The texts given are the file's Modules: one is its own Module, or
  // there is one for each Module it imports by a relative path, and its own by any path, in import order.
  const at = resolve(config.root, file);
  const dir = dirname(at);
  const ownPath = join(dir, `${basename(at, extname(at))}.module.css`);
  const newImports = moduleImports(t, newFile, config, dir);
  const oldImports = moduleImports(t, oldFile, config, dir);
  const textAt = new Map<string, string>();
  const givenPaths = givenModules(newImports, ownPath);
  if (input.moduleCss.length === 1 && (newImports.some((row) => row.path === ownPath) || givenPaths.length !== 1)) {
    textAt.set(ownPath, input.moduleCss[0]!);
  } else if (input.moduleCss.length === givenPaths.length) {
    givenPaths.forEach((path, index) => textAt.set(path, input.moduleCss[index]!));
  } else if (input.moduleCss.length > 0) {
    unproved.push({ line: 0, reason: `${input.moduleCss.length} Module texts for ${givenPaths.length} Modules imported by a relative path or its own: which is which can't be told` });
  }
  const modules: ModuleRules[] = input.moduleCss.map((text) => readModule(text));
  // A local class the own Module already named, nested or not, is the project's, not something the conversion left
  // local. One it named only inside `:global(…)` is a global class: that says nothing of a local one.
  const namedBefore = input.oldModuleCss === undefined ? new Set<string>() : localMentions(input.oldModuleCss);
  for (const rules of modules) structure.push(...strayLocals(rules, namedBefore));

  const sheets = new Map<string, Sheet | null>();
  /**
   * A Module by its path: the text given for it, else its file; the sheets it imports read with it. A plain sheet the
   * file imports (`import "./x.css"`) is read as the stylesheet is, its classes global; one that can't be read is null.
   */
  const sheetAt = (path: string): Sheet | undefined => {
    if (!sheets.has(path)) {
      if (!path.endsWith(".module.css") && !textAt.has(path)) {
        let rules: ModuleRules | undefined;
        try {
          rules = kindOf(path) === "file" ? readStylesheet(path, config.root, rootOptions(config), applyFor(context), true) : undefined;
        } catch {
          rules = undefined;
        }
        sheets.set(path, rules ? { rules, dir: dirname(path) } : null);
      } else {
        const text = textAt.get(path) ?? (kindOf(path) === "file" ? readFileSync(path, "utf8") : undefined);
        sheets.set(path, text === undefined ? null : { rules: readModule(text, moduleAt(config, path)), dir: dirname(path) });
      }
    }
    return sheets.get(path) ?? undefined;
  };
  // The own Module as it was, when given: the old side reads its classes there.
  const oldOwnSheet: Sheet | undefined = input.oldModuleCss === undefined ? undefined : { rules: readModule(input.oldModuleCss, moduleAt(config, ownPath)), dir };
  const sheetOn = (side: Side, path: string): Sheet | undefined => (side === "old" && oldOwnSheet && path === ownPath ? oldOwnSheet : sheetAt(path));

  /**
   * Where each Module sits in one side's document, after the project's stylesheet: in the order that side's
   * file imports them, a sheet another composes from just before it (CSS order follows import order, a
   * dependency first). The old side by the old file's imports, the new by the new file's, so Modules whose
   * imports moved are compared in the order each loads them. Every sheet either side reads is read here,
   * before any comparison, so its layers are known.
   */
  const stylesheetPath = resolve(config.root, config.stylesheet);
  const documentOrder = (side: Side, imports: { path: string | undefined }[]): Map<string, number> => {
    const placed = new Map<string, number>();
    const visiting = new Set<string>();
    const place = (path: string | undefined) => {
      // The project's stylesheet, imported by the file too, already stands first.
      if (!path || path === stylesheetPath || placed.has(path) || visiting.has(path)) return;
      visiting.add(path);
      const sheet = sheetOn(side, path);
      for (const list of sheet?.rules.composes.values() ?? []) {
        for (const reference of list) if (reference.from) place(sheetPath(config, reference.from, sheet!.dir));
      }
      placed.set(path, SHEET_ORDER * (placed.size + 1));
    };
    for (const row of imports) place(row.path);
    return placed;
  };
  // Every sheet each side's file brings, a Module however it's imported and a plain sheet, where its import stands.
  const sheetImports = { new: cssImports(t, newFile, config, dir), old: cssImports(t, oldFile, config, dir) };
  const offsets: Record<Side, Map<string, number>> = { new: documentOrder("new", sheetImports.new), old: documentOrder("old", sheetImports.old) };
  // A sheet the file brings that can't be read could hold rules that name no class, for any element here.
  // So could a sheet one of its sheets imports and can't read: a Module read through its default name says so at the
  // sites that read it (unreadIn); any other sheet says so here.
  // One read as text or a URL is said at its import, which `accept` may take.
  const unreadSheets = new Set<string>();
  const injectedAt = new Map<string, UnprovedRow>();
  for (const side of ["old", "new"] as const) {
    for (const { spec, path, bound, preprocessor, unresolved, injected, line } of sheetImports[side]) {
      if (path === stylesheetPath) continue;
      const sheet = path === undefined ? undefined : sheetOn(side, path);
      if (injected) {
        if (!injectedAt.has(spec)) {
          const reason = `import "${spec}" isn't read: the file reads that sheet as text or a URL, and where it puts it on the page, rules in it that name no class could style any element here`;
          injectedAt.set(spec, { line, reason, site: `import "${spec}"` });
        }
      } else if (preprocessor) unreadSheets.add(`import "${spec}" isn't read: this proof doesn't read a preprocessor's sheet, and rules in it that name no class could style any element here`);
      else if (unresolved) unreadSheets.add(`import "${spec}" isn't read: this proof can't resolve it to tell whether it brings a stylesheet, and rules in one that name no class could style any element here`);
      else if (path === undefined) unreadSheets.add(`import "${spec}" isn't read: this proof doesn't find that sheet, and rules in it that name no class could style any element here`);
      else if (!sheet) unreadSheets.add(`import "${spec}" isn't read: no file there it can read, and rules in it that name no class could style any element here`);
      else if (!bound || !path.endsWith(".module.css")) {
        for (const row of sheet.rules.unread ?? []) unreadSheets.add(`@import "${row.spec}" in ${relative(config.root, row.file).split(sep).join("/")} isn't read: ${row.reason}`);
      }
    }
  }
  for (const reason of unreadSheets) unproved.push({ line: 0, reason });
  unproved.push(...injectedAt.values());
  const global = globalSheet(context);
  // A sheet the stylesheet or the token sheets import from the root, held by neither the project's root nor
  // its public folder, is missing on both sides. Those sheets apply to the whole page: it could declare layers,
  // which rank every layered rule, style any class kept as written, or set any token, so it's said for every
  // file. (A Module, or one a Module composes from, that isn't found is said only at the sites that read it.)
  const unread = new Map<string, string>();
  for (const row of [...(global?.unread ?? []), ...(context.tables.unread ?? []), ...(context.oldTables.unread ?? [])]) {
    const sheet = relative(config.root, row.file).split(sep).join("/");
    unread.set(`${row.file}\u0000${row.spec}`, `@import "${row.spec}" in ${sheet} isn't read: ${row.reason}`);
  }
  for (const reason of unread.values()) unproved.push({ line: 0, reason });
  const layers = layerOrder([
    global?.layers ?? [],
    ...[...sheets.values()].map((sheet) => sheet?.rules.layers ?? []),
    oldOwnSheet?.rules.layers ?? [],
  ]);
  context = { ...context, own, layers };

  // Rules that name no class (`h1`, `[data-open]`, `article p`), from the stylesheet and every Module each side loads,
  // in that side's document order: each ranks on the elements it may land on (reach.ts).
  const weights = new Map<string, number>();
  const placedFrom = (rules: ModuleRules | undefined, offset: number): PlacedRule[] =>
    (rules?.elementRules ?? []).map((rule) => {
      let weight = weights.get(rule.selector);
      if (weight === undefined) weights.set(rule.selector, (weight = specificity(globalsUnwrapped(rule.selector))));
      return { ...rule, order: offset + rule.order, weight };
    });
  const elementRules: Record<Side, PlacedRule[]> = {
    old: [...placedFrom(global, GLOBAL_ORDER), ...[...offsets.old].flatMap(([path, offset]) => placedFrom(sheetOn("old", path)?.rules, offset))],
    new: [...placedFrom(global, GLOBAL_ORDER), ...[...offsets.new].flatMap(([path, offset]) => placedFrom(sheetOn("new", path)?.rules, offset))],
  };
  /** Each rule paired with its twin on the other side, once (pairRules); those with an at-rule this reader doesn't read. */
  const pairs = pairRules(elementRules.old, elementRules.new);
  /** How the comparison reads a longhand no rule sets: the project's base layer, the reset (rankOn weighs rules by it). */
  const reading = unsetReading(config);
  const unreadRules = pairs.flatMap((pair) => {
    const rule = (pair.old ?? pair.new)!;
    return rule.unread ? [rule] : [];
  });
  /** The old file's elements, each class site read on both sides (layoutOf): set once the sites are paired, before any is compared. */
  let layout: Layout | undefined;
  /** Each site's view in the layout, by the site: set with it. */
  let siteViews: Map<Site, Layout["views"][number]> | undefined;
  /** Where a site's classes land: on its element itself for a className on a tag or a passThrough, else somewhere that element renders. */
  const placeOf = (site: Site): Place | undefined => {
    if (!site.attribute || !t.isJsxAttribute(site.node)) return undefined;
    const element = layout?.at(site.node.parent.parent);
    return element && { element, exact: (site.attribute === "className" || site.attribute === "class") && element.closed };
  };
  /** Where each rule lands where a site's classes do: read once per selector, and once per side's classes for one that names a class. */
  const landerFor = (place: Place | undefined) => {
    const landings = new Map<string, RuleLanding | false>();
    return (rule: PlacedRule, classes: Classes | undefined): RuleLanding | false => {
      const selector = matchedOf(rule);
      const key = classes ? `${selector}\u0000${classes.open}\u0000${Boolean(classes.hashed)}\u0000${classes.words.join(" ")}\u0000${(classes.modules ?? []).join(" ")}` : selector;
      let found = landings.get(key);
      if (found === undefined) landings.set(key, (found = landOn(selector, place, classes, layout?.parents ?? new Map(), layout?.beside)));
      return found;
    };
  };

  /**
   * Old rules against new on one site's element, with the rules that name no class that rank there (rankOn), as the
   * cascade ranks them; one that lands only where the page around the file says, compared over them and said where it
   * changes what wins (compareRanked); one with an at-rule this reader doesn't read, said.
   */
  const compareOnElement = (
    oldEntries: Entry[],
    newEntries: Entry[],
    where: { line: number; classes: string },
    land: ReturnType<typeof landerFor>,
    classes: Record<Side, Classes>,
  ): { result: Comparison; reasons: string[] } => {
    // At each place the baseline may stand (baselinePlaces): said where they differ.
    let unplaced = false;
    const run = (oldExtra: Entry[], newExtra: Entry[]) => {
      const a = [...oldEntries, ...oldExtra];
      const b = [...newEntries, ...newExtra];
      const [first, ...rest] = baselinePlaces(context, [...a, ...b]).map((at) => compareEntries(a, b, context, where, newValues, at));
      if (rest.some((other) => sameRows(other) !== sameRows(first!))) unplaced = true;
      return first!;
    };
    const reasons: string[] = [];
    for (const rule of unreadRules) if (land(rule, undefined) !== false) reasons.push(unreadReason(rule));
    // What the site's rules give each box, as the comparison reads them: what each rule is weighed against.
    const boxes = { old: bySubject(asElementConditions(oldEntries)), new: bySubject(asElementConditions(newEntries)) };
    const landed = rankOn(
      pairs,
      (side, rule, pair) => land(rule, pair.byClass ? classes[side] : undefined),
      (rule, at) => ({ at: rule.at, states: at.states, subject: at.pseudo, decls: rule.decls, order: rule.order, specificity: rule.weight, ...(rule.layer ? { layer: rule.layer } : {}) }),
      (side, box) => boxes[side].get(box) ?? [],
      context.layers,
      reading,
    );
    const { result, uncertain } = compareRanked(run, landed);
    for (const row of uncertain) reasons.push(uncertainReason(row));
    if (unplaced) reasons.push(BASELINE_UNPLACED);
    return { result, reasons };
  };

  // Where a node of the new file stands in the old: its element's line there, and that element's class site. The
  // files' shapes are alike, element for element, so the nth element after is the nth before. One that can't be
  // placed keeps its line in the new file and names no site, so `accept` is never asked about it.
  const elementsOf = (sourceFile: ts.SourceFile) => {
    const out: ts.Node[] = [];
    const walk = (node: ts.Node) => {
      if (t.isJsxOpeningElement(node) || t.isJsxSelfClosingElement(node)) out.push(node);
      t.forEachChild(node, walk);
    };
    walk(sourceFile);
    return out;
  };
  const oldElements = elementsOf(oldFile);
  const newElements = elementsOf(newFile);
  const inOld = (node: ts.Node): { line: number; site?: string } => {
    let element: ts.Node | undefined = node;
    while (element && !t.isJsxOpeningElement(element) && !t.isJsxSelfClosingElement(element)) element = element.parent;
    const index = element && oldElements.length === newElements.length ? newElements.indexOf(element) : -1;
    const old = index >= 0 ? oldElements[index]! : undefined;
    if (!old) return { line: newFile.getLineAndCharacterOfPosition(node.getStart(newFile)).line + 1 };
    const site = oldRead.sites.find((each) => t.isJsxAttribute(each.node) && each.node.parent.parent === old && (each.attribute === "className" || each.attribute === "class"));
    return { line: oldFile.getLineAndCharacterOfPosition(old.getStart(oldFile)).line + 1, ...(site ? { site: siteKey(site.node, oldFile, t) } : {}) };
  };

  // An attribute the conversion adds is on the element after and not before. Rules keyed by it aren't compared,
  // here or in CSS this proof doesn't read (another file's `data-*` variants, a vendor sheet).
  const readSheets = [global, ...[...sheets.values()].map((sheet) => sheet?.rules), oldOwnSheet?.rules];
  for (const { name, text, node } of addedAttributes(t, oldSource, newFile)) {
    const selecting = [...new Set(readSheets.flatMap((rules) => rules?.attributes?.get(name) ?? []))];
    const where = selecting.length > 0 ? `${selecting.join(", ")} selects on it` : "no sheet this proof reads selects on it, and one it doesn't read could";
    unproved.push({ ...inOld(node), reason: `${text} is added: ${where}, and a rule keyed by an attribute isn't compared` });
  }

  const pathOf = (imports: ModuleImport[], binding: string) => imports.find((row) => row.binding === binding)?.path;
  const keyOf = (path: string | undefined, binding: string, name: string) => `${path ?? binding}#${name}`;
  /** A read by a computed key, keyed by what it's written as. */
  const keyedKeyOf = (path: string | undefined, binding: string, text: string) => `${path ?? binding}?${text}`;
  const sheetTexts = new Map<string, string>();
  /**
   * What reads by a computed key can give on one side: every class their sheets hold, with each sheet's
   * place in that side's document. Equal on both sides, such reads give what they gave.
   */
  const keyedOn = (side: Side, imports: ModuleImport[], reads: KeyedRead[]): string =>
    reads
      .map(({ binding, text }) => {
        const path = pathOf(imports, binding);
        const sheet = path === undefined ? undefined : sheetOn(side, path);
        const cacheKey = `${side}\u0000${path}`;
        if (sheet && !sheetTexts.has(cacheKey)) {
          sheetTexts.set(cacheKey, JSON.stringify([offsets[side].get(path!), [...sheet.rules.byClass], [...sheet.rules.composes], sheet.rules.otherRules]));
        }
        return JSON.stringify([text, path ?? binding, sheet ? sheetTexts.get(cacheKey) : null]);
      })
      .sort()
      .join("\n");
  /** Selectors that name a class but can't be pinned to one element; `onIt` when the box they style has it. */
  const othersNaming = (rules: ModuleRules, name: string): Other[] =>
    rules.otherRules
      .filter((rule) => rule.classes.includes(name))
      .map((rule) => ({ selector: rule.selector, name, onIt: rule.subjectClasses.includes(name), ...(rule.unread ? { unread: rule.unread } : {}) }));

  /** Why each sheet a Module imports that wasn't read leaves its rules unknown. */
  const unreadIn = (sheet: Sheet): string[] =>
    (sheet.rules.unread ?? []).map((row) => `@import "${row.spec}" in ${relative(config.root, row.file).split(sep).join("/")} isn't read: ${row.reason}`);

  /**
   * A class's rules in the sheet its binding reads, on one side, with what it composes: from another sheet,
   * below its own, as that sheet loads first; from its own sheet, where the class stands in it. Selectors that
   * name it but can't be pinned to one element come back as `others`, and each sheet those Modules import that
   * wasn't read, whose rules could reach it, as `unread`.
   */
  const rulesOf = (side: Side, { binding, name }: ModuleClass): { entries: Entry[]; others: Other[]; unread: string[] } | undefined => {
    const path = pathOf(side === "old" ? oldImports : newImports, binding);
    const sheet = path === undefined ? undefined : sheetOn(side, path);
    if (!path || !sheet || (!sheet.rules.byClass.has(name) && !sheet.rules.composes.has(name))) return undefined;
    // Every path a side imports has its place in that side's document.
    const offset = offsets[side].get(path)!;
    const others = othersNaming(sheet.rules, name);
    const unread = unreadIn(sheet);
    const composed: Ruled[] = [];
    let lowest = COMPOSED_ORDER;
    for (const reference of sheet.rules.composes.get(name) ?? []) {
      const from = reference.from ? sheetPath(config, reference.from, sheet.dir) : undefined;
      const source: Sheet | undefined = !reference.from ? sheet : from === undefined ? undefined : sheetOn(side, from);
      const found = source?.rules.byClass.get(reference.name);
      if (!source || !found) return undefined;
      others.push(...othersNaming(source.rules, reference.name));
      if (reference.from) unread.push(...unreadIn(source));
      // Composing a class only adds its name to the element: its rules keep their place in their own sheet, which loads
      // first where it's another (documentOrder), so the rules that name no class around them there rank as on the page.
      const at = from === undefined ? offset : offsets[side].get(from);
      for (const entry of found) composed.push({ ...entry, order: at === undefined ? offset + lowest++ : at + entry.order, [RULE]: ruleText(from ?? path, reference.name, entry) });
    }
    const ownEntries = (sheet.rules.byClass.get(name) ?? []).map((entry): Ruled => ({ ...entry, order: offset + entry.order, [RULE]: ruleText(path, name, entry) }));
    return { entries: [...composed, ...ownEntries], others, unread };
  };

  /**
   * The Module classes a combination's reads put on the element, each marked as its sheet's (moduleClass): what each
   * composes too, from its own sheet or another; where it reads a sheet by a key, or into a class, any of that sheet's.
   */
  const moduleClassesOf = (side: Side, reads: { classes: ModuleClass[]; keyed: { binding: string }[]; nested: { binding: string }[] }): string[] => {
    const imports = side === "old" ? oldImports : newImports;
    const out = new Set<string>();
    const add = (path: string | undefined, name: string) => {
      if (path === undefined || out.has(moduleClass(path, name))) return;
      out.add(moduleClass(path, name));
      const sheet = sheetOn(side, path);
      for (const reference of sheet?.rules.composes.get(name) ?? []) add(reference.from ? sheetPath(config, reference.from, sheet!.dir) : path, reference.name);
    };
    for (const { binding, name } of reads.classes) add(pathOf(imports, binding), name);
    for (const { binding } of [...reads.keyed, ...reads.nested]) {
      const path = pathOf(imports, binding);
      if (path !== undefined) out.add(moduleClass(path, "*"));
    }
    return [...out];
  };

  const project = projectClasses(config);
  /** Each plain sheet a side's file imports (`import "./card.css"`), and where its import stands. */
  const plainSheets = (side: Side): { rules: ModuleRules; offset: number }[] =>
    [...offsets[side]].flatMap(([path, offset]) => {
      const sheet = path.endsWith(".module.css") ? undefined : sheetOn(side, path);
      return sheet ? [{ rules: sheet.rules, offset }] : [];
    });
  /**
   * What the project gives a word on an element on one side (classKind): a class its stylesheet names, its rules, and,
   * for the file, a class a plain sheet that side imports names, its rules ranked where the import stands, beside
   * Tailwind's utility where Tailwind knows the name too; a word none defines, why it can't be compared.
   */
  const projectRules =(word: string, side: Side = "new"): { entries: Entry[]; others: Other[]; unknown?: string } => {
    const plain = plainSheets(side).filter(({ rules }) => rules.classes.has(word) || rules.byClass.has(word) || rules.mentioned?.has(word) === true || rules.mentioned?.has(escapeClass(word)) === true);
    const fromPlain = plain.flatMap(({ rules, offset }) => (rules.byClass.get(word) ?? []).map((entry): Ruled => ({ ...entry, order: offset + entry.order, [RULE]: ruleText(undefined, word, entry) })));
    const othersPlain = plain.flatMap(({ rules }) => othersNaming(rules, word));
    const kind = classKind(word, project, (each) => Boolean(oracle.classCss(each)), config.markers);
    if (kind === "unknown" && plain.length === 0) {
      return { entries: [], others: [], unknown: `.${word} is kept, and neither the stylesheet nor Tailwind defines it: what it gives the element can't be compared` };
    }
    const fromGlobal = kind === "project" ? (global?.byClass.get(word) ?? []).map((entry): Ruled => ({ ...entry, order: GLOBAL_ORDER + entry.order, [RULE]: ruleText(undefined, word, entry) })) : [];
    const othersGlobal = kind === "project" && global ? othersNaming(global, word) : [];
    return { entries: [...fromGlobal, ...fromPlain], others: [...othersGlobal, ...othersPlain] };
  };

  const oldBound = new Set(oldImports.map((row) => row.binding));
  const newBound = new Set(newImports.map((row) => row.binding));
  /** What a text reads off each side's Modules, through a const that holds one or a name destructured from it too. */
  const readers = { old: moduleReader(t, oldFile, oldBound), new: moduleReader(t, newFile, newBound) };
  /** Whether a part of one side's tree reads a Module, as the names where it stands are bound. */
  const isStyleRead = (text: string, side: Side, at?: number) => readers[side].text(text, at) !== undefined;
  /** Module classes some compared site reads after the conversion. */
  const reached = new Set<string>();
  /** The sites counted proved, by id: one a finding about the elements its rules reach names after is taken back. */
  const provedSites = new Set<number>();

  const compareSite = (oldSite: Site, newTree: ClassTree, newMerged: boolean) => {
    const line = oldSite.line;
    const site = siteKey(oldSite.node, oldFile, t);
    const place = placeOf(oldSite);
    const land = landerFor(place);
    const view = siteViews?.get(oldSite);
    const oldCombos = combinations(oldSite.tree);
    const newCombos = moduleCombinations(newTree, readers.new.text);
    const reach = () => {
      for (const combo of newCombos) {
        for (const { binding, name } of combo.classes) reached.add(keyOf(pathOf(newImports, binding), binding, name));
        for (const { binding, text } of combo.keyed) reached.add(keyedKeyOf(pathOf(newImports, binding), binding, text));
        // A read into a class reads the class first: `styles.x` in `styles.x.y`, said at this site.
        for (const { binding, first } of combo.nested) if (first !== undefined) reached.add(keyOf(pathOf(newImports, binding), binding, first));
      }
    };
    if (!oldCombos) {
      reach();
      unproved.push({ line, reason: "too many combinations to compare", site });
      return;
    }
    // What the old file already read from a Module is on the element on both sides: it's compared too, at
    // every site, whatever Tailwind text the site has. Declarations joined to a class reach each element that
    // carries it.
    const oldModules = moduleCombinations(oldSite.tree, readers.old.text);
    const hasText = oldCombos.some((combo) => combo.some((leaf) => leaf.text.trim()));
    const classed =
      hasText ||
      oldModules.some((combo) => combo.classes.length > 0 || combo.keyed.length > 0 || combo.nested.length > 0) ||
      newCombos.some((combo) => combo.classes.length > 0 || combo.plain.length > 0 || combo.keyed.length > 0 || combo.nested.length > 0);
    // No class on the element on either side: nothing to compare.
    if (!classed) return;
    reach();
    if (oldCombos.length !== newCombos.length) {
      unproved.push({ line, reason: `${oldCombos.length} combinations before, ${newCombos.length} after`, kind: "change", site });
      return;
    }
    const oldPassed = opaqueTexts(oldSite.tree);
    const newPassed = opaqueTexts(newTree);
    const passedBefore = oldPassed.filter((part) => !isStyleRead(part.text, "old", part.at)).map((part) => part.text).sort();
    const passedAfter = newPassed.filter((part) => !isStyleRead(part.text, "new", part.at)).map((part) => part.text).sort();
    if (passedBefore.join("\n") !== passedAfter.join("\n")) {
      unproved.push({ line, reason: `what's passed through changed: ${passedBefore.join(", ")} / ${passedAfter.join(", ")}`, kind: "change", site });
      return;
    }
    const reasons = new Set<string>();
    /** The reasons that state a change rather than something not compared. */
    const changes = new Set<string>();
    /** The rules of the site's own said here, each once (as the proof matches it), and the sheet's rule each reason is about. */
    const saidRules = new Set<string>();
    const ruleOfReason = new Map<string, string>();
    let ok = true;
    // Whether any combination's rules were compared: a site with no Tailwind text counts as proved only then.
    let compared = false;
    oldCombos.forEach((combo, index) => {
      const text = combo.map((leaf) => leaf.text).join(" ");
      const before = oldModules[index]!;
      const after = newCombos[index]!;
      const oldKeys = before.classes.map(({ binding, name }) => keyOf(pathOf(oldImports, binding), binding, name));
      const newKeys = after.classes.map(({ binding, name }) => keyOf(pathOf(newImports, binding), binding, name));
      const sameModules = sortedWords(oldKeys) === sortedWords(newKeys);
      const words = (oldSite.merged ? oracle.merge(text) : text).split(/\s+/).filter(Boolean);
      const tokens = words.filter((word) => oracle.classCss(word));
      const kept = words.filter((word) => !oracle.classCss(word));
      const stillTailwind = after.plain.filter((word) => oracle.classCss(word));
      const plainAfter = after.plain.filter((word) => !oracle.classCss(word));
      if (sortedWords(kept) !== sortedWords(plainAfter)) {
        reasons.add(`plain classes changed: ${sortedWords(kept)} / ${sortedWords(plainAfter)}`);
        changes.add(`plain classes changed: ${sortedWords(kept)} / ${sortedWords(plainAfter)}`);
        ok = false;
        return;
      }
      const stayed = newMerged && stillTailwind.length > 0 ? oracle.merge(stillTailwind.join(" ")).split(/\s+/).filter(Boolean) : stillTailwind;
      const lookUp = (side: "old" | "new", classes: ModuleClass[]) => classes.map((piece) => ({ piece, found: rulesOf(side, piece) }));
      const oldRules = lookUp("old", before.classes);
      const newRules = lookUp("new", after.classes);
      const entriesOf = (rows: typeof oldRules) => JSON.stringify(rows.map((row) => row.found?.entries ?? null));
      // A site that stayed as it was, its Module classes saying what they said, has nothing to prove. A read by a
      // computed key, or into a class, says what it said where its sheet does, every class of it.
      const sameKeyed = keyedOn("old", oldImports, [...before.keyed, ...before.nested]) === keyedOn("new", newImports, [...after.keyed, ...after.nested]);
      if (sameModules && sameKeyed && sortedWords(stayed) === sortedWords(tokens) && entriesOf(oldRules) === entriesOf(newRules)) return;
      for (const { text } of [...before.keyed, ...after.keyed]) {
        reasons.add(`${text} reads a class by a key that can't be read here, so what it gives can't be compared`);
      }
      for (const { text } of [...before.nested, ...after.nested]) {
        reasons.add(`${text} reads into a Module's class, which can't be read here, so what it gives can't be compared`);
      }
      // Without the own Module as it was, its classes are read from the new text on both sides: whatever the
      // conversion added to one (a string joined to the class the element already had) would prove against itself.
      if (input.oldModuleCss === undefined) {
        for (const { binding, name } of before.classes) {
          if (pathOf(oldImports, binding) === ownPath) {
            reasons.add(`.${name} is read from the file's own Module, given only as it is now: what the conversion added to it can't be told from what it said (pass oldModuleCss)`);
          }
        }
      }
      const sides: Entry[][] = [utilities(context, tokens), utilities(context, stayed)];
      const naming: Other[] = [];
      // Each word's rules from the project's stylesheet, on the side it's on (projectRules). The pieces of a name
      // built at run time are no class of their own: that name is said as what it is.
      const { whole, built } = splitBuilt(combo);
      const pieces = new Set(combo.flatMap((leaf) => leaf.tokens).filter((token) => !whole.includes(token)));
      for (const [list, into, side] of [[words, sides[0]!, "old"], [[...stayed, ...plainAfter], sides[1]!, "new"]] as const) {
        for (const word of list) {
          if (pieces.has(word)) continue;
          const { entries, others, unknown } = projectRules(word, side);
          naming.push(...others);
          into.push(...entries);
          if (unknown) reasons.add(unknown);
        }
      }
      for (const name of built) reasons.add(`${name.text} is a class built at run time: what it gives the element can't be compared`);
      for (const [rows, into] of [[oldRules, sides[0]!], [newRules, sides[1]!]] as const) {
        for (const { piece, found } of rows) {
          if (!found) {
            reasons.add(`no rule for .${piece.name}`);
            changes.add(`no rule for .${piece.name}`);
            ok = false;
            continue;
          }
          naming.push(...found.others);
          into.push(...found.entries);
          for (const reason of found.unread) reasons.add(reason);
        }
      }
      // A selector styling this element can't be compared. One that names it only as another box's
      // ancestor or sibling styles that other box: it matters here only where this site's rules reach one.
      const reachesOthers = sides.some((side) => side.some((entry) => entry.subject !== "" && !entry.subject.startsWith("::")));
      for (const { selector, name, onIt, unread } of naming) {
        if (unread) reasons.add(`${selector}: ${unread.split(" ")[0]} isn't read here, so what it gives .${name} can't be compared`);
        else if (onIt) reasons.add(`${selector} styles the element with .${name}, and can't be pinned to one element to compare`);
        else if (reachesOthers) reasons.add(`${selector} names .${name} on a box beside or around the one it styles, and this site's rules reach other boxes too`);
      }
      // The site's rules as the comparison reads them: one written `<ancestor> &` (`.x &[class~="w"]`) is the element's own,
      // in a state (asElementConditions), and is checked as its own; said as written, a sheet's rule as the proof matches
      // it too (ruleOf: its Module's own classes marked), one reason per rule at the site, whatever it's said for.
      const written = [...sides[0]!, ...sides[1]!];
      const asOwn = asElementConditions(written).map((entry, index) => {
        const selector = selectorOf(written[index]!);
        const rule = ruleOf(written[index]!);
        // One written `<ancestor> &` is the element in a state, the ancestor's last (onTheElement).
        const moved = entry !== written[index];
        return { entry, selector, moved, rule: rule?.key, matched: rule?.key ?? globalsUnwrapped(selector), form: rule?.form ?? globalsUnwrapped(selector) };
      });
      const onElement = asOwn.filter(({ entry }) => entry.subject === "" || entry.subject.startsWith("::"));
      const say = (row: (typeof asOwn)[number], reason: string) => {
        if (saidRules.has(row.matched)) return;
        saidRules.add(row.matched);
        reasons.add(reason);
        if (row.rule !== undefined) ruleOfReason.set(reason, row.rule);
      };
      // A rule of the site's own that tests the class attribute (`[&[class*=x]]:p-2`), which the conversion rewrites, isn't
      // compared (testsClassAttribute): said. One that reaches another element is said by reach.ts.
      for (const row of onElement) if (testsClassAttribute(row.entry.states.join(" "))) say(row, classAttributeReason(row.selector));
      compared = true;
      // The classes on each side, for a rule that names no class but names one of them as an alternative (`a:not(.btn)`):
      // more join them where what's passed in, built at run time, or a spread may pass does, and a Module's name where it
      // reads one. A Module's own class, as a rule that names no class marks it, is the sheet's it's read from.
      const spread = place?.element.spread === true;
      const classes: Record<Side, Classes> = {
        old: {
          words,
          open: passedBefore.length + built.length > 0 || spread,
          hashed: before.classes.length + before.keyed.length + before.nested.length > 0,
          modules: moduleClassesOf("old", before),
        },
        new: {
          words: [...stayed, ...plainAfter],
          open: passedAfter.length + built.length > 0 || spread,
          hashed: after.classes.length + after.keyed.length + after.nested.length > 0,
          modules: moduleClassesOf("new", after),
        },
      };
      // A `[class~="w"]` of the site's own that is one of its element's states (an attribute selector of its own, under an
      // ancestor too: `.x &[class~="w"]`) is the class `.w`: compared where it holds alike on both sides, and said where
      // the conversion changes `w` here, what either side passes in is open, or the element is a component's, whose root
      // may merge its own classes in. One inside another state (`:has(> [class~="w"])`, `:not([class~="w"])`) is said.
      // One on the ancestor a rule is written under (`[class~="w"] &`) tests another element, as `:global(.w) &` does: a
      // sheet's rule is said where the conversion changes `w` there (reach.ts, aroundWords), and so is the rule the
      // conversion writes for a Tailwind variant of that form.
      const component = place?.element.intrinsic !== true;
      const differs = (word: string) => component || classes.old.open || classes.new.open || classes.old.words.includes(word) !== classes.new.words.includes(word);
      for (const row of onElement) {
        const tested = (row.moved ? row.entry.states.slice(0, -1) : row.entry.states).some((state) => {
          const words = classAttributeWords(state);
          return words.length > 0 && (!state.trimStart().startsWith("[") || words.some(differs));
        });
        if (tested) say(row, classAttributeReason(row.selector));
      }
      // A class of the element's own that a rule's state tests (ownClasses: `.card:global(.flex)`, Tailwind's
      // `[&.hidden]:block`; never its Module's own, which no conversion adds or drops) is one state both sides read alike.
      // Said where the element has it on one side alone: the sides' words differ there; a merge the site runs keeps or
      // drops one that's passed in (what's passed is open) by the words beside it; or the element is a component's, whose
      // root merges one in (rootFlips). A marker, or a word the site keeps, holds alike and is compared.
      const merges = (oldSite.merged || newMerged) && (classes.old.open || classes.new.open);
      const sideWords = [{ old: { words: classes.old.words, modules: [] }, new: { words: classes.new.words, modules: [] } }];
      // What's passed in is merged where it stands in the call (passedFlips), as the site's view reads it.
      const merging = view?.attribute?.[index] ?? sideWords[0]!;
      const byClassName = oldSite.attribute === "className" || oldSite.attribute === "class";
      const changesClass = (word: string) =>
        classes.old.words.includes(word) !== classes.new.words.includes(word) ||
        (merges && passedFlips(oracle, word, merging, spread)) ||
        (component && rootFlips(reachInput, place?.element, byClassName, word, sideWords));
      for (const row of onElement) {
        const changing = ownClasses(row.form).filter(changesClass);
        if (changing.length > 0) say(row, classStateReason(row.selector, changing));
      }
      const { result, reasons: unranked } = compareOnElement(sides[0]!, sides[1]!, { line, classes: text }, land, classes);
      for (const reason of unranked) reasons.add(reason);
      // A sheet a Module imports is the Module's where a bundler inlines it; where one scopes it on its own, the Module's
      // classes get none of its rules. Both readings are compared: what differs only under the second is said.
      if ([...sides[0]!, ...sides[1]!].some(isImported)) {
        const inlined = new Set(result.differences.map((row) => JSON.stringify([row.theme, row.condition, row.subject, row.prop, row.before, row.after])));
        const own = (entries: Entry[]) => entries.filter((entry) => !isImported(entry));
        const apart = compareOnElement(own(sides[0]!), own(sides[1]!), { line, classes: text }, land, classes).result;
        const props = [...new Set(apart.differences.filter((row) => !inlined.has(JSON.stringify([row.theme, row.condition, row.subject, row.prop, row.before, row.after]))).map((row) => row.prop))];
        if (props.length > 0) {
          reasons.add(`where a bundler scopes a sheet a Module imports on its own, the Module's classes get none of that sheet's rules, and then this differs (${props.join(", ")})`);
        }
      }
      differences.push(...result.differences);
      if (result.differences.length > 0) ok = false;
      for (const reason of result.unproved) reasons.add(reason);
      if (result.cut.length > 0) {
        const named = result.cut.map((when) => [...when.at, ...when.states].join(" ")).join("; ");
        reasons.add(`more than ${COMBINED_CONDITIONS} conditions on one box: where these meet another, nothing was worked out: ${named}`);
      }
      for (const [id, count] of result.ledger) ledger.set(id, (ledger.get(id) ?? 0) + count);
    });
    for (const reason of reasons) {
      const rule = ruleOfReason.get(reason);
      unproved.push({ line, reason, site, ...(changes.has(reason) ? { kind: "change" as const } : {}), ...(rule !== undefined ? { rule } : {}) });
    }
    if (ok && reasons.size === 0 && (hasText || compared)) {
      proved++;
      provedSites.add(oldSite.id);
    }
  };

  // A joining call with one string, outside any attribute, can vanish: `const x = cn("a")` reads
  // `const x = styles.a`. It pairs with what stands in its place, the files' shapes being the same.
  const isLoneCall = (site: Site) => !site.attribute && t.isCallExpression(site.node) && site.node.arguments.length === 1;
  const lone = oldRead.sites.filter(isLoneCall);
  const replacing = new Set<ts.Node>();
  const lonePairs: { site: Site; tree?: ClassTree; merged?: boolean }[] = [];
  if (lone.length > 0) {
    const a = readShape(t, oldSource, file, joinFunctions, mergeFunctions);
    const b = readShape(t, newSource, file, joinFunctions, mergeFunctions);
    const same = a.tokens.length === b.tokens.length && a.tokens.every((token, index) => token === b.tokens[index]);
    // The shapes are read from their own parse of each file: nodes are matched by where they are.
    const sameNode = (x: ts.Node, y: ts.Node) => x.pos === y.pos && x.end === y.end && x.kind === y.kind;
    for (const site of lone) {
      const index = a.blanks.findIndex((nodes) => nodes.some((node) => sameNode(node, site.node)));
      const there = same && index >= 0 && a.blanks[index]!.length === 1 && b.blanks[index]!.length === 1 ? b.blanks[index]![0]! : undefined;
      const newSite = there && newRead.sites.find((candidate) => sameNode(candidate.node, there));
      if (newSite) {
        replacing.add(newSite.node);
        lonePairs.push({ site, tree: newSite.tree, merged: newSite.merged });
      } else if (there && t.isExpression(there) && readers.new.node(there) !== undefined) {
        lonePairs.push({ site, tree: { kind: "opaque", text: there.getText(newFile), at: there.getStart(newFile) }, merged: false });
      } else lonePairs.push({ site });
    }
  }

  const oldSites = oldRead.sites.filter((site) => !isLoneCall(site));
  const newSites = newRead.sites.filter((site) => !isLoneCall(site) && !replacing.has(site.node));
  if (oldSites.length !== newSites.length) {
    unproved.push({ line: 0, reason: `${oldSites.length} class sites before, ${newSites.length} after`, kind: "change" });
  }
  // The rules that name a class and test the class attribute, or test a class on an element other than the one they style
  // (aroundWords: `[class~="flex"] .title`, `.card:has(> :global(.rounded-lg))`), whose match the conversion changes where
  // it changes that class, in every sheet either side loads, each by how the proof matches it (a class's rule as ruleText
  // has it, its Module's own classes marked; a selector a class's rules can't be pinned to, as written and `loose` in a
  // Module): reach.ts says them.
  const classAttributeRules = new Map<string, { selector: string; words?: string[]; loose?: boolean }>();
  const testedIn = (rules: ModuleRules | undefined, path?: string) => {
    if (!rules) return;
    const around = (selector: string, matched: string) => {
      if (classAttributeRules.has(matched)) return;
      const words = aroundWords(matched);
      if (words.length > 0) classAttributeRules.set(matched, { selector, words });
    };
    for (const [name, entries] of rules.byClass) {
      for (const entry of entries) {
        const matched = ruleText(path, name, entry).key;
        const selector = writeSelector(entry.states, entry.subject).replaceAll("&", `.${escapeClass(name)}`);
        if (!testsClassAttribute(matched)) around(selector, matched);
        else if (!classAttributeRules.has(matched)) classAttributeRules.set(matched, { selector });
      }
    }
    for (const rule of rules.otherRules) {
      if (testsClassAttribute(rule.selector)) {
        if (!classAttributeRules.has(rule.selector)) classAttributeRules.set(rule.selector, { selector: rule.selector, ...(path ? { loose: true } : {}) });
      } else if (!rule.unread) around(rule.selector, path ? matchedIn(path, rule.selector) : globalsUnwrapped(rule.selector));
    }
  };
  testedIn(global);
  for (const side of ["old", "new"] as const) {
    for (const path of offsets[side].keys()) testedIn(sheetOn(side, path)?.rules, path.endsWith(".module.css") ? path : undefined);
  }
  // What reach.ts reads, and the file's elements with each site read on both sides (layoutOf), before any is compared.
  const reachInput: ReachInput = {
    typescript: t,
    context,
    oldFile,
    pairs: [
      ...(oldSites.length === newSites.length ? oldSites.map((site, index) => ({ site, tree: newSites[index]!.tree, merged: newSites[index]!.merged })) : []),
      ...lonePairs.flatMap(({ site, tree, merged }) => (tree ? [{ site, tree, merged: merged ?? false }] : [])),
    ],
    readModules: (tree, side) => moduleCombinations(tree, readers[side].text),
    rulesOf,
    projectRules,
    projectReaches: (start) =>
      [...(global ? [global] : []), ...plainSheets("old").map((row) => row.rules), ...plainSheets("new").map((row) => row.rules)].some(
        (rules) =>
          rules.otherRules.some((rule) => rule.classes.some((name) => name.startsWith(start) && !rule.subjectClasses.includes(name))) ||
          [...rules.byClass].some(([name, entries]) => name.startsWith(start) && entries.some((entry) => entry.subject !== "" && !entry.subject.startsWith("::"))),
      ),
    isStyleRead,
    moduleClasses: moduleClassesOf,
    elementRules: { pairs, unread: unreadRules },
    classAttributeRules: [...classAttributeRules].map(([matched, rule]) => ({ ...rule, matched })),
  };
  const placed = layoutOf(reachInput);
  layout = placed;
  siteViews = new Map(placed.views.map((each) => [each.site, each]));
  oldSites.forEach((oldSite, siteIndex) => {
    const newSite = newSites[siteIndex];
    if (newSite) compareSite(oldSite, newSite.tree, newSite.merged);
  });
  for (const { site, tree, merged } of lonePairs) {
    if (tree) {
      compareSite(site, tree, merged ?? false);
      continue;
    }
    const combos = combinations(site.tree);
    if (!combos || combos.some((combo) => combo.some((leaf) => leaf.text.trim()))) {
      unproved.push({ line: site.line, reason: "a joining call standing alone: what took its place can't be found to compare", site: siteKey(site.node, oldFile, t) });
    }
  }

  // Coverage: every class the conversion reads anew, by name or by a computed key, through a const that holds the
  // Module or a name destructured from it too, is compared at some site.
  const readsIn = (sourceFile: ts.SourceFile, imports: ModuleImport[], reader: ModuleReader): Map<string, { node: ts.Node; what: string }> => {
    const out = new Map<string, { node: ts.Node; what: string }>();
    const note = (key: string, node: ts.Node, what: string) => {
      if (!out.has(key)) out.set(key, { node, what });
    };
    for (const { node, binding, name } of reader.destructured) note(keyOf(pathOf(imports, binding), binding, name), node, `.${name}`);
    const walk = (node: ts.Node) => {
      const read = (t.isPropertyAccessExpression(node) || t.isElementAccessExpression(node)) && reader.node(node);
      if (read && read.kind === "class") note(keyOf(pathOf(imports, read.binding), read.binding, read.name), node, `.${read.name}`);
      else if (read && read.kind === "keyed") note(keyedKeyOf(pathOf(imports, read.binding), read.binding, read.text), node, read.text);
      t.forEachChild(node, walk);
    };
    walk(sourceFile);
    return out;
  };
  const readBefore = readsIn(oldFile, oldImports, readers.old);
  // Placed on the file as it was, where its element is (inOld); about no class site, as nothing compared reached it.
  for (const [key, { node, what }] of readsIn(newFile, newImports, readers.new)) {
    if (!readBefore.has(key) && !reached.has(key)) unproved.push({ line: inOld(node).line, reason: `${what} is read here, and no compared site reaches it` });
  }

  // Rules that style another element (space-y-*, divide-*, *:, [&_svg]:), compared there with its own: reach.ts.
  const reach = checkReach(reachInput, placed);
  differences.push(...reach.differences);
  // One row per rule at a site: what reach.ts says of a rule the site's own comparison said there is that row already.
  const ruleAt = (row: { line: number; site?: string; rule?: string }) => JSON.stringify([row.line, row.site ?? null, row.rule]);
  const ruled = new Set(unproved.flatMap((row) => (row.rule !== undefined ? [ruleAt(row)] : [])));
  unproved.push(...reach.unproved.filter((row) => row.rule === undefined || !ruled.has(ruleAt(row))));
  // A site counted proved whose rules a finding there is about is taken back: each site counts once in the verdict.
  for (const id of reach.sites) if (provedSites.delete(id)) proved--;

  const elsewhere = [...sheets.values(), oldOwnSheet].flatMap((sheet) => sheet?.rules.elsewhere ?? []);
  const rows = unproved.map(({ rule: _rule, ...row }) => ({ ...row, kind: row.kind ?? ("unread" as const) }));
  const projectRows = projectUnproved(context);
  return {
    file,
    structure,
    differences,
    unproved: rows,
    proved,
    ledger,
    ...(projectRows.length > 0 ? { project: projectRows } : {}),
    ...(elsewhere.length > 0 ? { elsewhere } : {}),
  };
}
