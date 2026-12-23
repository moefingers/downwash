// Rules that style another element: Tailwind's `space-*` and `divide-*` (the children, through a `:where()`
// of no weight), `*:` and `**:`, and arbitrary variants such as `[&_svg]:size-4` or `[&>li]:p-2`. Converting
// moves a rule into a Module, in another layer or in none, and the cascade weighs layer before specificity:
// a child's own `.mt-8` that beat its parent's `:where()` in one layer loses to it once the parent's rule is
// unlayered, and an icon's own size that lost to its parent's `[&_svg]:size-4` wins once it is. So every
// element such a rule reaches in the file is compared with that rule among its own, on both sides. What the
// file can't show (a component, `{children}`, a spread) is reported, never passed.
//
// A rule written `<ancestor> &` (`in-data-[open]:p-2`, `:where([data-open]) &`) styles the element itself:
// it is read as a condition on the element, so it is ranked against the element's own rules.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type ts from "typescript";
import { cascadeWinners, conditionKey, entrySpecificity, holdsIn, outranks, type Condition, type Decl, type Entry, type LayerOrder } from "../css/cascade.ts";
import { canonical, expand, longhandsOf, withoutBuildTwins } from "../css/longhands.ts";
import { decoded, escapeClass, nthOf, specificity, writeSelector } from "../css/selector.ts";
import { globalsUnwrapped, IMPORTED, isImported, kindOf, readModule, valuesOut, type ElementRule, type ModuleRules } from "../css/sheet.ts";
import { closingBracket, closingParen, comparable, mapVars, splitTopLevel, tidy } from "../css/values.ts";
import { COMBINED_CONDITIONS, isComposition, onBaseline, settle } from "./compose.ts";
import { DEFAULT_DARK_STATE, matchesProp, moduleAt, sheetPath, siteKey } from "./config.ts";
import { builtCouldReach, combinations, leavesOf, readSites, sequences, splitBuilt, type BuiltName, type ClassTree, type Leaf, type Opaque, type Site } from "./sites.ts";
import {
  BASELINE_UNPLACED,
  baselinePlaces,
  compareEntries,
  newValues,
  sameRows,
  unsetReading,
  utilitiesOrder,
  type Comparison,
  type Difference,
  type Theme,
  type VerifyContext,
} from "./verify.ts";

// Selectors, read as compounds.

/** One compound of a complex selector, with the combinator before it: "" for the first. */
interface Part {
  combinator: "" | " " | ">" | "+" | "~";
  compound: string;
}

/** A complex selector's compounds, outside parentheses, brackets and quotes; null if it can't be read. */
function splitComplex(selector: string): Part[] | null {
  const parts: Part[] = [];
  let current = "";
  let combinator: Part["combinator"] | null = null;
  let space = false;
  let depth = 0;
  let quote = "";
  const text = selector.trim();
  const flush = () => {
    if (!current) return;
    parts.push({ combinator: parts.length === 0 ? "" : (combinator ?? " "), compound: current });
    current = "";
    combinator = null;
    space = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\") current += text[++i] ?? "";
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      current += ch + (text[++i] ?? "");
      continue;
    }
    if (depth === 0 && (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~")) {
      if (current) flush();
      if (parts.length === 0) return null;
      if (ch === ">" || ch === "+" || ch === "~") {
        if (combinator !== null) return null;
        combinator = ch;
      } else space = true;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (!current && parts.length > 0 && combinator === null && !space) return null;
    current += ch;
  }
  if (quote || depth !== 0) return null;
  flush();
  // A combinator with nothing after it.
  if (combinator !== null) return null;
  return parts.length > 0 ? parts : null;
}

/** A compound's simple selectors: `&`, `*`, a tag, `.class`, `#id`, `[attr]`, `:pseudo(…)`, `::element`. */
function splitCompound(compound: string): string[] | null {
  const out: string[] = [];
  let rest = compound;
  while (rest.length > 0) {
    let simple: string | null = null;
    const first = rest[0]!;
    if (first === "&" || first === "*") simple = first;
    else if (first === "[") {
      const close = closingBracket(rest, 0);
      if (close >= 0) simple = rest.slice(0, close + 1);
    } else if (first === ":") {
      const name = /^::?-?[\w-]+/.exec(rest);
      if (name) {
        const end = name[0].length;
        if (rest[end] === "(") {
          const close = closingParen(rest, end);
          simple = close < 0 ? null : rest.slice(0, close + 1);
        } else simple = name[0];
      }
    } else if (first === "." || first === "#") {
      simple = /^[.#](?:\\.|[\w-]|[^\x00-\x7f])+/.exec(rest)?.[0] ?? null;
    } else simple = /^[a-zA-Z][\w-]*/.exec(rest)?.[0] ?? null;
    if (!simple) return null;
    out.push(simple);
    rest = rest.slice(simple.length);
  }
  return out;
}

/** A pseudo-class's argument, for `:is(…)`, `:where(…)` and `:not(…)`. */
function argumentOf(simple: string): string {
  return simple.slice(simple.indexOf("(") + 1, -1);
}

function topLevelCommas(text: string): boolean {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "\\") i++;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) return true;
  }
  return false;
}

/**
 * `:is(A)rest` around the element is A with `rest` on its last compound: `:is(& > *)[data-slot]` is
 * `& > *[data-slot]`. `:where(…)` too where weight doesn't matter (it is read from the selector as written).
 */
function unwrap(parts: Part[], where: boolean): Part[] | null {
  let out = parts;
  for (let guard = 0; guard < 8; guard++) {
    let changed = false;
    const next: Part[] = [];
    for (const part of out) {
      const simples = splitCompound(part.compound);
      if (!simples) return null;
      const wrapper = simples.findIndex((simple) => (simple.startsWith(":is(") || (where && simple.startsWith(":where("))) && argumentOf(simple).includes("&"));
      if (changed || simples.includes("&") || wrapper < 0) {
        next.push(part);
        continue;
      }
      const inner = argumentOf(simples[wrapper]!);
      if (topLevelCommas(inner)) return null;
      const innerParts = splitComplex(inner);
      if (!innerParts) return null;
      const rest = simples.filter((_, index) => index !== wrapper).join("");
      innerParts.forEach((innerPart, index) => {
        next.push({
          combinator: index === 0 ? part.combinator : innerPart.combinator,
          compound: index === innerParts.length - 1 ? `${innerPart.compound}${rest}` : innerPart.compound,
        });
      });
      changed = true;
    }
    out = next;
    if (!changed) return out;
  }
  return null;
}

function joinParts(parts: Part[]): string {
  return parts.map((part, index) => (index === 0 ? part.compound : part.combinator === " " ? ` ${part.compound}` : ` ${part.combinator} ${part.compound}`)).join("");
}

const isPseudoElement = (simple: string) => simple.startsWith("::");

/** `:global(.x)` is the `.x` the old selector named, an escaped parenthesis in its name (`.w-\(--x\)`) part of it. */
export const plainClasses = (text: string) => text.replace(/:global\((\.(?:\\.|[^()\\])+)\)/g, "$1");

/** A rule's selector in `&` form, `:global(…)` unwrapped. */
export function selectorOf(entry: Pick<Entry, "states" | "subject">): string {
  return plainClasses(writeSelector(entry.states, entry.subject));
}

/**
 * A selector whose last compound is the element itself, with an ancestor or a sibling before it
 * (`:where([data-open]) &`, `.dark &`, `& + &`), read as the element in a state: `&:is(:where([data-open]) *)`.
 * Its weight is the same: the ancestor's counts inside `:is()`. Null when it's anything else.
 */
function onTheElement(states: string[], subject: string): Pick<Entry, "states" | "subject"> | null {
  if (subject === "" || subject.startsWith("::")) return null;
  const read = splitComplex(writeSelector(states, subject));
  const parts = read && unwrap(read, false);
  if (!parts || parts.length < 2) return null;
  const last = parts.at(-1)!;
  const simples = splitCompound(last.compound);
  if (!simples || simples[0] !== "&" || simples.slice(1).includes("&")) return null;
  const pseudo = simples.findIndex(isPseudoElement);
  const own = pseudo < 0 ? simples.slice(1) : simples.slice(1, pseudo);
  const before = joinParts(parts.slice(0, -1));
  const condition = last.combinator === " " ? `:is(${before} *)` : `:is(${before} ${last.combinator} *)`;
  return { states: [...own, condition], subject: pseudo < 0 ? "" : simples.slice(pseudo).join("") };
}

/** Each rule written `<ancestor> &` as a condition on the element (see onTheElement); the rest as they are. */
export function asElementConditions<T extends Entry>(entries: T[]): T[] {
  return entries.map((entry) => {
    const moved = onTheElement(entry.states, entry.subject);
    return moved ? { ...entry, ...moved } : entry;
  });
}

/** How a rule reaches from the element that has the class to the element it styles. */
interface Reach {
  /** The selector in `&` form, as written. */
  selector: string;
  /** What must hold above or beside the element with the class: "" for nothing. */
  above: string;
  /** The states of the element with the class (`:hover`, `:last-child`). */
  states: string[];
  /** Each step from it, the last one the element styled. */
  hops: Part[];
}

/**
 * Whether a state an element is in holds for every element inside it too: `:where(.dark, .dark *)`, each of whose
 * selectors is of an element inside another, or stands beside the one of the elements inside it.
 */
function passesDown(state: string): boolean {
  if (!/^:(?:is|where)\(/.test(state)) return false;
  const list = splitTopLevel(argumentOf(state), ",");
  return list.every((item) => {
    const parts = splitComplex(item);
    const last = parts?.at(-1);
    return (last !== undefined && last.compound === "*" && last.combinator === " ") || list.includes(`${item} *`);
  });
}

/**
 * A nested rule that names its class again inside what it styles, `& :where(& > p)`, read as `& > p`: the element
 * styled is inside one with the class (the first `&`), which the one the second names already is. That one is in the
 * state the first is in too, where the state passes down (passesDown) and no element between it and the one styled can
 * be the first: one step in, and any others beside. Null for any other selector.
 */
function nestedInItself(read: Part[]): Part[] | null {
  const [outer, inner] = read;
  if (!outer || !inner || read.length !== 2 || inner.combinator !== " " || splitCompound(inner.compound)?.includes("&") !== false) return null;
  const [self, ...states] = splitCompound(outer.compound) ?? [];
  if (self !== "&" || states.some((state) => state === "&" || isPseudoElement(state))) return null;
  const parts = unwrap([{ combinator: "", compound: inner.compound }], true);
  const [holder, step] = parts ?? [];
  if (!parts || !holder || !step || (step.combinator !== ">" && step.combinator !== " ")) return null;
  if (splitCompound(holder.compound)?.[0] !== "&" || parts.slice(1).some((part) => ampersands(part.compound) > 0)) return null;
  const near = parts.slice(2).every((part) => part.combinator === "+" || part.combinator === "~");
  if (states.length > 0 && !(near && states.every(passesDown))) return null;
  return [{ combinator: "", compound: `&${states.join("")}${holder.compound.slice(1)}` }, ...parts.slice(1)];
}

/** How a rule reaches another element; "own" when it styles the element itself; null if it can't be read. */
export function readReach(entry: Pick<Entry, "states" | "subject">): Reach | "own" | null {
  if (entry.subject === "" || entry.subject.startsWith("::")) return "own";
  const selector = selectorOf(entry);
  const read = splitComplex(selector);
  const parts = read && (nestedInItself(read) ?? unwrap(read, true));
  if (!parts) return null;
  let at = -1;
  for (let i = 0; i < parts.length; i++) if (splitCompound(parts[i]!.compound)?.includes("&")) at = i;
  if (at < 0) return null;
  if (at === parts.length - 1) return "own";
  const simples = splitCompound(parts[at]!.compound)!;
  if (simples.some(isPseudoElement)) return null;
  return {
    selector,
    above: at > 0 ? joinParts(parts.slice(0, at)) : "",
    states: simples.filter((simple) => simple !== "&"),
    hops: parts.slice(at + 1),
  };
}

// The file's elements, as its JSX shows them.

export type Tri = boolean | "unknown";

export interface Element {
  node: ts.JsxElement | ts.JsxSelfClosingElement;
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement;
  tag: string;
  /** A tag the DOM renders as written (`div`), not a component. */
  intrinsic: boolean;
  /**
   * The element its className lands on is this one, its JSX children its children: a tag, or a component the
   * config lists as passing its className straight to one element (`passThrough`), of a tag not known here.
   */
  closed: boolean;
  line: number;
  /** Each attribute: its text when a literal, true when bare, null when an expression or a spread after it may pass another. */
  attributes: Map<string, string | true | null>;
  spread: boolean;
  /** A spread written after its className, which may pass another in its place, or not: both are compared. */
  spreadOverClass?: boolean;
  /** Its `className` site, when it has one. */
  site?: SiteView;
  /** Whether it's the first, the last child of its parent, as far as the JSX shows. */
  first: Tri;
  last: Tri;
  /**
   * Whether something may give the element classes and children the file doesn't show, over those it writes too: a
   * component or a call it may be handed to (`asChild`, `cloneElement`), or a custom element's own script.
   */
  wrapped: boolean;
  /**
   * Whether it may not be first or last where the JSX shows it is, or be so where it doesn't: by what the page adds or moves
   * there (gains, HOISTED, inSelect), or as something it's handed to may put it elsewhere (wrapped).
   */
  shifts: boolean;
  /**
   * Whether it's in a `<select>` or an `<option>`, whose content the browser shows a second time in a `<selectedcontent>`,
   * or drops the tags of: what's around it is open.
   */
  inSelect: boolean;
}

/** The tags React 19 may move to the page's head from where they're written. */
const HOISTED = new Set(["title", "meta", "link", "style", "script"]);

/** What a `<table>` holds as it's written: the page's HTML puts any other (a `tr`, a `col`) in a `tbody` or a `colgroup`. */
const IN_TABLE = new Set(["caption", "colgroup", "thead", "tbody", "tfoot", "template", "style", "script"]);

/** An element whose own `formAction` may be a function, for which React's server render writes hidden inputs. */
const submits = (element: Element) => element.attributes.has("formAction") || element.spread || element.wrapped;

/**
 * What the page may add among an element's children, as the file shows them: `any`, anywhere, or around one of them, where
 * it's a component, wrapped, the page's `html` or `body` (React's own scripts, a portal), or a table that holds a row itself; `first`,
 * before them all, the hidden inputs React's server render writes in a form or a button whose action is a function. A form
 * counts whatever its action.
 */
function gains(parent: Element, kids: Kid[]): "any" | "first" | undefined {
  if (parent.wrapped || !parent.intrinsic || documentLevel(parent.tag) > 0) return "any";
  if (parent.tag === "table") return kids.some((kid) => "element" in kid && kid.element.intrinsic && !IN_TABLE.has(kid.element.tag)) ? "any" : undefined;
  return parent.tag === "form" || (parent.tag === "button" && submits(parent)) ? "first" : undefined;
}

/** Whether React may move an element to the page's head (HOISTED). */
const moves = (kid: Kid) => "element" in kid && HOISTED.has(kid.element.tag);

/** Whether the page may add an element right after this one: the hidden inputs of an `<input>`'s own action. */
const addsAfter = (kid: Kid) => "element" in kid && kid.element.tag === "input" && submits(kid.element);

/** A custom element's tag. */
const isCustom = (tag: string) => isIntrinsic(tag) && tag.includes("-");

/** What an element holds: an element, or something the file can't show. */
type Kid = { element: Element; dynamic: boolean; repeated: boolean } | { unknown: string; component?: Element };

const truncate = (text: string) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 48 ? `${one.slice(0, 45)}…` : one;
};

function isIntrinsic(tag: string): boolean {
  return /^[a-z]/.test(tag) && !tag.includes(".");
}

/** What can be on a site's element, per combination, on each side. */
interface Side {
  /** Its Tailwind classes. */
  tokens: string[];
  /** Its other rules: kept global classes, Module classes. */
  extra: Entry[];
  /** The words its class attribute holds; whether more it can't see join them (a prop, a name built at run time); whether a Module's class does. */
  words: string[];
  open: boolean;
  hashed: boolean;
  /** The Module classes it reads, each marked as its sheet's (ReachInput.moduleClasses). */
  modules: string[];
  /**
   * Why some of its rules can't all be known: a sheet its Module classes' Modules import that wasn't read, a
   * class neither the project's stylesheet nor Tailwind defines.
   */
  unknown: string[];
  /** The class names it builds at run time, whose rules can't be read. */
  built: BuiltName[];
}

interface Combo {
  text: string;
  old: Side;
  new: Side;
}

interface SiteView {
  site: Site;
  line: number;
  /** Null where the site can't be read as verify reads it: verify reports it already. */
  combos: (Combo | null)[] | null;
  /**
   * The class attribute per combination on each side, its words and Module classes, and whether more join them that the
   * file can't see (a prop, a name built at run time), read whether or not the rules of those classes are found: null
   * where the combinations don't pair.
   */
  attribute: { old: Merging & { open: boolean }; new: Merging & { open: boolean } }[] | null;
  /** A merging function joins the site's classes, on either side (`cn(className, "block")`). */
  merged: boolean;
  /** Some combination differs between the sides: the conversion touched it. */
  changed: boolean;
}

/** What a class attribute holds, as a selector can test it: its words, and its Module classes (Side.modules). */
export type Words = Pick<Side, "words" | "modules">;

/** A piece passed into a class site that the file can't see (a prop), with the words written before it and after it there. */
export interface Passed {
  before: string[];
  after: string[];
}

/**
 * A class attribute's words as a merging function joins them: each piece passed in, where it stands (passedIn), where
 * that's read, and whether a name built at run time joins them too.
 */
export type Merging = Words & { passed?: Passed[]; built?: boolean };

// The proof's own pieces, handed over by verify.

export interface ReachInput {
  typescript: typeof ts;
  /** verify's context, with the layers and the file's own properties read. */
  context: VerifyContext;
  oldFile: ts.SourceFile;
  /** Each class site of the old file, with what stands in its place in the new one. */
  pairs: { site: Site; tree: ClassTree; merged: boolean }[];
  /**
   * A site's combinations as verify reads them: Module classes, literal words, Module reads by a computed key, and
   * reads into a Module's class (`styles.x.y`).
   */
  readModules: (
    tree: ClassTree,
    side: "old" | "new",
  ) => {
    classes: { binding: string; name: string }[];
    plain: string[];
    keyed: { binding: string; text: string }[];
    nested: { binding: string; text: string }[];
  }[];
  /**
   * A Module class's rules on one side, or undefined when none is found, with why each sheet its Modules import
   * that wasn't read leaves them unknown.
   */
  rulesOf: (side: "old" | "new", piece: { binding: string; name: string }) => { entries: Entry[]; unread: string[] } | undefined;
  /**
   * A word's rules in the project's stylesheet and the plain sheets the file imports on that side, as verify reads them
   * (classKind); `unknown`, why a word none defines can't be compared.
   */
  projectRules: (word: string, side?: "old" | "new") => { entries: Entry[]; unknown?: string };
  /** Whether the project's stylesheet has a class starting so whose rules style other elements than its own. */
  projectReaches: (start: string) => boolean;
  /** Whether an opaque part of one side's tree reads a Module, as the names where it stands (`at`) are bound. */
  isStyleRead: (text: string, side: "old" | "new", at?: number) => boolean;
  /** The Module classes a combination's reads put on the element, each marked as its sheet's (moduleClass), what they compose included. */
  moduleClasses: (side: "old" | "new", reads: { classes: { binding: string; name: string }[]; keyed: { binding: string }[]; nested: { binding: string }[] }) => string[];
  /** The rules that name no class the sides' documents load, paired (pairRules), and those with an at-rule this reader doesn't read. */
  elementRules: { pairs: RulePair[]; unread: PlacedRule[] };
  /**
   * The rules that name a class and test the class attribute (testsClassAttribute), or test a class on an element other
   * than the one they style (`words`: aroundWords), in any sheet the sides load, each as one selector, as written:
   * `matched`, where it differs, as the proof matches it (a Module's own classes marked as its sheet's); `loose` where its
   * classes can't be matched to the ones an element reads (a Module's, unmarked).
   */
  classAttributeRules?: { selector: string; matched?: string; words?: string[]; loose?: boolean }[];
}

/**
 * On a sheet's rule for a class, as verify reads it: the rule as the proof matches it, its Module's own classes marked,
 * written with its class (`key`, one text per rule, so a rule said twice at one site, in two words, is one row there),
 * and with `&` for its class (`form`, what it asks of the element beside that class).
 */
export const RULE = Symbol("rule");

/** A sheet's rule's texts (RULE). */
export interface RuleText {
  key: string;
  form: string;
}

/** A rule for a class that may carry its texts (RULE). */
export type Ruled = Entry & { [RULE]?: RuleText };

/** A sheet's rule's texts (RULE), where it's one; undefined for a Tailwind utility. */
export const ruleOf = (entry: Entry): RuleText | undefined => (entry as Ruled)[RULE];

export interface ReachReport {
  differences: Difference[];
  /** `rule`: the rule a row is about (RULE), where it's one rule's, so verify keeps one row per rule at a site. */
  unproved: { line: number; reason: string; site?: string; rule?: string }[];
  /** The class sites, by id, whose rules a difference or a row here is about: none of them proves. */
  sites: number[];
}

const UTILITIES = "utilities";
/** Combinations of the sites a box involves, past which it isn't compared. */
const CAP = 256;

function opaqueParts(tree: ClassTree): string[] {
  return opaquePieces(tree).map((piece) => piece.text);
}

/** A tree's parts this file can't see, each with where it stands in its file. */
function opaquePieces(tree: ClassTree): { text: string; at?: number }[] {
  switch (tree.kind) {
    case "opaque":
      return [tree.at === undefined ? { text: tree.text } : { text: tree.text, at: tree.at }];
    case "literal":
      return [];
    case "maybe":
      return opaquePieces(tree.item);
    default:
      return tree.items.flatMap(opaquePieces);
  }
}

/**
 * Per combination, as combinations() lists them, each piece of a tree passed in that the file can't see, a Module read
 * aside, with the words written before it and after it: what a merging function reads a word passed there beside.
 */
function passedIn(tree: ClassTree, isRead: (piece: Opaque) => boolean): Passed[][] | null {
  const words = (items: (Leaf | Opaque)[]) => items.flatMap((item) => ("kind" in item ? [] : item.tokens));
  return (
    sequences(tree)?.map((items) =>
      items.flatMap((item, index) => ("kind" in item && !isRead(item) ? [{ before: words(items.slice(0, index)), after: words(items.slice(index + 1)) }] : [])),
    ) ?? null
  );
}

function viewOf(input: ReachInput, pair: ReachInput["pairs"][number]): SiteView {
  const { oracle } = input.context;
  const { site, tree, merged } = pair;
  const line = site.line;
  const oldCombos = combinations(site.tree);
  const newCombos = input.readModules(tree, "new");
  if (!oldCombos || oldCombos.length !== newCombos.length) return { site, line, combos: null, attribute: null, merged: site.merged || merged, changed: true };
  const oldModules = input.readModules(site.tree, "old");
  const opaqueOld = opaquePieces(site.tree).some((piece) => !input.isStyleRead(piece.text, "old", piece.at));
  const opaqueNew = opaquePieces(tree).some((piece) => !input.isStyleRead(piece.text, "new", piece.at));
  const passedOld = passedIn(site.tree, (piece) => input.isStyleRead(piece.text, "old", piece.at));
  const passedNew = passedIn(tree, (piece) => input.isStyleRead(piece.text, "new", piece.at));
  const known = (word: string) => Boolean(oracle.classCss(word));
  const same = (a: string[], b: string[]) => [...a].sort().join(" ") === [...b].sort().join(" ");
  let changed = false;
  const attribute: NonNullable<SiteView["attribute"]> = [];
  const combos = oldCombos.map((combo, index): Combo | null => {
    const text = combo.map((leaf) => leaf.text).join(" ");
    const words = (site.merged ? oracle.merge(text) : text).split(/\s+/).filter(Boolean);
    const before = oldModules[index]!;
    const after = newCombos[index]!;
    const still = after.plain.filter(known);
    const stayed = merged && still.length > 0 ? oracle.merge(still.join(" ")).split(/\s+/).filter(Boolean) : still;
    const keptNew = after.plain.filter((word) => !known(word));
    // The pieces of a name built at run time are no class of their own: the name is kept as what it is.
    const { whole, built } = splitBuilt(combo);
    const passed = (list: Passed[][] | null, at: number) => (list?.[at] ? { passed: list[at]! } : {});
    const held = {
      old: { words, modules: input.moduleClasses("old", before), open: opaqueOld || built.length > 0, built: built.length > 0, ...passed(passedOld, index) },
      new: { words: [...stayed, ...keptNew], modules: input.moduleClasses("new", after), open: opaqueNew || built.length > 0, built: built.length > 0, ...passed(passedNew, index) },
    };
    attribute.push(held);
    const look = (side: "old" | "new", pieces: { binding: string; name: string }[]) => {
      const out = { entries: [] as Entry[], unread: [] as string[] };
      for (const piece of pieces) {
        const found = input.rulesOf(side, piece);
        if (!found) return null;
        out.entries.push(...found.entries);
        out.unread.push(...found.unread);
      }
      return out;
    };
    const oldModule = look("old", before.classes);
    const newModule = look("new", after.classes);
    if (!oldModule || !newModule) {
      // A class whose rules aren't found leaves its rules unknown, not the site changed: it changed where verify compares
      // it, its words, its Module classes or the rules found for them differing between the sides.
      const found = (side: "old" | "new", pieces: { binding: string; name: string }[]) => JSON.stringify(pieces.map((piece) => input.rulesOf(side, piece)?.entries ?? null));
      const alike =
        same(words.filter(known), stayed) &&
        same(held.old.words, held.new.words) &&
        same(held.old.modules, held.new.modules) &&
        found("old", before.classes) === found("new", after.classes);
      if (!alike) changed = true;
      return null;
    }
    // A Module read by a computed key could give the element any class it holds, and a read into a class
    // (`styles.x.y`) anything: its rules can't be told here. verify reports such a read where the site changed.
    if (before.keyed.length > 0 || after.keyed.length > 0 || before.nested.length > 0 || after.nested.length > 0) return null;
    const pieces = new Set(combo.flatMap((leaf) => leaf.tokens).filter((token) => !whole.includes(token)));
    // Each word's rules from the project's stylesheet, Tailwind's name or not, as verify reads them.
    const sideOf = (side: "old" | "new", tokens: string[], all: string[], module: { entries: Entry[]; unread: string[] }, open: boolean, reads: typeof before): Side => {
      const found = all.filter((word) => !pieces.has(word)).map((word) => input.projectRules(word, side));
      return {
        tokens,
        extra: [...found.flatMap((row) => row.entries), ...module.entries],
        words: all,
        open: open || built.length > 0,
        hashed: reads.classes.length > 0,
        modules: input.moduleClasses(side, reads),
        unknown: [...module.unread, ...found.flatMap((row) => (row.unknown ? [row.unknown] : []))],
        built,
      };
    };
    const view: Combo = {
      text,
      old: sideOf("old", words.filter(known), words, oldModule, opaqueOld, before),
      new: sideOf("new", stayed, [...stayed, ...keptNew], newModule, opaqueNew, after),
    };
    if (!same(view.old.tokens, view.new.tokens) || JSON.stringify(view.old.extra) !== JSON.stringify(view.new.extra)) changed = true;
    return view;
  });
  return { site, line, combos, attribute, merged: site.merged || merged, changed };
}

/** The file's JSX: every element, what each holds, and the class site on it. */
function readElements(t: typeof ts, file: ts.SourceFile, views: SiteView[], passThrough: string[]) {
  const elements = new Map<ts.Node, Element>();
  const byOpening = new Map<ts.Node, Element>();
  const kidsCache = new Map<Element, Kid[]>();
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  /** The name a call calls: `memo`, for `memo(…)` and `React.memo(…)`. */
  const calleeOf = (call: ts.CallExpression) =>
    t.isPropertyAccessExpression(call.expression) ? call.expression.name.text : t.isIdentifier(call.expression) ? call.expression.text : "";
  const makesComponent = (call: ts.CallExpression) => /^(?:memo|forwardRef)$/.test(calleeOf(call));
  /**
   * Whether a name stands where no value is read by it: a JSX tag, an export, an import, what memo() or forwardRef() takes,
   * or the name of what's declared there.
   */
  const isNaming = (name: ts.Identifier): boolean => {
    const at = name.parent;
    if (t.isJsxOpeningElement(at) || t.isJsxClosingElement(at) || t.isJsxSelfClosingElement(at)) return true;
    if (t.isExportSpecifier(at) || t.isExportAssignment(at) || t.isImportSpecifier(at) || t.isImportClause(at) || t.isNamespaceImport(at)) return true;
    if (t.isBindingElement(at)) return at.name === name || at.propertyName === name;
    if (
      t.isFunctionDeclaration(at) ||
      t.isFunctionExpression(at) ||
      t.isClassDeclaration(at) ||
      t.isVariableDeclaration(at) ||
      t.isParameter(at) ||
      t.isPropertyAccessExpression(at) ||
      t.isPropertyAssignment(at) ||
      t.isMethodDeclaration(at) ||
      t.isJsxAttribute(at)
    ) {
      return at.name === name;
    }
    return t.isCallExpression(at) && at.expression !== name && makesComponent(at);
  };
  // The names the file reads as values: a component's may be called wherever that value goes, and what it returns handed on.
  const called = new Set<string>();
  const readCalls = (node: ts.Node) => {
    // `Row<Item>` is a value with its types.
    if ((t.isTypeNode(node) && !t.isExpressionWithTypeArguments(node)) || t.isInterfaceDeclaration(node) || t.isTypeAliasDeclaration(node)) return;
    if (t.isIdentifier(node) && !isNaming(node)) called.add(node.text);
    t.forEachChild(node, readCalls);
  };
  readCalls(file);
  /** A tag that leaves what it holds as written: no component, and no custom element, whose script may change it. */
  const isPlain = (tag: string) => isIntrinsic(tag) && !isCustom(tag);
  const isComponentName = (name: string) => /^[A-Z]/.test(name) && !called.has(name);

  /**
   * Whether a component or a call may be handed an element (Element.wrapped), by what its JSX is written in. It isn't where
   * that is a tag, through fragments, conditions, lists and a `.map`'s callback, or where it's what a component returns:
   * whatever wraps the component gives it props, and it shows what it does with them. Anywhere else it may be: in a
   * component, a prop, a call's arguments, or a const or a function whose uses may be in any of those, in any file. What's
   * straight in a custom element is that element's to change, as in a component.
   */
  const mayBeWrapped = (node: ts.Node): boolean => {
    // Whether what holds the element so far is a function that returns it.
    let returns = false;
    let from: ts.Node = node;
    let at: ts.Node | undefined = node.parent;
    while (at) {
      if (t.isReturnStatement(at)) {
        from = at;
        at = t.findAncestor(at, t.isFunctionLike);
        if (!at) return true;
      }
      if (t.isJsxElement(at)) return !isPlain(at.openingElement.tagName.getText(file));
      if (t.isJsxAttribute(at)) return at.name.getText(file) !== "children" || !isPlain(at.parent.parent.tagName.getText(file));
      if (t.isFunctionDeclaration(at)) {
        const isDefault = at.modifiers?.some((modifier) => modifier.kind === t.SyntaxKind.DefaultKeyword) === true;
        return at.name ? called.has(at.name.text) || !(isDefault || isComponentName(at.name.text)) : !isDefault;
      }
      if (t.isMethodDeclaration(at)) return !(t.isClassLike(at.parent) && at.name.getText(file) === "render");
      if (t.isVariableDeclaration(at)) return !(returns && t.isIdentifier(at.name) && isComponentName(at.name.text));
      if (t.isExportAssignment(at)) return !returns;
      if (t.isArrowFunction(at) || t.isFunctionExpression(at)) returns = true;
      else if (t.isCallExpression(at)) {
        // A callback's elements are the list's; a component's own function, what memo() or forwardRef() makes of it.
        if (!returns || from === at.expression) return true;
        if (t.isPropertyAccessExpression(at.expression) && /^(?:map|flatMap)$/.test(calleeOf(at))) returns = false;
        else if (!makesComponent(at)) return true;
      } else if (t.isBinaryExpression(at)) {
        const op = at.operatorToken.kind;
        if (op !== t.SyntaxKind.AmpersandAmpersandToken && op !== t.SyntaxKind.BarBarToken && op !== t.SyntaxKind.QuestionQuestionToken) return true;
      } else if (
        !t.isJsxFragment(at) &&
        !t.isJsxExpression(at) &&
        !t.isParenthesizedExpression(at) &&
        !t.isAsExpression(at) &&
        !t.isNonNullExpression(at) &&
        !t.isSatisfiesExpression(at) &&
        !t.isConditionalExpression(at) &&
        !t.isArrayLiteralExpression(at)
      ) {
        return true;
      }
      from = at;
      at = at.parent;
    }
    return true;
  };

  const isInSelect = (node: ts.Node): boolean => {
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
      if (t.isJsxElement(at) && /^(?:select|option)$/.test(at.openingElement.tagName.getText(file))) return true;
    }
    return false;
  };

  const elementOf = (node: ts.JsxElement | ts.JsxSelfClosingElement): Element => {
    const found = elements.get(node);
    if (found) return found;
    const opening = t.isJsxElement(node) ? node.openingElement : node;
    const tag = opening.tagName.getText(file);
    const attributes = new Map<string, string | true | null>();
    const properties = opening.attributes.properties;
    // A spread written after an attribute may pass that one too, or drop it: what the attribute says is unknown, the
    // same on both sides, as the conversion changes no attribute but the class one, which no comparison reads (a rule
    // that tests it is said instead: classAttributeReason).
    const lastSpread = properties.reduce((last, property, index) => (t.isJsxSpreadAttribute(property) ? index : last), -1);
    let spreadOverClass = false;
    properties.forEach((property, index) => {
      if (t.isJsxSpreadAttribute(property)) return;
      const name = property.name.getText(file);
      const init = property.initializer;
      if (index < lastSpread) {
        attributes.set(name, null);
        if (name === "className" || name === "class") spreadOverClass = true;
      } else if (!init) attributes.set(name, true);
      else if (t.isStringLiteral(init)) attributes.set(name, init.text);
      else if (t.isJsxExpression(init) && init.expression && t.isStringLiteralLike(init.expression)) attributes.set(name, init.expression.text);
      else attributes.set(name, null);
    });
    const intrinsic = isIntrinsic(tag);
    const element: Element = {
      node,
      opening,
      tag,
      intrinsic,
      closed: intrinsic || passThrough.includes(tag),
      line: lineOf(opening),
      attributes,
      spread: lastSpread >= 0,
      ...(spreadOverClass ? { spreadOverClass } : {}),
      first: "unknown",
      last: "unknown",
      wrapped: isCustom(tag) || attributes.has("is") || mayBeWrapped(node),
      shifts: false,
      inSelect: isInSelect(node),
    };
    elements.set(node, element);
    byOpening.set(opening, element);
    return element;
  };

  // A name's declaration in this file: a const's initializer or a function's returns.
  const declared = (name: ts.Identifier): ts.Node | undefined => {
    for (let scope: ts.Node | undefined = name.parent; scope; scope = scope.parent) {
      const statements = t.isSourceFile(scope) || t.isBlock(scope) ? scope.statements : undefined;
      for (const statement of statements ?? []) {
        if (t.isVariableStatement(statement) && (statement.declarationList.flags & t.NodeFlags.Const) !== 0) {
          for (const declaration of statement.declarationList.declarations) {
            if (t.isIdentifier(declaration.name) && declaration.name.text === name.text) return declaration;
          }
        } else if (t.isFunctionDeclaration(statement) && statement.name?.text === name.text) return statement;
      }
      if (t.isFunctionLike(scope) && scope.parameters.some((parameter) => parameter.name.getText(file).includes(name.text))) return undefined;
    }
    return undefined;
  };
  const returnsOf = (fn: ts.Node): ts.Expression[] | undefined => {
    const body = t.isFunctionDeclaration(fn) || t.isArrowFunction(fn) || t.isFunctionExpression(fn) ? fn.body : undefined;
    if (!body) return undefined;
    if (!t.isBlock(body)) return [body];
    const out: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
      if (t.isFunctionLike(node)) return;
      if (t.isReturnStatement(node) && node.expression) out.push(node.expression);
      t.forEachChild(node, visit);
    };
    visit(body);
    return out;
  };

  const kidsOf = (element: Element): Kid[] => {
    const cached = kidsCache.get(element);
    if (cached) return cached;
    const out: Kid[] = [];
    kidsCache.set(element, out);
    const push = (node: ts.JsxElement | ts.JsxSelfClosingElement, dynamic: boolean, repeated: boolean) => out.push({ element: elementOf(node), dynamic, repeated });
    const visitExpression = (node: ts.Expression, dynamic: boolean, repeated: boolean, seen: Set<ts.Node>, within?: string): void => {
      let e = node;
      while (t.isParenthesizedExpression(e) || t.isAsExpression(e) || t.isNonNullExpression(e) || t.isSatisfiesExpression(e)) e = e.expression;
      if (t.isJsxElement(e) || t.isJsxSelfClosingElement(e)) {
        const element = elementOf(e);
        if (within && !element.closed) out.push({ unknown: `<${element.tag}> in ${within}`, component: element });
        else push(e, dynamic, repeated);
        return;
      }
      if (t.isJsxFragment(e)) return visitKids(e.children, dynamic, repeated, seen, within);
      if (t.isConditionalExpression(e)) {
        visitExpression(e.whenTrue, true, repeated, seen, within);
        visitExpression(e.whenFalse, true, repeated, seen, within);
        return;
      }
      if (t.isBinaryExpression(e)) {
        const op = e.operatorToken.kind;
        if (op === t.SyntaxKind.AmpersandAmpersandToken) return visitExpression(e.right, true, repeated, seen, within);
        if (op === t.SyntaxKind.BarBarToken || op === t.SyntaxKind.QuestionQuestionToken) {
          visitExpression(e.left, true, repeated, seen, within);
          visitExpression(e.right, true, repeated, seen, within);
          return;
        }
      }
      if (t.isStringLiteralLike(e) || t.isNumericLiteral(e) || t.isTemplateExpression(e)) return;
      if (e.kind === t.SyntaxKind.NullKeyword || e.kind === t.SyntaxKind.TrueKeyword || e.kind === t.SyntaxKind.FalseKeyword) return;
      if (t.isIdentifier(e) && e.text === "undefined") return;
      if (t.isArrayLiteralExpression(e)) {
        for (const item of e.elements) visitExpression(item, true, repeated, seen, within);
        return;
      }
      if (t.isCallExpression(e) && t.isPropertyAccessExpression(e.expression) && /^(?:map|flatMap)$/.test(e.expression.name.text)) {
        const callback = e.arguments[0];
        const fn = callback && (t.isArrowFunction(callback) || t.isFunctionExpression(callback) ? callback : t.isIdentifier(callback) ? declared(callback) : undefined);
        const target = fn && t.isVariableDeclaration(fn) ? fn.initializer : fn;
        const returned = target && !seen.has(target) ? returnsOf(target) : undefined;
        const label = `{${truncate(e.expression.getText(file))}(…)}`;
        if (!returned) {
          out.push({ unknown: `the items ${label} returns` });
          return;
        }
        for (const value of returned) visitExpression(value, true, true, new Set(seen).add(target!), label);
        return;
      }
      if (t.isCallExpression(e) && t.isIdentifier(e.expression)) {
        const fn = declared(e.expression);
        const target = fn && t.isVariableDeclaration(fn) ? fn.initializer : fn;
        const returned = target && !seen.has(target) ? returnsOf(target) : undefined;
        if (returned) {
          for (const value of returned) visitExpression(value, true, repeated, new Set(seen).add(target!), within);
          return;
        }
      }
      if (t.isIdentifier(e) && e.text !== "children") {
        const declaration = declared(e);
        if (declaration && t.isVariableDeclaration(declaration) && declaration.initializer && !seen.has(declaration)) {
          return visitExpression(declaration.initializer, dynamic, repeated, new Set(seen).add(declaration), within);
        }
      }
      const text = e.getText(file);
      if (/(?:^|\.)children$/.test(text)) out.push({ unknown: `{${text}}` });
      else out.push({ unknown: within ? `${within}: {${truncate(text)}}` : `{${truncate(text)}}` });
    };
    const visitKids = (nodes: readonly ts.JsxChild[], dynamic: boolean, repeated: boolean, seen: Set<ts.Node>, within?: string): void => {
      for (const node of nodes) {
        if (t.isJsxText(node)) continue;
        if (t.isJsxElement(node) || t.isJsxSelfClosingElement(node)) visitExpression(node, dynamic, repeated, seen, within);
        else if (t.isJsxFragment(node)) visitKids(node.children, dynamic, repeated, seen, within);
        else if (t.isJsxExpression(node) && node.expression) visitExpression(node.expression, dynamic, repeated, seen, within);
      }
    };
    // Markup set as a string holds elements the file can't show, as `{children}` does.
    if (element.attributes.has("dangerouslySetInnerHTML")) out.push({ unknown: "the markup dangerouslySetInnerHTML sets" });
    const children = t.isJsxElement(element.node) ? element.node.children.filter((child) => !(t.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces)) : [];
    if (children.length > 0) visitKids(children, false, false, new Set());
    else {
      const given = element.opening.attributes.properties.find((property) => t.isJsxAttribute(property) && property.name.getText(file) === "children");
      if (given && t.isJsxAttribute(given) && given.initializer && t.isJsxExpression(given.initializer) && given.initializer.expression) {
        visitExpression(given.initializer.expression, false, false, new Set());
      } else if (element.spread) out.push({ unknown: "the children a spread passes" });
    }
    return out;
  };

  const all: Element[] = [];
  const walk = (node: ts.Node) => {
    if (t.isJsxElement(node) || t.isJsxSelfClosingElement(node)) all.push(elementOf(node));
    t.forEachChild(node, walk);
  };
  walk(file);

  // Where each element sits among its parent's: first or last, where the JSX says so.
  const placed = new Set<Element>();
  for (const parent of all) {
    if (!parent.closed) continue;
    const kids = kidsOf(parent);
    const shifts = gains(parent, kids) !== undefined || kids.some((kid) => addsAfter(kid) || moves(kid));
    kids.forEach((kid, index) => {
      if (!("element" in kid)) return;
      const element = kid.element;
      if (shifts || element.inSelect || element.wrapped) element.shifts = true;
      const side = (others: Kid[]): Tri => {
        if (kid.repeated) return "unknown";
        // A component may render nothing: only an element the file shows rendering settles it.
        if (others.some((other) => "element" in other && !other.dynamic && other.element.closed)) return false;
        return others.length === 0 ? true : "unknown";
      };
      const first = side(kids.slice(0, index));
      const last = side(kids.slice(index + 1));
      if (placed.has(element)) {
        element.first = "unknown";
        element.last = "unknown";
      } else {
        element.first = first;
        element.last = last;
        placed.add(element);
      }
    });
  }

  const elsewhere: { view: SiteView; on: Element }[] = [];
  for (const view of views) {
    const site = view.site;
    const holder = site.attribute && t.isJsxAttribute(site.node) ? site.node.parent.parent : undefined;
    const element = holder ? byOpening.get(holder) : undefined;
    if (element && (site.attribute === "className" || site.attribute === "class") && !element.site) element.site = view;
    else if (element) elsewhere.push({ view, on: element });
  }
  return { all, kidsOf, elsewhere, byOpening };
}

/** The elements each element sits in, as the JSX shows them: one rendered in two places has two. */
function parentsOf(all: Element[], kidsOf: (element: Element) => Kid[]): Map<Element, Element[]> {
  const parents = new Map<Element, Element[]>();
  for (const parent of all) {
    if (!parent.closed) continue;
    for (const kid of kidsOf(parent)) {
      if (!("element" in kid)) continue;
      const list = parents.get(kid.element);
      if (list) list.push(parent);
      else parents.set(kid.element, [parent]);
    }
  }
  return parents;
}

/** A file's elements as the proof reads them: each by its opening tag's node, and the elements each sits in. */
export interface Placements {
  at: (opening: ts.Node) => Element | undefined;
  parents: Map<Element, Element[]>;
}

export function placements(t: typeof ts, file: ts.SourceFile, passThrough: string[]): Placements {
  const { all, kidsOf, byOpening } = readElements(t, file, [], passThrough);
  return { at: (opening) => byOpening.get(opening), parents: parentsOf(all, kidsOf) };
}

/**
 * The old file's elements with each class site read on both sides (viewOf), read once: what verify places a site's
 * element by, and checkReach reads.
 */
export interface Layout extends Placements {
  views: SiteView[];
  all: Element[];
  kidsOf: (element: Element) => Kid[];
  elsewhere: { view: SiteView; on: Element }[];
  beside: Beside;
}

export function layoutOf(input: ReachInput): Layout {
  const views = input.pairs.map((pair) => viewOf(input, pair));
  const { all, kidsOf, elsewhere, byOpening } = readElements(input.typescript, input.oldFile, views, input.context.config.passThrough ?? []);
  const parents = parentsOf(all, kidsOf);
  return { views, all, kidsOf, elsewhere, at: (opening) => byOpening.get(opening), parents, beside: besideOf(input, parents, kidsOf) };
}

/**
 * What a selector that names an element around another is read against (aroundHolds): the element each sits in, where the
 * file settles that, what each holds, and the classes each has.
 */
export interface Beside {
  /**
   * The one element an element is a child of, wherever it renders; undefined where the file can't say, in a `<select>`
   * (Element.inSelect), and for a child of the page's `html` or `body`, which a script may give a class the file doesn't
   * show (a theme's).
   */
  parentOf: (element: Element) => Element | undefined;
  kidsOf: (element: Element) => Kid[];
  /** The classes an element has on both sides; undefined where they can't be read. */
  classesOf: (element: Element) => Classes | undefined;
}

function besideOf(input: ReachInput, parents: Map<Element, Element[]>, kidsOf: (element: Element) => Kid[]): Beside {
  const { typescript: t, context } = input;
  // An element is where its JSX is written, and nowhere else: one a const or a function holds may be handed to a
  // component as well, so no parent settles it.
  const writtenIn = (element: Element, parent: Element): boolean => {
    for (let node: ts.Node | undefined = element.node.parent; node; node = node.parent) {
      if (node === parent.node) return true;
      if (t.isJsxElement(node) || t.isJsxSelfClosingElement(node) || t.isVariableDeclaration(node) || t.isFunctionDeclaration(node)) return false;
    }
    return false;
  };
  const classes = new Map<Element, Classes | undefined>();
  return {
    parentOf: (element) => {
      const [parent, ...others] = parents.get(element) ?? [];
      return parent && others.length === 0 && !element.inSelect && documentLevel(parent.tag) === 0 && writtenIn(element, parent) ? parent : undefined;
    },
    kidsOf,
    classesOf: (element) => {
      if (!classes.has(element)) classes.set(element, sureClasses(element, context));
      return classes.get(element);
    },
  };
}

/**
 * What an element's class attribute may hold on either side: the words and Module classes its site gives it on every side
 * and combination, those it gives on some as there or not (`maybe`), and more joining them where a prop or a spread may
 * pass some.
 */
function eitherSide(element: Element): Classes | undefined {
  const view = element.site;
  if (!view) return element.intrinsic && !element.attributes.has("className") && !element.attributes.has("class") ? { words: [], open: element.spread } : undefined;
  if (!view.combos || view.combos.some((combo) => !combo)) return undefined;
  const sides = view.combos.flatMap((combo) => [combo!.old, combo!.new]);
  const common = (lists: string[][]) => lists[0]!.filter((word) => lists.every((list) => list.includes(word)));
  const words = common(sides.map((side) => side.words));
  const modules = common(sides.map((side) => side.modules));
  const maybe = [...new Set(sides.flatMap((side) => [...side.words, ...side.modules]))].filter((word) => !words.includes(word) && !modules.includes(word));
  return { words, open: element.spread || sides.some((side) => side.open), hashed: sides.some((side) => side.hashed), modules, maybe };
}

/**
 * An element's classes (eitherSide), a word it's sure to have only where nothing can take it away: a spread after its
 * className may replace them all, and a merging function drops one of Tailwind's own beside a word passed in, as a
 * component that takes the className may beside its own, which may bring more words too.
 */
function sureClasses(element: Element, context: VerifyContext): Classes | undefined {
  const found = element.spreadOverClass ? undefined : eitherSide(element);
  if (!found || (element.intrinsic && !(element.site?.merged && found.open))) return found;
  const dropped = found.words.filter((word) => context.oracle.classCss(word));
  return { ...found, words: found.words.filter((word) => !dropped.includes(word)), open: true, maybe: [...(found.maybe ?? []), ...dropped] };
}

// Matching a compound against an element, as far as the file can tell.

/** The class attribute an element has on one side of one combination. */
export interface Classes {
  words: string[];
  /** More the file can't see join them: a prop, a name built at run time. Any word may be among them. */
  open: boolean;
  /** A Module's class joins them: a name the bundler writes, never a word of yours, though it may hold one's letters. */
  hashed?: boolean;
  /**
   * The Module classes it reads, each marked as its sheet's (moduleClass), what it composes included; `*@m<sheet>` where
   * it reads a sheet's classes by a key it can't read (any of them).
   */
  modules?: string[];
  /** Words and Module classes on it on some sides or combinations, not all: there or not. */
  maybe?: string[];
}

/** An attribute selector: its name, a namespace before it aside (`*|class`), its operator, and its flag. */
const ATTRIBUTE_TEST = /\[\s*(?:(?:[\w-]+|\*)?\|(?!=))?([\w-]+)\s*(?:([~|^$*]?=)\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:\\.|[^\s\]\\])+)\s*([is])?\s*)?\]/gi;

/**
 * A `[class~="w"]` with no flag, as written: its name (escaped or not; `*|class` and `|class` are HTML's class attribute,
 * which has no namespace), and its word, quoted or bare (`w-\[10px\]`).
 */
const CLASS_WORD_TEST = /\[\s*(?:\*?\|(?!=))?((?:\\[0-9a-fA-F]{1,6}\s?|\\.|[\w-])+)\s*~=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^\s\]\\])+))\s*\]/g;

/**
 * Whether a selector tests the class attribute itself (`[class^="text-"]`, `[class]`, `:not([class])`, escaped or with a
 * namespace too: `[cl\61ss]`, `[*|class]`), anywhere in it. `[class~="w"]` is the class `.w`, not such a test. A
 * conversion always rewrites that attribute, so such a test is never read: the rule is said wherever it may land near
 * a converted site (classAttributeReason).
 */
export function testsClassAttribute(selector: string): boolean {
  for (const text of [selector, decoded(selector)]) {
    for (const match of text.matchAll(ATTRIBUTE_TEST)) if (match[1]!.toLowerCase() === "class" && !(match[2] === "~=" && !match[3])) return true;
  }
  return false;
}

/** Every class a selector names, `[class~="w"]` as `w` too, with its escapes read: in a Module, marked as its sheet's. */
function classWords(selector: string): string[] {
  const out = new Set<string>();
  for (const match of valuesOut(selector).matchAll(/\.(-?(?:[_a-zA-Z]|\\.)(?:[\w-]|\\.)*)/g)) out.add(match[1]!.replace(/\\(.)/g, "$1"));
  for (const word of classAttributeWords(selector)) out.add(word);
  return [...out];
}

/**
 * The words a selector's `[class~="w"]` tests name (none with a flag, which testsClassAttribute takes), escapes read once
 * the test is found, so an escaped bracket or quote in a word (`w-\[10px\]`) stays in it.
 */
export function classAttributeWords(selector: string): string[] {
  const out = new Set<string>();
  for (const match of selector.matchAll(CLASS_WORD_TEST)) {
    if (decoded(match[1]!).toLowerCase() === "class") out.add(decoded(match[2] ?? match[3] ?? match[4]!));
  }
  return [...out];
}

/**
 * The selectors a pseudo-class holds that the element it's on must match, or not: `:is()`, `:where()`, `:matches()` and
 * `:not()`'s list, and the `of S` of `:nth-child()` and `:nth-last-child()`, `of` read as a browser reads it (nthOf). None
 * for any other.
 */
function onTheElementList(simple: string): string[] {
  const name = /^:([\w-]+)\(/.exec(simple)?.[1]?.toLowerCase();
  if (name === "is" || name === "where" || name === "matches" || name === "not") return splitList(argumentOf(simple));
  if (name !== "nth-child" && name !== "nth-last-child") return [];
  const of = nthOf(argumentOf(simple));
  return of === undefined ? [] : splitList(of);
}

/**
 * Whether a selector has an `of S` in an `:nth-child()` or an `:nth-last-child()` anywhere in it, `of` read as a browser
 * reads it (nthOf): S picks the siblings it counts. Read with its quoted text blanked, where `:nth-child(` may be a value.
 */
function countsSiblings(selector: string): boolean {
  for (const match of selector.matchAll(/:nth-(?:last-)?child\(/gi)) {
    const open = match.index + match[0].length - 1;
    const close = closingParen(selector, open);
    if (close < 0 || nthOf(selector.slice(open + 1, close)) !== undefined) return true;
  }
  return false;
}

/**
 * The classes a selector tests on an element other than the one it styles, `[class~="w"]` as `w` too, escapes read: in
 * what aroundTexts gives. A Module's own class (marked as its sheet's: moduleClass) is none of them.
 */
export function aroundWords(selector: string): string[] {
  const out = new Set<string>();
  for (const text of aroundTexts(selector)) for (const word of classWords(text)) if (!MODULE_CLASS.test(word)) out.add(word);
  return [...out];
}

/**
 * How many times a selector in `&` form writes `&`, the element with the class: outside quoted text and attribute
 * selectors (valuesOut), an escaped `\&` aside, as part of a name.
 */
export function ampersands(written: string): number {
  let count = 0;
  for (const match of valuesOut(written).matchAll(/\\[^]|&/g)) if (match[0] === "&") count++;
  return count;
}

/**
 * What a selector tests on an element other than the one it styles: each compound before its last; in its last, what's
 * inside `:has()`, the `of S` of `:nth-child()` and `:nth-last-child()` (S picks the siblings it counts), and what stands
 * before a combinator in what the element must match (onTheElementList: `:is()`, `:not()`). One that can't be read is all
 * of it.
 */
function aroundTexts(selector: string): string[] {
  const out: string[] = [];
  const all = (text: string) => {
    out.push(text);
  };
  const compound = (text: string) => {
    const simples = splitCompound(text);
    if (!simples) return all(text);
    for (const simple of simples) {
      if (/^:has\(/i.test(simple)) all(argumentOf(simple));
      else if (/^:nth-(?:last-)?child\(/i.test(simple)) for (const item of onTheElementList(simple)) all(item);
      else for (const item of onTheElementList(simple)) complex(item);
    }
  };
  const complex = (text: string) => {
    const parts = splitComplex(text);
    if (!parts) return all(text);
    for (const part of parts.slice(0, -1)) all(part.compound);
    compound(parts.at(-1)!.compound);
  };
  complex(globalsUnwrapped(selector));
  return out;
}

/**
 * The classes a selector tests on the element it styles, as states of its own (`.card:global(.flex)`, `&.active`,
 * `:not(.x)`), escapes read: in its last compound, and in the last compound of what the element must match there
 * (onTheElementList: `:is()`, `:not()`, `:nth-child(… of S)`, `:nth-last-child(… of S)`). A Module's own class (marked as its sheet's: moduleClass)
 * is none of them, nor is the `&` a rule is written against, nor a word `[class~="w"]` tests (classAttributeWords).
 */
export function ownClasses(selector: string): string[] {
  const out = new Set<string>();
  const compound = (text: string) => {
    for (const simple of splitCompound(text) ?? []) {
      if (simple.startsWith(".")) {
        const word = simple.slice(1).replace(/\\(.)/g, "$1");
        if (!MODULE_CLASS.test(word)) out.add(word);
      }
      for (const item of onTheElementList(simple)) {
        const parts = splitComplex(item);
        if (parts) compound(parts.at(-1)!.compound);
      }
    }
  };
  const parts = splitComplex(globalsUnwrapped(selector));
  if (parts) compound(parts.at(-1)!.compound);
  return [...out];
}

/** Why a rule whose state is a class of the element's own (ownClasses) leaves a converted site unproved. */
export function classStateReason(selector: string, words: string[]): string {
  return `\`${selector}\` tests ${words.map((word) => `.${word}`).join(", ")} on the element, which it has on one side of the conversion and may not have on the other: what it gives here isn't compared`;
}

/** Why a rule that tests the class attribute leaves a converted site unproved (testsClassAttribute). */
export function classAttributeReason(selector: string): string {
  return `\`${selector}\` tests the class attribute, which the conversion rewrites: what it gives here, or around here, isn't compared`;
}

/** Why a rule that names no class but tests classes the conversion changes at a site leaves that site unproved. */
export function classAroundReason(selector: string, words: string[]): string {
  return `\`${selector}\` tests ${words.map((word) => `.${word}`).join(", ")}, which the conversion changes here, on an element this proof may not read on both sides: what it gives here, or around here, isn't compared`;
}

/**
 * A Module's own class, marked as its sheet's (moduleClass, a number): its name, the sheet's mark, and `~` where it's in
 * a sheet the Module imports (ElementRule.matched); never Tailwind's `@md:…`.
 */
const MODULE_CLASS = /^(.+)@m(\d+|\?)(~?)$/;

function and(a: Tri, b: Tri): Tri {
  if (a === false || b === false) return false;
  return a === true && b === true ? true : "unknown";
}

function or(values: Tri[]): Tri {
  if (values.some((value) => value === true)) return true;
  return values.every((value) => value === false) ? false : "unknown";
}

function not(value: Tri): Tri {
  return value === "unknown" ? "unknown" : !value;
}

/** An attribute selector as one simple selector: `*|` or `|` before its name is the namespace HTML's attributes have none of. */
const ATTRIBUTE = /^\[\s*(?:\*?\|(?!=))?([\w:-]+)\s*(?:([~|^$*]?=)\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^\s\]\\])+))\s*([is])?\s*)?\]$/;

function attributeMatches(op: string | undefined, actual: string, wanted: string, insensitive: boolean): boolean {
  const a = insensitive ? actual.toLowerCase() : actual;
  const w = insensitive ? wanted.toLowerCase() : wanted;
  switch (op) {
    case undefined:
      return true;
    case "=":
      return a === w;
    case "~=":
      return a.split(/\s+/).includes(w);
    case "|=":
      return a === w || a.startsWith(`${w}-`);
    case "^=":
      return w !== "" && a.startsWith(w);
    case "$=":
      return w !== "" && a.endsWith(w);
    case "*=":
      return w !== "" && a.includes(w);
    default:
      return false;
  }
}

/** What reading a selector against an element knows of it. */
type Facts = Pick<Element, "tag" | "intrinsic" | "attributes" | "spread" | "first" | "last" | "wrapped" | "shifts">;

/** JSX props React writes as an attribute of another name. */
const DOM_NAMES: Record<string, string> = {
  className: "class",
  htmlFor: "for",
  acceptCharset: "accept-charset",
  httpEquiv: "http-equiv",
  defaultValue: "value",
  defaultChecked: "checked",
  xlinkActuate: "xlink:actuate",
  xlinkArcrole: "xlink:arcrole",
  xlinkHref: "xlink:href",
  xlinkRole: "xlink:role",
  xlinkShow: "xlink:show",
  xlinkTitle: "xlink:title",
  xlinkType: "xlink:type",
  xmlBase: "xml:base",
  xmlLang: "xml:lang",
  xmlSpace: "xml:space",
  xmlnsXlink: "xmlns:xlink",
};
/** SVG's presentation attributes: React writes these props hyphenated (`strokeWidth` is `stroke-width`), on any element. */
const HYPHENATED = new Set([
  "accentHeight", "alignmentBaseline", "arabicForm", "baselineShift", "capHeight", "clipPath", "clipRule", "colorInterpolation",
  "colorInterpolationFilters", "colorProfile", "colorRendering", "dominantBaseline", "enableBackground", "fillOpacity", "fillRule",
  "floodColor", "floodOpacity", "fontFamily", "fontSize", "fontSizeAdjust", "fontStretch", "fontStyle", "fontVariant", "fontWeight",
  "glyphName", "glyphOrientationHorizontal", "glyphOrientationVertical", "horizAdvX", "horizOriginX", "imageRendering",
  "letterSpacing", "lightingColor", "markerEnd", "markerMid", "markerStart", "overlinePosition", "overlineThickness", "paintOrder",
  "pointerEvents", "renderingIntent", "shapeRendering", "stopColor", "stopOpacity", "strikethroughPosition",
  "strikethroughThickness", "strokeDasharray", "strokeDashoffset", "strokeLinecap", "strokeLinejoin", "strokeMiterlimit",
  "strokeOpacity", "strokeWidth", "textAnchor", "textDecoration", "textRendering", "underlinePosition", "underlineThickness",
  "unicodeBidi", "unicodeRange", "unitsPerEm", "vAlphabetic", "vHanging", "vIdeographic", "vMathematical", "vectorEffect",
  "vertAdvY", "vertOriginX", "vertOriginY", "wordSpacing", "writingMode", "xHeight",
]);

/**
 * Props React writes as an attribute on some elements only: `defaultValue` and `defaultChecked` on an `<input>` alone
 * (a `<textarea>`'s is its text, a `<select>`'s picks an option), and `value` on every element but a `<textarea>` or a
 * `<select>`, which take it as their state.
 */
const WRITTEN_ON: Record<string, (tag: string) => boolean> = {
  defaultValue: (tag) => tag === "input",
  defaultChecked: (tag) => tag === "input",
  value: (tag) => tag !== "textarea" && tag !== "select",
};

/** The DOM attribute React writes for a JSX prop on an element of a tag, lowercased, as an attribute selector compares an HTML one; undefined where it writes none. */
function domName(prop: string, tag: string): string | undefined {
  const writes = WRITTEN_ON[prop];
  if (writes && !writes(tag.toLowerCase())) return undefined;
  const known = DOM_NAMES[prop];
  if (known) return known;
  if (HYPHENATED.has(prop)) return prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
  return prop.toLowerCase();
}

/** What an element's JSX says of the attribute with this DOM name (lowercased): undefined where no prop sets it. */
function domAttribute(element: Facts, name: string): string | true | null | undefined {
  for (const [prop, value] of element.attributes) if (domName(prop, element.tag) === name) return value;
  return undefined;
}

/** An element the file shows, with what's around it. */
interface Around {
  element: Element;
  beside: Beside;
}

/**
 * Whether one simple selector holds for an element, by the element alone as the JSX writes it; classes undefined where the
 * side isn't known yet. A list's item of more than one compound is open here: compoundReads settles those.
 */
function simpleHolds(simple: string, element: Facts, classes: Classes | undefined): Tri {
  if (simple === "*") return true;
  if (simple === "&") return "unknown";
  if (/^[a-zA-Z]/.test(simple)) return element.intrinsic ? simple.toLowerCase() === element.tag.toLowerCase() : "unknown";
  if (simple.startsWith(".")) {
    if (!classes) return "unknown";
    const name = simple.slice(1).replace(/\\(.)/g, "$1");
    // A Module's own class: on the element where it reads that class from that sheet, never as one of its words. One
    // in a sheet the Module imports is the Module's where a bundler inlines that sheet, and on no element where one
    // scopes it on its own: both readings, so unknown wherever the first puts it there.
    const own = MODULE_CLASS.exec(name);
    if (own) {
      const either = own[3] === "~";
      if (classes.modules?.includes(`${own[1]}@m${own[2]}`)) return either ? "unknown" : true;
      return classes.open || classes.maybe?.includes(`${own[1]}@m${own[2]}`) || classes.modules?.includes(`*@m${own[2]}`) ? "unknown" : false;
    }
    if (classes.words.includes(name)) return true;
    return classes.open || classes.maybe?.includes(name) ? "unknown" : false;
  }
  if (simple.startsWith("#")) return simpleHolds(`[id="${simple.slice(1)}"]`, element, classes);
  if (simple.startsWith("[")) {
    const match = ATTRIBUTE.exec(simple);
    if (!match) return "unknown";
    const [, rawName, op, double, single, bare, flag] = match;
    const name = rawName!.toLowerCase();
    const wanted = decoded(double ?? single ?? bare ?? "");
    const insensitive = flag === "i";
    // A word of the class attribute is a class (`[class~="w"]` is `.w`); the attribute itself, which a conversion
    // rewrites, is never read: it may hold or not (testsClassAttribute).
    if (name === "class") return op === "~=" && !flag ? simpleHolds(`.${wanted.replace(/[^\w-]/g, (ch) => `\\${ch}`)}`, element, classes) : "unknown";
    if (!element.intrinsic) return "unknown";
    const value = domAttribute(element, name);
    if (value === undefined) return element.spread ? "unknown" : false;
    if (value === null) return "unknown";
    return attributeMatches(op, value === true ? "" : value, wanted, insensitive);
  }
  if (simple.startsWith(":") && !simple.startsWith("::")) {
    const name = /^:([\w-]+)/.exec(simple)?.[1]?.toLowerCase();
    if (name === "not") return not(listAlone(argumentOf(simple), element, classes));
    if (name === "is" || name === "where" || name === "matches") return listAlone(argumentOf(simple), element, classes);
    if (name === "first-child") return element.first;
    if (name === "last-child") return element.last;
    if (name === "only-child") return and(element.first, element.last);
    if (name === "root") return element.intrinsic ? element.tag.toLowerCase() === "html" : "unknown";
    // A page's stylesheet styles no shadow host.
    if (name === "host" || name === "host-context") return false;
    return "unknown";
  }
  return "unknown";
}

/** A selector list against an element by the element alone (simpleHolds): an item of more than one compound is open. */
function listAlone(list: string, element: Facts, classes: Classes | undefined): Tri {
  return or(
    splitList(list).map((item): Tri => {
      const parts = splitComplex(item);
      const simples = parts && parts.length === 1 ? splitCompound(parts[0]!.compound) : null;
      return simples ? simples.reduce<Tri>((held, simple) => and(held, simpleHolds(simple, element, classes)), true) : "unknown";
    }),
  );
}

/**
 * Whether each simple selector of a compound holds on an element. There are two readings, never mixed: by the element
 * alone as the JSX writes it (simpleHolds), and, where that leaves one open, by what the file settles whatever the page
 * does (stepHolds), which reads the elements around it too. So what turns on another element is settled only where nothing
 * the page may change has a part in it. One the second finds to hold is still open beside one only the first does: the two
 * hold together only as far as the page leaves that one as written. `restSure` says whether the selector's other compounds
 * hold by the second too.
 */
function compoundReads(simples: string[], element: Facts, classes: Classes | undefined, around?: Around, restSure = true): Tri[] {
  const written = simples.map((simple) => simpleHolds(simple, element, classes));
  if (!written.includes("unknown")) return written;
  const sure = simples.map((simple) => stepHolds(simple, element, classes, around));
  const allSure = restSure && written.every((held, index) => held !== true || sure[index] === true);
  return written.map((held, index) => (held !== "unknown" ? held : sure[index] === true && !allSure ? "unknown" : sure[index]!));
}

/**
 * A selector list against an element, by what the file settles whatever the page does: true where one item is, false where
 * every item is. An item's last compound is on the element itself (`a code` never holds on a `<p>`), and the compounds
 * before it on the elements around it (aroundHolds), each as a step (stepHolds).
 */
function listHolds(list: string, element: Facts, classes: Classes | undefined, around?: Around): Tri {
  return or(
    splitList(list).map((item): Tri => {
      const parts = splitComplex(item);
      if (!parts) return "unknown";
      const own = stepHolds(parts.at(-1)!.compound, element, classes, around);
      return own === false ? false : and(own, aroundHolds(parts, parts.length - 2, around));
    }),
  );
}

/**
 * Whether a compound holds on an element, by what the file settles whatever the page does:
 * - its tag, which nothing changes;
 * - a class, where nothing may give or take one unseen (Element.wrapped), as a script may the page's `html` or `body` one,
 *   and a component the tag it renders;
 * - whether it's the first or the last child, where nothing may come beside it or move (Element.shifts);
 * - `:is()`, `:where()` and `:not()` of those.
 * Anything else is open, a state and any other attribute, written or not: the browser sets some (`open`), a script any, and
 * React writes some otherwise than the JSX does (`aria-hidden` as "true").
 */
function stepHolds(compound: string, element: Facts, classes: Classes | undefined, around?: Around): Tri {
  const simples = splitCompound(compound);
  if (!simples) return "unknown";
  return simples.reduce<Tri>((held, simple) => {
    if (held === false) return false;
    if (/^(?:\*|[a-zA-Z][\w-]*)$/.test(simple)) return and(held, simpleHolds(simple, element, classes));
    if (simple.startsWith(".") || ATTRIBUTE.exec(simple)?.[1]?.toLowerCase() === "class") return and(held, element.wrapped || !element.intrinsic || documentLevel(element.tag) > 0 ? "unknown" : simpleHolds(simple, element, classes));
    const name = /^:([\w-]+)/.exec(simple)?.[1]?.toLowerCase();
    if (name === "not") return and(held, not(listHolds(argumentOf(simple), element, classes, around)));
    if (name === "is" || name === "where" || name === "matches") return and(held, listHolds(argumentOf(simple), element, classes, around));
    if (name === "first-child" || name === "last-child" || name === "only-child") return and(held, element.shifts ? "unknown" : simpleHolds(simple, element, classes));
    return "unknown";
  }, true);
}

/**
 * Whether the compounds up to `index` hold around an element, by the combinator after them, read on what the file
 * settles alone, so that a rule read as never holding here never does on the page:
 * - the element's parent, where its JSX is written straight in one the file shows (Beside.parentOf). A component there, or
 *   the file's root, leaves it open, so a descendant's combinator is never false for want of an ancestor: the page has
 *   more above the root. One the file shows with the ancestor named is true, whatever is above;
 * - the children written before it there. One that may not render, may render more than once, or is a component or
 *   `{children}` leaves it open: it may be the sibling named, or leave the one before it next to this one. So does a tag
 *   React may move to the head (HOISTED), and the one before it is read as well;
 * - what the page may add among them (gains, addsAfter): an input before them all or after one is a sibling nothing is known
 *   of. Where it may add anywhere, or put one of them in something else, what's right around them is open; the parent is
 *   still around them, so it still settles a descendant's combinator.
 * Each element is read as a step (stepHolds). Text between two elements isn't a sibling, as it isn't in CSS.
 */
function aroundHolds(parts: Part[], index: number, around: Around | undefined, depth = 0): Tri {
  if (index < 0) return true;
  if (!around || depth > 32) return "unknown";
  const { element, beside } = around;
  const parent = beside.parentOf(element);
  if (!parent) return "unknown";
  const holdsOn = (other: Element): Tri => {
    const at = { element: other, beside };
    const held = stepHolds(parts[index]!.compound, other, beside.classesOf(other), at);
    return held === false ? false : and(held, aroundHolds(parts, index - 1, at, depth + 1));
  };
  const { combinator } = parts[index + 1]!;
  if (combinator === " ") return or([holdsOn(parent), aroundHolds(parts, index, { element: parent, beside }, depth + 1)]);
  const kids = beside.kidsOf(parent);
  const gained = gains(parent, kids);
  if (gained === "any") return "unknown";
  if (combinator === ">") return holdsOn(parent);
  const own = kids.findIndex((kid) => "element" in kid && kid.element === element);
  const self = kids[own];
  if (!self || !("element" in self) || self.repeated) return "unknown";
  const added: Kid = { unknown: "what the page adds" };
  const before = [...(gained ? [added] : []), ...kids.slice(0, own).flatMap((kid) => (addsAfter(kid) ? [kid, added] : [kid]))].reverse();
  // The one next to it is the nearest that stays where it's written, or one nearer that may.
  const stays = before.findIndex((kid) => !moves(kid));
  const read = combinator === "~" || stays < 0 ? before : before.slice(0, stays + 1);
  const open = combinator === "+" && before[0] !== undefined && moves(before[0]);
  return or(
    read.map((kid): Tri => {
      const held = "element" in kid && !kid.dynamic && !kid.repeated && kid.element.closed ? holdsOn(kid.element) : "unknown";
      return held !== false && (open || moves(kid)) ? "unknown" : held;
    }),
  );
}

function splitList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]!;
    if (quote) {
      current += ch;
      if (ch === "\\") current += list[++i] ?? "";
      else if (ch === quote) quote = "";
      continue;
    }
    // An escaped comma or bracket (`.a\,b`, `.x\(`) is part of a name.
    if (ch === "\\") {
      current += ch + (list[++i] ?? "");
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      out.push(current.trim());
      current = "";
    } else current += ch;
  }
  out.push(current.trim());
  return out.filter(Boolean);
}

/** A compound on an element: false where it can't hold, else the parts that may or may not, as conditions. */
function compoundOn(simples: string[], element: Facts, classes: Classes | undefined, around?: Around): { pseudo: string; open: string[] } | false {
  const open: string[] = [];
  let pseudo = "";
  const reads = compoundReads(simples, element, classes, around);
  for (const [index, simple] of simples.entries()) {
    if (isPseudoElement(simple) || pseudo) {
      pseudo += simple;
      continue;
    }
    const held = reads[index]!;
    if (held === false) return false;
    if (held === "unknown") open.push(simple);
  }
  return { pseudo, open };
}

// Rules that name no class: `h1`, `[data-open]`, `*`, `article p`, `:where(h1)`, and `:is(h1, .title)`, which names one
// only as an alternative. Each styles whatever element it matches, so it ranks on each element of the file it lands
// on, against that element's own rules and every rule reaching it. A part of its selector the file shows but can't
// settle (an attribute an expression sets, a state) is a condition the element is compared in both ways, as a
// variant's is. A part only the page around the file can settle (an ancestor or a sibling outside it, the tag of an
// element the file doesn't show) is compared over the rest, and said where it changes what wins, as what a rule
// reaches that the file can't show is.

/** A rule that names no class as one side's document holds it: its order there, and its selector's weight. */
export interface PlacedRule extends ElementRule {
  weight: number;
}

/** Where a site's classes land: an element the file shows, and whether on it itself (a tag's className) or somewhere it renders. */
export interface Place {
  element: Element;
  exact: boolean;
}

/** An element the file doesn't show (what a component renders, or wherever a class string lands): nothing is known of it. */
const UNSHOWN: Facts = { tag: "", intrinsic: false, attributes: new Map(), spread: true, first: "unknown", last: "unknown", wrapped: true, shifts: true };

/** Pseudo-elements written with one colon, as CSS 2 wrote them. */
const LEGACY_PSEUDO = /^:(?:before|after|first-line|first-letter)$/i;

/** A pseudo-element as it reads with two colons. */
const asPseudo = (simple: string) => (LEGACY_PSEUDO.test(simple) ? `:${simple}` : simple);

/** A pseudo-class the page sets as the person uses it, not by where the element is: a condition wherever the element is. */
const RUNTIME = /^:(?!(?:root|scope|empty|first-child|last-child|only-child|first-of-type|last-of-type|only-of-type)$)[\w-]+$/i;

const parsedSelectors = new Map<string, Part[] | null>();

/** A selector's compounds, `:global(…)` read as what it holds, and a whole `:is(…)` or `:where(…)` as the selector in it. */
function partsOf(selector: string): Part[] | null {
  const cached = parsedSelectors.get(selector);
  if (cached !== undefined) return cached;
  let parts = splitComplex(globalsUnwrapped(selector));
  for (let guard = 0; parts && parts.length === 1 && guard < 8; guard++) {
    const simples = splitCompound(parts[0]!.compound);
    if (!simples || simples.length !== 1 || !/^:(?:is|where|matches)\(/i.test(simples[0]!)) break;
    const inner = argumentOf(simples[0]!);
    const read = topLevelCommas(inner) ? null : splitComplex(inner);
    if (!read || read.length === 1) break;
    parts = read;
  }
  parsedSelectors.set(selector, parts);
  return parts;
}

/** 1 for a compound that is the page's root (`html`, `:root`), 2 for its `body`, 0 for anything else. */
function documentLevel(compound: string): number {
  const simples = splitCompound(compound);
  if (!simples || simples.length !== 1) return 0;
  const simple = simples[0]!.toLowerCase();
  if (simple === "html" || simple === ":root") return 1;
  if (simple === "body") return 2;
  const inner = /^:(?:is|where)\(/.test(simple) ? argumentOf(simple).trim() : "";
  return inner && !topLevelCommas(inner) ? documentLevel(inner) : 0;
}

/** Whether compounds are the page's `html` and its `body`, in that order, as every page has them around what it renders. */
function rootChain(parts: Part[]): boolean {
  let level = 0;
  for (const part of parts) {
    const next = documentLevel(part.compound);
    if (next <= level) return false;
    if (part.combinator === "+" || part.combinator === "~" || (part.combinator === ">" && !(level === 1 && next === 2))) return false;
    level = next;
  }
  return true;
}

/** True where every case says so, false where every one does, else unknown. */
function agree(values: Tri[]): Tri {
  if (values.every((value) => value === true)) return true;
  return values.every((value) => value === false) ? false : "unknown";
}

/** Whether a compound holds on an element the file shows above another: its classes aside, unknown there. */
function compoundAbove(part: Part, element: Element): Tri {
  const simples = splitCompound(part.compound);
  if (!simples) return "unknown";
  const held = compoundOn(simples, element, undefined);
  if (held === false || held.pseudo) return false;
  return held.open.length === 0 ? true : "unknown";
}

/**
 * Whether the compounds up to `index` hold above or beside an element, by the combinator after them. What the file
 * shows is read, up through the elements it sits in. Past it, every element sits inside the page's `html` and its
 * `body`; anything else there, and a sibling, is what the file can't say: `found.outside` notes it.
 */
function holdsAbove(parts: Part[], index: number, from: Place | undefined, parents: Map<Element, Element[]>, found: { outside: boolean }, depth = 0): Tri {
  if (index < 0) return true;
  const combinator = parts[index + 1]!.combinator;
  const outside = (): Tri => {
    found.outside = true;
    return "unknown";
  };
  if (combinator === "+" || combinator === "~" || depth > 32) return outside();
  const beyond = (): Tri => (combinator === " " && rootChain(parts.slice(0, index + 1)) ? true : outside());
  if (!from) return beyond();
  const { element, exact } = from;
  // The page's root has nothing above it, and its body only the root.
  const level = exact && element.intrinsic ? documentLevel(element.tag) : 0;
  if (level === 1) return false;
  if (level === 2) return index === 0 && documentLevel(parts[0]!.compound) === 1;
  // Classes that land somewhere a component renders may have its own elements around them: their parent can't be told.
  if (combinator === ">" && !exact) return outside();
  const ups = parents.get(element) ?? [];
  if (ups.length === 0) return beyond();
  const placed = agree(
    ups.map((parent): Tri => {
      const up: Place = { element: parent, exact: true };
      const here = compoundAbove(parts[index]!, parent);
      const matched = here === false ? false : and(here, holdsAbove(parts, index - 1, up, parents, found, depth + 1));
      return combinator === ">" ? matched : or([matched, holdsAbove(parts, index, up, parents, found, depth + 1)]);
    }),
  );
  return exact || placed === true ? placed : outside();
}

/**
 * Where a rule that names no class lands on an element, and what must hold for it; false where it can't. A part of its
 * own compound the file can't settle is a state; the parts above the element, where the file shows them but can't
 * settle them, are one state, `:is(<above> *)`, as an `<ancestor> &` rule's are. What only the page around the file
 * could settle, or a selector this can't read, is said in `uncertain`. `classes` are the element's own, on one side;
 * every other element's are those `beside` gives, in a list of its own compound's (`:not(.x *)`), and unknown elsewhere;
 * the class attribute itself is never read (testsClassAttribute).
 */
export function landOn(selector: string, place: Place | undefined, classes: Classes | undefined, parents: Map<Element, Element[]>, beside?: Beside): RuleLanding | false {
  const parts = partsOf(selector);
  const last = parts?.at(-1);
  const simples = last && splitCompound(last.compound);
  if (!parts || !last || !simples) return { pseudo: "", states: [], uncertain: "this proof can't read its selector" };
  const shown = place !== undefined && place.exact && place.element.intrinsic;
  const facts: Facts = shown && place ? place.element : UNSHOWN;
  const around = shown && place && beside ? { element: place.element, beside } : undefined;
  const states: string[] = [];
  const why: string[] = [];
  const found = { outside: false };
  let pseudo = "";
  let unshown = false;
  const own = simples.map(asPseudo);
  const above = parts.length > 1 ? holdsAbove(parts, parts.length - 2, place, parents, found) : true;
  const aboveSure = parts.length === 1 || above !== true || aroundHolds(parts, parts.length - 2, around) === true;
  const reads = compoundReads(own, facts, classes, around, aboveSure);
  for (const [index, simple] of own.entries()) {
    if (isPseudoElement(simple) || pseudo) {
      pseudo += simple;
      continue;
    }
    const held = reads[index]!;
    if (held === false) return false;
    if (held === true) continue;
    if (shown || RUNTIME.test(simple)) states.push(simple);
    else unshown = true;
  }
  if (unshown) why.push("this file doesn't show what element that is");
  if (above === false) return false;
  if (above === "unknown" && found.outside) why.push("what's around it is outside this file");
  else if (above === "unknown") {
    const before = joinParts(parts.slice(0, -1));
    states.push(last.combinator === " " ? `:is(${before} *)` : `:is(${before} ${last.combinator} *)`);
  }
  return { pseudo, states, ...(why.length > 0 ? { uncertain: why.join(", and ") } : {}) };
}

/** Where a rule that names no class lands on an element (landOn): its box, its states, and why only the page around says, where that's so. */
export interface RuleLanding {
  pseudo: string;
  states: string[];
  uncertain?: string;
}

/**
 * A rule that names no class, with its twin where the other side loads it too (the same selector, conditions, layer
 * and declarations): read once per proof.
 */
export interface RulePair {
  old?: PlacedRule;
  new?: PlacedRule;
  selector: string;
  /** The longhands its declarations set. */
  longhands: Set<string>;
  /** Where it lands turns on the element's classes: it selects on the class attribute, or names a class as an alternative. */
  byClass: boolean;
}

/** A rule that names no class, its selector as the proof matches it (ElementRule.matched). */
export const matchedOf = (rule: ElementRule): string => rule.matched ?? rule.selector;

/** Each side's rules that name no class, each paired with its twin in order; one only a side loads stands alone. */
export function pairRules(old: PlacedRule[], next: PlacedRule[]): RulePair[] {
  const key = (rule: ElementRule) => JSON.stringify([matchedOf(rule), rule.at, rule.layer ?? null, rule.decls, rule.unread ?? null]);
  const twins = new Map<string, PlacedRule[]>();
  for (const rule of next) {
    const list = twins.get(key(rule));
    if (list) list.push(rule);
    else twins.set(key(rule), [rule]);
  }
  const pair = (before: PlacedRule | undefined, after: PlacedRule | undefined): RulePair => {
    const rule = (before ?? after)!;
    return {
      ...(before ? { old: before } : {}),
      ...(after ? { new: after } : {}),
      selector: rule.selector,
      longhands: new Set(rule.decls.flatMap((decl) => longhandsOf(decl.prop))),
      byClass: /class|\./i.test(rule.selector),
    };
  };
  const out: RulePair[] = [];
  for (const rule of old) out.push(pair(rule, twins.get(key(rule))?.shift()));
  for (const rest of twins.values()) for (const rule of rest) out.push(pair(undefined, rule));
  return out;
}

/** Why a rule that names no class, with an at-rule this reader doesn't read in or around it, leaves an element unproved. */
export function unreadReason(rule: ElementRule, element = "the element"): string {
  return `${rule.unread} isn't read here, so what \`${rule.selector}\` gives ${element} can't be compared`;
}

/** A rule that names no class as it lands on one side: the entry it ranks as, its box, whether it counts itself, and why only the page around says, where that's so. */
export interface Landed {
  pair: RulePair;
  entry: Entry;
  box: string;
  counts: boolean;
  uncertain?: string;
}

const sameLanding = (a: RuleLanding, b: RuleLanding) =>
  a.pseudo === b.pseudo &&
  a.uncertain === b.uncertain &&
  a.states.length === b.states.length &&
  a.states.every((state, index) => state === b.states[index]);

type Setters = Map<string, { entry: Entry; decl: Decl }[]>;

/**
 * The rules that name no class to rank on an element, each landed first on each side (`land`). A twin that lands
 * otherwise on the two sides (on one alone, on another box, in other states, or only as the page says on one) counts.
 * One that lands alike counts where it fares otherwise against the element's own rules on its box. For each longhand it
 * sets: it loses on a side where something setting it there outranks it and holds wherever it does, wins where nothing
 * does, and otherwise loses in the conditions of what does. It counts where that differs between the sides; where it
 * wins on both and sets a custom property the element's rules read; or where one side leaves the longhand unset, the
 * other's rules outrank it, and it gives otherwise than the comparison reads an unset longhand there (`reading`: the
 * project's base layer, the reset), or the comparison reads nothing there. Every other rule landed for certain alike
 * that sets a longhand a counted one sets on its box is kept too, as it may outrank that one there. A rule left out
 * gives both sides the same wherever it wins and nothing where it loses: leaving it out can never hide a difference, and
 * can show one the page doesn't where it would win over rules that differ.
 */
export function rankOn(
  pairs: RulePair[],
  land: (side: "old" | "new", rule: PlacedRule, pair: RulePair) => RuleLanding | false,
  entryOf: (rule: PlacedRule, landing: RuleLanding) => Entry,
  others: (side: "old" | "new", box: string) => Entry[],
  layers: LayerOrder | undefined,
  reading: (longhand: string, box: string) => string | undefined,
): { old: Landed[]; new: Landed[] } {
  const boxes = new Map<string, { old: Setters; new: Setters; reads: Set<string> }>();
  /** The element's own rules on a box, per longhand they set, and the custom properties they read: read once per box. */
  const on = (box: string) => {
    let found = boxes.get(box);
    if (!found) {
      const reads = new Set<string>();
      const index = (entries: Entry[]): Setters => {
        const out: Setters = new Map();
        for (const entry of entries) {
          for (const decl of entry.decls) {
            for (const match of decl.value.matchAll(/var\(\s*(--[\w-]+)/g)) reads.add(match[1]!);
            for (const longhand of longhandsOf(decl.prop)) {
              const list = out.get(longhand);
              if (list) list.push({ entry, decl });
              else out.set(longhand, [{ entry, decl }]);
            }
          }
        }
        return out;
      };
      found = { old: index(others("old", box)), new: index(others("new", box)), reads };
      boxes.set(box, found);
    }
    return found;
  };
  /** How a rule fares for one longhand on one side: "unset" where nothing there sets it, "wins", "loses", or the conditions it loses in. */
  const fares = (setters: Setters, entry: Entry, decl: Decl, longhand: string): string => {
    const all = setters.get(longhand);
    if (!all) return "unset";
    const over = all.filter((setter) => outranks(setter, { entry, decl }, layers));
    if (over.length === 0) return "wins";
    if (over.some((setter) => holdsIn(setter.entry, entry))) return "loses";
    return JSON.stringify([...new Set(over.map((setter) => conditionKey(setter.entry)))].sort());
  };
  /**
   * Whether a declaration gives a longhand of a box otherwise than the comparison reads it where nothing sets it
   * (`reading`): so wherever it reads nothing, or the declaration can't be read for that longhand alone.
   */
  const unlike = (decl: Decl, longhand: string, box: string): boolean => {
    const fallback = reading(longhand, box);
    if (fallback === undefined) return true;
    const parts = expand(canonical(decl.prop), decl.value).filter(([prop]) => longhandsOf(prop).includes(longhand));
    const value = parts.length === 1 && longhandsOf(parts[0]![0]).length === 1 ? parts[0]![1] : undefined;
    return value === undefined || (value !== fallback && comparable(value) !== comparable(fallback));
  };
  const free = (status: string) => status === "unset" || status === "wins";
  const counts = (rule: PlacedRule, before: Landed, after: Landed) => {
    const box = on(before.box);
    return rule.decls.some((decl) =>
      longhandsOf(decl.prop).some((longhand) => {
        const x = fares(box.old, before.entry, decl, longhand);
        const y = fares(box.new, after.entry, decl, longhand);
        if (free(x) && free(y)) return longhand.startsWith("--") && box.reads.has(longhand);
        if (x === "unset" || y === "unset") return unlike(decl, longhand, before.box);
        return x !== y;
      }),
    );
  };
  const out = { old: [] as Landed[], new: [] as Landed[] };
  /** Per box, the longhands a counted rule sets there. */
  const wanted = new Map<string, Set<string>>();
  const want = (box: string, longhands: Set<string>) => {
    let set = wanted.get(box);
    if (!set) wanted.set(box, (set = new Set()));
    for (const longhand of longhands) set.add(longhand);
  };
  const alike: { old: Landed; new: Landed }[] = [];
  for (const pair of pairs) {
    if ((pair.old ?? pair.new)!.unread) continue;
    const before = pair.old ? land("old", pair.old, pair) : false;
    const after = pair.new ? land("new", pair.new, pair) : false;
    if (!before && !after) continue;
    const landed = (rule: PlacedRule, at: RuleLanding): Landed => ({ pair, entry: entryOf(rule, at), box: at.pseudo, counts: true, ...(at.uncertain ? { uncertain: at.uncertain } : {}) });
    const o = before ? landed(pair.old!, before) : undefined;
    const n = after ? landed(pair.new!, after) : undefined;
    if (o && n && before && after && sameLanding(before, after) && !counts(pair.old!, o, n)) {
      if (!o.uncertain) alike.push({ old: { ...o, counts: false }, new: { ...n, counts: false } });
      continue;
    }
    if (o) {
      out.old.push(o);
      want(o.box, pair.longhands);
    }
    if (n) {
      out.new.push(n);
      want(n.box, pair.longhands);
    }
  }
  for (const row of alike) {
    const set = wanted.get(row.old.box);
    if (!set || ![...row.old.pair.longhands].some((longhand) => set.has(longhand))) continue;
    out.old.push(row.old);
    out.new.push(row.new);
  }
  return out;
}

/** A difference by what changes, its condition aside: one a comparison already shows, under another condition too. */
const changeKey = (row: Difference) => JSON.stringify([row.theme, row.subject, row.prop, row.before, row.after]);

/**
 * A comparison with the ranked rules (rankOn): those landed for certain, or in a state, in it. Those that land only where
 * the page around the file says are compared over those, as few at once as keep them apart: rules that set no longhand
 * in common, and no custom property, share one comparison. Each is returned with the properties it sets where what wins
 * changes past what the comparison without them shows.
 */
export function compareRanked(
  run: (oldExtra: Entry[], newExtra: Entry[]) => Comparison,
  landed: { old: Landed[]; new: Landed[] },
): { result: Comparison; uncertain: { selector: string; why: string; props: string[] }[] } {
  const base = { old: [] as Entry[], new: [] as Entry[] };
  const rows = new Map<RulePair, { why: string; old: Entry[]; new: Entry[] }>();
  for (const side of ["old", "new"] as const) {
    for (const item of landed[side]) {
      if (!item.uncertain) {
        base[side].push(item.entry);
        continue;
      }
      let row = rows.get(item.pair);
      if (!row) rows.set(item.pair, (row = { why: item.uncertain, old: [], new: [] }));
      row[side].push(item.entry);
    }
  }
  const result = run(base.old, base.new);
  if (rows.size === 0) return { result, uncertain: [] };
  const known = new Set(result.differences.map(changeKey));
  const custom = (longhands: Set<string>) => [...longhands].some((longhand) => longhand.startsWith("--"));
  const groups: { pairs: RulePair[]; longhands: Set<string> }[] = [];
  for (const pair of rows.keys()) {
    const group = custom(pair.longhands) ? undefined : groups.find((each) => !custom(each.longhands) && ![...pair.longhands].some((longhand) => each.longhands.has(longhand)));
    if (!group) groups.push({ pairs: [pair], longhands: new Set(pair.longhands) });
    else {
      group.pairs.push(pair);
      for (const longhand of pair.longhands) group.longhands.add(longhand);
    }
  }
  const uncertain: { selector: string; why: string; props: string[] }[] = [];
  for (const group of groups) {
    const extra = { old: [...base.old], new: [...base.new] };
    for (const pair of group.pairs) {
      extra.old.push(...rows.get(pair)!.old);
      extra.new.push(...rows.get(pair)!.new);
    }
    const changes = run(extra.old, extra.new).differences.filter((difference) => !known.has(changeKey(difference)));
    for (const pair of group.pairs) {
      const props = [...new Set(changes.filter((difference) => longhandsOf(difference.prop).some((longhand) => pair.longhands.has(longhand))).map((difference) => difference.prop))];
      if (props.length > 0) uncertain.push({ selector: pair.selector, why: rows.get(pair)!.why, props });
    }
  }
  return { result, uncertain };
}

/** Why a rule that names no class, which lands only where the page around the file says, leaves an element unproved. */
export function uncertainReason(row: { selector: string; why: string; props: string[] }, element = "the element"): string {
  return `\`${row.selector}\` may style ${element}, and ${row.why}: where it does, what wins there changes (${row.props.join(", ")})`;
}

// Following a rule from the element with the class.

/** An element a rule reaches: what must hold on the way, as conditions, and its own compound. */
interface Landing {
  element: Element;
  /** Conditions on the way there (an element between, or an element the file renders inside a component). */
  path: string[];
  simples: string[];
}

const labelOf = (element: Element) => `<${element.tag} L${element.line}>`;

/**
 * Where a rule's steps lead from an element: the elements the file shows, and what it can't (a component,
 * `{children}`, a spread). Every element it might reach is in the list: one it might not reach is compared
 * both ways, under a condition.
 */
function follow(
  from: Element,
  hops: Part[],
  kidsOf: (element: Element) => Kid[],
  parents: Map<Element, Element[]>,
  beside: Beside,
  /** A component whose root takes the caller's className and renders the caller's children, and nothing else. */
  straight: (element: Element) => boolean = () => false,
): { landings: Landing[]; unknown: Map<string, Element[]> } {
  const landings: Landing[] = [];
  /** What it reaches that the file can't show, with the component elements behind each. */
  const unknown = new Map<string, Element[]>();
  const note = (what: string, component?: Element) => unknown.set(what, [...(unknown.get(what) ?? []), ...(component ? [component] : [])]);
  const step = (at: Element, index: number, path: string[]) => {
    const hop = hops[index]!;
    const simples = splitCompound(hop.compound);
    if (!simples) {
      note(`what \`${hop.compound}\` names`);
      return;
    }
    const lastHop = index === hops.length - 1;
    const candidates: { element: Element; path: string[] }[] = [];
    // A component's JSX children are rendered inside it, if at all: as if reached, under a condition.
    const inside = (element: Element) => (element.closed || (element === from && straight(element)) ? [] : [`inside ${labelOf(element)}`]);
    if (hop.combinator === ">" || hop.combinator === " ") {
      if (!at.closed && !(at === from && index === 0 && straight(at))) note(`what <${at.tag}> renders`, at);
      const visit = (holder: Element, extra: string[], deep: boolean) => {
        for (const kid of kidsOf(holder)) {
          if ("unknown" in kid) {
            note(kid.unknown, kid.component);
            continue;
          }
          const element = kid.element;
          if (element.closed) candidates.push({ element, path: [...extra, ...inside(holder)] });
          else note(`<${element.tag}>`, element);
          if (deep) visit(element, [...extra, ...inside(holder)], true);
        }
      };
      visit(at, path, hop.combinator === " ");
    } else {
      const above = parents.get(at) ?? [];
      if (above.length === 0) note("its siblings, outside what this file shows");
      for (const parent of above) {
        const kids = kidsOf(parent);
        const index = kids.findIndex((kid) => "element" in kid && kid.element === at);
        const here = kids[index];
        if (index < 0 || (here && "element" in here && here.repeated)) {
          note("its siblings, outside what this file shows");
          continue;
        }
        // `+` reaches the next element only: one past a sibling that may not render, or past what the file can't
        // show, is reached only where that renders nothing, a condition of its own.
        const absent: string[] = [];
        for (const kid of kids.slice(index + 1)) {
          if ("unknown" in kid) note(kid.unknown, kid.component);
          else if (kid.element.closed) candidates.push({ element: kid.element, path: [...path, ...absent] });
          else note(`<${kid.element.tag}>`, kid.element);
          if (hop.combinator !== "+") continue;
          if ("element" in kid && !kid.dynamic && kid.element.closed) break;
          absent.push("element" in kid ? `no ${labelOf(kid.element)} before it` : `nothing from ${kid.unknown} before it`);
        }
      }
    }
    for (const { element, path: way } of candidates) {
      const held = compoundOn(simples, element, undefined, { element, beside });
      if (lastHop) {
        if (held !== false) landings.push({ element, path: way, simples });
        continue;
      }
      if (held === false) continue;
      if (held.pseudo) continue;
      step(element, index + 1, [...way, ...held.open.map((simple) => `${labelOf(element)}${simple}`)]);
    }
  };
  step(from, 0, []);
  return { landings, unknown };
}

// Comparing an element with every rule that lands on it.

const SOURCE = Symbol("source");
const HELD = Symbol("held");
/** The source the rules that name no class rank as, on a reached element. */
const ELEMENT = "rules that name no class";
/** On a Tailwind rule: object spreads carry it through every copy. */
const UTILITY = Symbol("utility");
type Tagged = Entry & { [SOURCE]?: string; [HELD]?: boolean; [UTILITY]?: boolean; [IMPORTED]?: true };

/**
 * Every rule on a reached element is read as one box, whatever selector it came by: its weight goes in
 * its order (weight first, then where it stands), so the cascade ranks it as written.
 */
const BOX = ":where(*)";
const WEIGHT = 1e9;
const SHIFT = 5e8;

function boxed(entry: Entry, weight: number, pseudo: string, at: string[], states: string[], source: string, held: boolean): Tagged {
  const out: Tagged = {
    at,
    states,
    subject: `${BOX}${pseudo}`,
    decls: entry.decls,
    order: weight * WEIGHT + entry.order + SHIFT,
    ...(entry.layer ? { layer: entry.layer } : {}),
    [SOURCE]: source,
    [HELD]: held,
  };
  // From a sheet a Module imports: both bundlers' readings are compared (isImported).
  if (isImported(entry)) out[IMPORTED] = true;
  return out;
}

/** Each list's Tailwind classes ranked together, as one stylesheet holds them, where it writes them (utilitiesOrder). */
function jointUtilities(context: VerifyContext, lists: string[][]): Entry[][] {
  const { oracle } = context;
  const all = [...new Set(lists.flat())];
  const start = new Map<string, number>();
  let n = utilitiesOrder(context);
  for (const token of oracle.sorted(all)) {
    start.set(token, n);
    n += oracle.classCss(token)?.entries.length ?? 0;
  }
  return lists.map((list) =>
    oracle.sorted([...new Set(list)]).flatMap((token) =>
      (oracle.classCss(token)?.entries ?? []).map((entry, index): Tagged => ({ ...entry, order: start.get(token)! + index, layer: UTILITIES, [UTILITY]: true })),
    ),
  );
}

/** A value no declaration can have: a held utility's declaration invalid at computed-value time. */
const INVALID = "invalid-at-computed-value-time";

/**
 * A utility the conversion left as it was, on the new side, valued as the old side values it: its
 * compositions from what wins on this element now, then the old theme. Otherwise a held `space-y-4` would
 * read `var(--spacing)` where the old side read 1rem.
 */
function asBefore(prop: string, raw: string, compositions: Map<string, string>, context: VerifyContext, theme: Theme): string {
  if (isComposition(prop, context.oracle)) return raw;
  let invalid = false;
  const composed = mapVars(raw, (name, fallback) => {
    if (!isComposition(name, context.oracle)) return null;
    const set = compositions.get(name);
    if (set !== undefined) return set;
    if (fallback !== undefined) return fallback;
    const initial = context.oracle.initial(name);
    if (initial !== undefined) return initial;
    invalid = true;
    return "";
  });
  if (invalid) return INVALID;
  let settled = settle(prop, tidy(composed));
  for (const row of context.config.ledger ?? []) {
    if (!row.within || !matchesProp(row.prop, prop)) continue;
    for (const from of row.from) settled = settled.replaceAll(from, row.to);
  }
  const table = context.oldTables[theme];
  const resolved = mapVars(settled, (name, fallback) =>
    context.own?.has(name) ? null : (table.get(name) ?? context.tables[theme].get(name) ?? context.oracle.theme(name) ?? fallback ?? null),
  );
  return settle(prop, resolved);
}

/**
 * The new side's values in a condition, a held utility's as the old side reads it. A box is then compared as
 * verify compares an element (compareEntries), per longhand.
 */
function newSideValues(entries: Entry[], when: Condition, context: VerifyContext, theme: Theme): Map<string, string> {
  const compositions = new Map<string, string>();
  for (const [prop, winner] of cascadeWinners(entries, when, context.layers)) if (isComposition(prop, context.oracle)) compositions.set(prop, winner.value);
  const valued = entries.map((entry) =>
    (entry as Tagged)[HELD] ? { ...entry, decls: entry.decls.map((decl) => ({ ...decl, value: asBefore(decl.prop, decl.value, compositions, context, theme) })) } : entry,
  );
  const out = newValues(valued, when, context, theme);
  // A composition's own inputs are not compared, as on the old side (resolveCompositions).
  for (const [prop, value] of out) if (value.includes(INVALID) || isComposition(prop, context.oracle)) out.delete(prop);
  return out;
}

/** The custom properties a value names. */
const customIn = (value: string) => [...value.matchAll(/--[^\s,()]+/g)].map((match) => match[0]);

/**
 * A box's rules on both sides, apart by what they decide: two declarations go together where they set a longhand in
 * common, or one reads a custom property the other sets, and so on through each. What a longhand comes to turns only on
 * the declarations that set it and on what those read, so each part compared alone gives its longhands what the whole box
 * does, in every condition, and no condition of a rule that has nothing to do with them.
 */
function partsApart(old: Entry[], next: Entry[]): { old: Entry[]; new: Entry[] }[] {
  const up = new Map<string, string>();
  const root = (name: string): string => {
    let at = name;
    for (let above = up.get(at); above !== undefined; above = up.get(at)) at = above;
    return at;
  };
  const join = (a: string, b: string) => {
    const x = root(a);
    const y = root(b);
    if (x !== y) up.set(x, y);
  };
  // A prefix the build adds goes with its twin, which stands in for it (withoutBuildTwins).
  const plain = (entries: Entry[]) => entries.map((entry) => ({ ...entry, decls: withoutBuildTwins(entry.decls) }));
  const sides = { old: plain(old), new: plain(next) };
  const decls = [...sides.old, ...sides.new].flatMap((entry) => entry.decls);
  const set = new Set(decls.flatMap((decl) => longhandsOf(decl.prop)));
  for (const decl of decls) {
    const [first, ...rest] = longhandsOf(decl.prop);
    for (const name of [...rest, ...customIn(decl.value).filter((custom) => set.has(custom))]) join(first!, name);
  }
  const out = new Map<string, { old: Entry[]; new: Entry[] }>();
  for (const side of ["old", "new"] as const) {
    for (const entry of sides[side]) {
      const parts = new Map<string, Decl[]>();
      for (const decl of entry.decls) {
        const key = root(longhandsOf(decl.prop)[0]!);
        parts.set(key, [...(parts.get(key) ?? []), decl]);
      }
      for (const [key, own] of parts) {
        const part = out.get(key) ?? { old: [], new: [] };
        part[side].push({ ...entry, decls: own });
        out.set(key, part);
      }
    }
  }
  return [...out.values()];
}

/**
 * Whether two sides give a box the same in every condition there is, however many: their declarations, ranked as the
 * cascade ranks them, are the same ones, each under the same condition and of the same value as compared. Whichever hold,
 * the highest that does is then the same on both sides. One that another above it covers, holding wherever it does, never
 * wins and is left out. A value worked out from a composition turns on what else holds, so it's never read here.
 */
function sameInAll(old: Entry[], next: Entry[], context: VerifyContext, baselineAt: number): boolean {
  const { layers } = context;
  const subject = (old[0] ?? next[0])?.subject ?? "";
  const ranked = (entries: Entry[]) => {
    const items = onBaseline(subject, entries, context.config.baseline, baselineAt).flatMap((entry) =>
      withoutBuildTwins(entry.decls).flatMap((decl) => expand(canonical(decl.prop), decl.value).map(([prop, value]) => ({ entry, decl: { ...decl, prop, value } }))),
    );
    items.sort((a, b) => (outranks(a, b, layers) ? 1 : outranks(b, a, layers) ? -1 : 0));
    const covers = (over: string, under: string) => {
      const sets = longhandsOf(over);
      return longhandsOf(under).every((longhand) => sets.includes(longhand));
    };
    return items.filter((item, index) => !items.slice(index + 1).some((over) => covers(over.decl.prop, item.decl.prop) && holdsIn(over.entry, item.entry)));
  };
  const x = ranked(old);
  const y = ranked(next);
  if (x.length !== y.length) return false;
  const composed = (decl: Decl) => [decl.prop, ...customIn(decl.value)].some((name) => isComposition(name, context.oracle));
  if ([...x, ...y].some((item) => composed(item.decl))) return false;
  const under = (entry: Entry) => conditionKey({ at: entry.at, states: entry.states.map(globalsUnwrapped) });
  // Each value alone on its box, as the comparison reads it: with no base layer beneath, which could stand in for it.
  const { baseline: _, ...config } = context.config;
  const alone = { ...context, config };
  const one = (item: { entry: Entry; decl: Decl }): Entry[] => [{ ...item.entry, at: [], states: [], decls: [item.decl] }];
  return x.every((a, index) => {
    const b = y[index]!;
    if (a.decl.prop !== b.decl.prop || Boolean(a.decl.important) !== Boolean(b.decl.important) || under(a.entry) !== under(b.entry)) return false;
    const read = compareEntries(one(a), one(b), alone, { line: 0, classes: "" }, newSideValues, 0);
    return read.differences.length === 0 && read.ledger.size === 0 && read.unproved.length === 0;
  });
}

/**
 * Two sides of a box compared (compareEntries) part by part (partsApart), each in the conditions of its own rules. One both
 * sides give alike in every condition (sameInAll) needs none worked out, so it's never cut short; any other with more
 * conditions than are combined is, and says so (Comparison.cut).
 */
function compareApart(old: Entry[], next: Entry[], context: VerifyContext, where: { line: number; classes: string }, baselineAt: number): Comparison {
  const out: Comparison = { differences: [], ledger: new Map(), cut: [], unproved: [], conditions: new Map() };
  for (const part of partsApart(old, next)) {
    if (sameInAll(part.old, part.new, context, baselineAt)) continue;
    const one = compareEntries(part.old, part.new, context, where, newSideValues, baselineAt);
    out.differences.push(...one.differences);
    for (const [id, count] of one.ledger) out.ledger.set(id, (out.ledger.get(id) ?? 0) + count);
    out.cut.push(...one.cut);
    out.unproved.push(...one.unproved);
    for (const [text, when] of one.conditions) out.conditions.set(text, when);
  }
  return out;
}

/**
 * Each change once, for its least condition: a difference is left out where another gives the same element the same
 * property's same change, in the same theme, wherever this one's condition holds. One whose values differ is another
 * change, and stays; so does one whose condition only overlaps. No change is lost: the one that says it holds there too.
 */
function leastConditions(rows: { difference: Difference; when: Condition }[]): Difference[] {
  const alike = new Map<string, { difference: Difference; when: Condition }[]>();
  for (const row of rows) alike.set(changeKey(row.difference), [...(alike.get(changeKey(row.difference)) ?? []), row]);
  return rows
    .filter((row) => {
      const same = alike.get(changeKey(row.difference))!;
      const at = same.indexOf(row);
      return !same.some((other, index) => index !== at && holdsIn(other.when, row.when) && (index < at || !holdsIn(row.when, other.when)));
    })
    .map((row) => row.difference);
}

/** The properties a rule sets, as written, compositions aside. */
function propsOf(entries: Entry[]): string[] {
  return [...new Set(entries.flatMap((entry) => entry.decls.map((decl) => decl.prop)).filter((prop) => !prop.startsWith("--")))];
}

/** Whether two sources set a longhand in common, or one feeds the other a composition. */
function touch(a: Entry[], b: Entry[]): boolean {
  const longhands = (entries: Entry[]) => new Set(entries.flatMap((entry) => entry.decls.flatMap((decl) => longhandsOf(decl.prop))));
  const x = longhands(a);
  const y = longhands(b);
  for (const p of x) if (y.has(p)) return true;
  // A custom property one sets on the element, that the other's values read there.
  const reads = (entries: Entry[]) => new Set(entries.flatMap((entry) => entry.decls.flatMap((decl) => [...decl.value.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]!))));
  const feeds = (written: Set<string>, read: Set<string>) => [...written].some((prop) => prop.startsWith("--") && read.has(prop));
  return feeds(x, reads(b)) || feeds(y, reads(a));
}

/** Each combination of several sites at once, up to the cap; null past it. */
function product(counts: number[]): number[][] | null {
  let out: number[][] = [[]];
  for (const count of counts) {
    const next: number[][] = [];
    for (const row of out) for (let i = 0; i < count; i++) next.push([...row, i]);
    if (next.length > CAP) return null;
    out = next;
  }
  return out;
}

// Components, read where they're defined.

/** A component's file, read once per text. */
const parsed = new Map<string, { text: string; file: ts.SourceFile }>();

function sourceAt(t: typeof ts, path: string): ts.SourceFile | undefined {
  if (kindOf(path) !== "file") return undefined;
  const text = readFileSync(path, "utf8");
  const cached = parsed.get(path);
  if (cached && cached.text === text) return cached.file;
  const file = t.createSourceFile(path, text, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  parsed.set(path, { text, file });
  return file;
}

const EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];

/** A module specifier's file, through the config's aliases or relative to `dir`; undefined for a package. */
function moduleFile(config: VerifyContext["config"], spec: string, dir: string): string | undefined {
  let base: string | undefined;
  for (const [prefix, target] of Object.entries(config.aliases ?? {})) {
    if (spec.startsWith(prefix)) base = resolve(config.root, `${target}${spec.slice(prefix.length)}`);
  }
  if (!base && spec.startsWith(".")) base = resolve(dir, spec);
  if (!base) return undefined;
  if (/\.[jt]sx?$/.test(base) && kindOf(base) === "file") return base;
  return EXTENSIONS.map((extension) => `${base}${extension}`).find((path) => kindOf(path) === "file");
}

/** The function a declaration names, through `forwardRef(…)` and `memo(…)`. */
function functionOf(t: typeof ts, node: ts.Node | undefined): ts.FunctionLikeDeclaration | undefined {
  if (!node) return undefined;
  if (t.isFunctionDeclaration(node) || t.isArrowFunction(node) || t.isFunctionExpression(node)) return node;
  if (t.isVariableDeclaration(node)) return functionOf(t, node.initializer);
  if (t.isParenthesizedExpression(node) || t.isAsExpression(node) || t.isSatisfiesExpression(node)) return functionOf(t, node.expression);
  if (t.isCallExpression(node) && /(?:^|\.)(?:forwardRef|memo)$/.test(node.expression.getText())) return functionOf(t, node.arguments[0]);
  return undefined;
}

/** Where a component this file names is defined: the function and its file. Undefined where it can't be told cheaply. */
function definitionOf(t: typeof ts, config: VerifyContext["config"], file: ts.SourceFile, name: string, depth = 0): { fn: ts.FunctionLikeDeclaration; file: ts.SourceFile } | undefined {
  if (depth > 4 || name.includes(".")) return undefined;
  const path = resolve(config.root, file.fileName);
  for (const statement of file.statements) {
    if (t.isFunctionDeclaration(statement) && statement.name?.text === name) return { fn: statement, file };
    if (t.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (t.isIdentifier(declaration.name) && declaration.name.text === name) {
          const fn = functionOf(t, declaration);
          return fn ? { fn, file } : undefined;
        }
      }
    }
    if (t.isImportDeclaration(statement) && t.isStringLiteral(statement.moduleSpecifier) && statement.importClause && !statement.importClause.isTypeOnly) {
      const clause = statement.importClause;
      let imported: string | undefined;
      if (clause.name?.text === name) imported = "default";
      const named = clause.namedBindings;
      if (named && t.isNamedImports(named)) {
        for (const element of named.elements) if (element.name.text === name) imported = (element.propertyName ?? element.name).text;
      }
      if (!imported) continue;
      const target = moduleFile(config, statement.moduleSpecifier.text, dirname(path));
      const there = target && sourceAt(t, target);
      return there ? exportedFrom(t, config, there, imported, depth + 1) : undefined;
    }
  }
  return undefined;
}

function exportedFrom(t: typeof ts, config: VerifyContext["config"], file: ts.SourceFile, name: string, depth: number): { fn: ts.FunctionLikeDeclaration; file: ts.SourceFile } | undefined {
  if (depth > 4) return undefined;
  const exported = (node: ts.Node) => t.canHaveModifiers(node) && (t.getModifiers(node) ?? []).some((modifier) => modifier.kind === t.SyntaxKind.ExportKeyword);
  const isDefault = (node: ts.Node) => t.canHaveModifiers(node) && (t.getModifiers(node) ?? []).some((modifier) => modifier.kind === t.SyntaxKind.DefaultKeyword);
  for (const statement of file.statements) {
    if (name === "default") {
      if (t.isFunctionDeclaration(statement) && isDefault(statement)) return { fn: statement, file };
      if (t.isExportAssignment(statement) && !statement.isExportEquals) {
        const value = statement.expression;
        if (t.isIdentifier(value)) return definitionOf(t, config, file, value.text, depth);
        const fn = functionOf(t, value);
        return fn ? { fn, file } : undefined;
      }
      continue;
    }
    if ((t.isFunctionDeclaration(statement) || t.isVariableStatement(statement)) && exported(statement)) {
      const found = definitionOf(t, config, file, name, depth);
      if (found) return found;
    }
    if (t.isExportDeclaration(statement) && statement.exportClause && t.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        if (element.name.text !== name) continue;
        const local = (element.propertyName ?? element.name).text;
        if (statement.moduleSpecifier && t.isStringLiteral(statement.moduleSpecifier)) {
          const target = moduleFile(config, statement.moduleSpecifier.text, dirname(resolve(config.root, file.fileName)));
          const there = target && sourceAt(t, target);
          return there ? exportedFrom(t, config, there, local, depth + 1) : undefined;
        }
        return definitionOf(t, config, file, local, depth);
      }
    }
  }
  return undefined;
}

/** What a component's function returns at its root: each element, or undefined where it can't be told. */
function rootsOf(t: typeof ts, fn: ts.FunctionLikeDeclaration): (ts.JsxElement | ts.JsxSelfClosingElement)[] | undefined {
  const body = fn.body;
  if (!body) return undefined;
  const returned: ts.Expression[] = [];
  if (!t.isBlock(body)) returned.push(body);
  else {
    const visit = (node: ts.Node) => {
      if (t.isFunctionLike(node)) return;
      if (t.isReturnStatement(node) && node.expression) returned.push(node.expression);
      t.forEachChild(node, visit);
    };
    visit(body);
  }
  const out: (ts.JsxElement | ts.JsxSelfClosingElement)[] = [];
  const read = (node: ts.Expression): boolean => {
    let e = node;
    while (t.isParenthesizedExpression(e) || t.isAsExpression(e) || t.isNonNullExpression(e) || t.isSatisfiesExpression(e)) e = e.expression;
    if (t.isJsxElement(e) || t.isJsxSelfClosingElement(e)) {
      out.push(e);
      return true;
    }
    if (t.isConditionalExpression(e)) return read(e.whenTrue) && read(e.whenFalse);
    if (t.isBinaryExpression(e) && e.operatorToken.kind === t.SyntaxKind.AmpersandAmpersandToken) return read(e.right);
    if (e.kind === t.SyntaxKind.NullKeyword || e.kind === t.SyntaxKind.FalseKeyword) return true;
    // A fragment, `{children}`, another call: its root elements aren't one element this can read.
    return false;
  };
  return returned.every(read) ? out : undefined;
}

/**
 * A Module a component's file reads, by its binding: its rules, the sheets it imports read with it, or undefined
 * where it can't be read or a sheet it imports wasn't.
 */
function modulesOf(t: typeof ts, config: VerifyContext["config"], file: ts.SourceFile): Map<string, ModuleRules | undefined> {
  const out = new Map<string, ModuleRules | undefined>();
  const dir = dirname(resolve(config.root, file.fileName));
  for (const statement of file.statements) {
    if (!t.isImportDeclaration(statement) || !t.isStringLiteral(statement.moduleSpecifier) || !statement.importClause?.name) continue;
    const spec = statement.moduleSpecifier.text;
    if (!spec.endsWith(".module.css")) continue;
    const path = sheetPath(config, spec, dir);
    const rules = path !== undefined && kindOf(path) === "file" ? readModule(readFileSync(path, "utf8"), moduleAt(config, path)) : undefined;
    out.set(statement.importClause.name.text, rules && (rules.unread ?? []).length === 0 ? rules : undefined);
  }
  return out;
}

/**
 * The properties a component's root sets for itself in any state, and its tag, read from its file: its own
 * classes, and the classes the caller gives it (`given`). Undefined where anything joins them that can't be
 * read (a variant function, another component at the root, a Module class with nothing found).
 */
function landingOf(
  input: ReachInput,
  component: Element,
  given: SiteView | undefined,
): { elements: Element[]; entries: Entry[] } | undefined {
  const { typescript: t, context } = input;
  const { config, oracle } = context;
  if (component.spread) return undefined;
  // What the caller gives, on both sides of every combination.
  const fromCaller: Entry[] = [];
  for (const combo of given?.combos ?? []) {
    if (!combo) return undefined;
    for (const side of [combo.old, combo.new]) fromCaller.push(...jointUtilities(context, [side.tokens])[0]!, ...side.extra);
  }
  const own = (entries: Entry[]) => asElementConditions(entries).filter((entry) => entry.subject === "" || entry.subject.startsWith("::"));
  // One the config says puts its className straight on one element (of a tag not known here).
  if (config.passThrough?.includes(component.tag)) return { elements: [component], entries: own(fromCaller) };
  const found = definitionOf(t, config, input.oldFile, component.tag);
  if (!found) return undefined;
  const roots = rootsOf(t, found.fn);
  if (!roots) return undefined;
  const read = readSites(t, found.file, { mergeFunctions: config.mergeFunctions ?? ["cn"], joinFunctions: config.joinFunctions ?? ["clsx", "classnames"] });
  const modules = modulesOf(t, config, found.file);
  const elements: Element[] = [];
  const entries: Entry[] = [...fromCaller];
  for (const root of roots) {
    const opening = t.isJsxElement(root) ? root.openingElement : root;
    const tag = opening.tagName.getText(found.file);
    if (!isIntrinsic(tag)) return undefined;
    const attributes = new Map<string, string | true | null>();
    for (const property of opening.attributes.properties) {
      if (t.isJsxAttribute(property)) {
        const init = property.initializer;
        attributes.set(property.name.getText(found.file), !init ? true : t.isStringLiteral(init) ? init.text : null);
      }
    }
    elements.push({ ...component, node: root, opening, tag, intrinsic: true, closed: true, wrapped: component.wrapped || isCustom(tag) || attributes.has("is"), attributes, spread: opening.attributes.properties.some((p) => t.isJsxSpreadAttribute(p)) });
    for (const site of read.sites) {
      if (!site.attribute || !t.isJsxAttribute(site.node) || site.node.parent.parent !== opening) continue;
      if (site.attribute !== "className" && site.attribute !== "class") continue;
      const combos = combinations(site.tree);
      if (!combos) return undefined;
      for (const combo of combos) {
        for (const word of combo.flatMap((leaf) => leaf.tokens)) {
          const css = oracle.classCss(word);
          if (css) entries.push(...css.entries.map((entry) => ({ ...entry, order: 0 })));
          // The project's rules for it, as verify reads them; a word neither defines leaves the root unknown.
          const project = input.projectRules(word);
          if (project.unknown) return undefined;
          entries.push(...project.entries);
        }
      }
      for (const text of opaqueParts(site.tree)) {
        // The caller's own classes: read above, from its site in this file.
        if (/^(?:props\.)?className$/.test(text)) continue;
        const access = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\])$/.exec(text);
        const rules = access && modules.has(access[1]!) ? modules.get(access[1]!) : undefined;
        const name = access?.[2] ?? access?.[3];
        if (!rules || !name || rules.composes.has(name) || !rules.byClass.has(name)) return undefined;
        entries.push(...rules.byClass.get(name)!);
      }
    }
  }
  return { elements, entries: own(entries) };
}

/** A straight root's own classes (straightRoot): its Tailwind classes, and its other rules (the project's). */
interface RootClasses {
  tokens: string[];
  extra: Entry[];
}

const isCallerClassName = (text: string) => /^(?:props\.)?className$/.test(text);

/**
 * Whether a component this file gives a class renders, at its root, one tag that takes the caller's className
 * and holds the caller's children and nothing else (a panel's body, say): then a rule in that className
 * reaches exactly the children the file shows. The root's own classes beside the caller's reach them too: they
 * come back, to be ranked there; they must be ones this can read (Tailwind's and the project's, one set, every
 * rule of theirs followable). Read from the component's own file; undefined where it can't be.
 */
function straightRoot(input: ReachInput, component: Element): RootClasses | undefined {
  const { typescript: t, context } = input;
  const { config, oracle } = context;
  if (component.closed || component.spread || component.attributes.has("asChild")) return undefined;
  const found = definitionOf(t, config, input.oldFile, component.tag);
  const roots = found && rootsOf(t, found.fn);
  if (!found || !roots || roots.length === 0) return undefined;
  const read = readSites(t, found.file, { mergeFunctions: config.mergeFunctions ?? ["cn"], joinFunctions: config.joinFunctions ?? ["clsx", "classnames"] });
  let own: RootClasses | undefined;
  for (const root of roots) {
    const opening = t.isJsxElement(root) ? root.openingElement : root;
    if (!isIntrinsic(opening.tagName.getText(found.file))) return undefined;
    const names = opening.attributes.properties.map((property) => (t.isJsxAttribute(property) ? property.name.getText(found.file) : "..."));
    if (names.includes("children") || names.includes("dangerouslySetInnerHTML")) return undefined;
    // The caller's className lands here, beside nothing this can't read.
    const site = read.sites.find((each) => t.isJsxAttribute(each.node) && each.node.parent.parent === opening && (each.attribute === "className" || each.attribute === "class"));
    if (!site || !opaqueParts(site.tree).some(isCallerClassName) || !opaqueParts(site.tree).every(isCallerClassName)) return undefined;
    const combos = combinations(site.tree);
    if (!combos || combos.length !== 1) return undefined;
    const { whole, built } = splitBuilt(combos[0]!);
    if (built.length > 0) return undefined;
    const mine: RootClasses = { tokens: whole.filter((word) => Boolean(oracle.classCss(word))), extra: [] };
    for (const word of whole) {
      const project = input.projectRules(word);
      if (project.unknown) return undefined;
      mine.extra.push(...project.entries);
    }
    const [utilities] = jointUtilities(context, [mine.tokens]);
    if (asElementConditions([...utilities!, ...mine.extra]).some((entry) => readReach(entry) === null)) return undefined;
    if (own && JSON.stringify(own) !== JSON.stringify(mine)) return undefined;
    own = mine;
    // What it holds is the caller's children, through a spread or as `{children}`, and nothing of its own.
    if (t.isJsxSelfClosingElement(root)) continue;
    const kids = root.children.filter((child) => !(t.isJsxText(child) && child.containsOnlyTriviaWhiteSpaces));
    if (kids.length === 0) continue;
    const only = kids[0]!;
    if (!(kids.length === 1 && t.isJsxExpression(only) && only.expression !== undefined && /^(?:props\.)?children$/.test(only.expression.getText(found.file)))) return undefined;
  }
  return own;
}

/**
 * Where a word of a component's root stands in a merging function's call: the words written before it and after it there,
 * `null` for where the caller's className stands among them (`cn("flex", className)`: none before, the caller's after).
 */
interface RootPlace {
  before: (string | null)[];
  after: (string | null)[];
}

/**
 * The words a component's root may take or drop between the two sides of a site that gives it classes: its own words
 * where a merging function puts them with the caller's, each with where it stands in that call (RootPlace), as the merge
 * keeps or drops it by what the caller passes and where; none where its root only joins them, or takes the caller's
 * through a spread; any where its root can't be read, merges in something this can't read (a prop, a variant function's
 * result), or doesn't take the caller's.
 */
function rootWords(input: ReachInput, component: Element): Map<string, RootPlace[]> | "any" {
  const { typescript: t, context } = input;
  const { config } = context;
  const found = definitionOf(t, config, input.oldFile, component.tag);
  const roots = found && rootsOf(t, found.fn);
  if (!found || !roots) return "any";
  const read = readSites(t, found.file, { mergeFunctions: config.mergeFunctions ?? ["cn"], joinFunctions: config.joinFunctions ?? ["clsx", "classnames"] });
  // A Module's class the root reads is a name the bundler writes, which no merge keeps or drops as a word.
  const modules = new Set(
    found.file.statements.flatMap((statement) =>
      t.isImportDeclaration(statement) && t.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.endsWith(".module.css") && statement.importClause?.name
        ? [statement.importClause.name.text]
        : [],
    ),
  );
  const readsModule = (text: string) => modules.has(/^([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*|\[\s*["'][^"']+["']\s*\])$/.exec(text)?.[1] ?? "");
  const out = new Map<string, RootPlace[]>();
  for (const root of roots) {
    const opening = t.isJsxElement(root) ? root.openingElement : root;
    if (!isIntrinsic(opening.tagName.getText(found.file))) return "any";
    const sites = read.sites.filter((site) => t.isJsxAttribute(site.node) && site.node.parent.parent === opening && (site.attribute === "className" || site.attribute === "class"));
    const spread = opening.attributes.properties.some((property) => t.isJsxSpreadAttribute(property));
    if (!spread && !sites.some((site) => opaqueParts(site.tree).some(isCallerClassName))) return "any";
    for (const site of sites) {
      if (!site.merged) continue;
      if (opaqueParts(site.tree).some((text) => !isCallerClassName(text) && !readsModule(text))) return "any";
      const calls = sequences(site.tree);
      if (!calls) return "any";
      // Each call as the merge reads it: the root's words, and the caller's where its className stands. A Module's class
      // is no word.
      for (const items of calls) {
        const written = items.flatMap((item): (string | null)[] => ("kind" in item ? (isCallerClassName(item.text) ? [null] : []) : item.tokens));
        written.forEach((word, index) => {
          if (word === null) return;
          const places = out.get(word) ?? [];
          places.push({ before: written.slice(0, index), after: written.slice(index + 1) });
          out.set(word, places);
        });
      }
    }
  }
  return out;
}

/** What a component's root may take or drop (rootWords), read once per component. */
const rootWordsRead = new WeakMap<Element, Map<string, RootPlace[]> | "any">();
/** Whether a merge keeps a word written among others, per merge, words before, word and words after. */
const keptRead = new WeakMap<object, Map<string, boolean>>();

/**
 * Whether the project's merge keeps a word written between others: after `before` and ahead of `after`, as a root's own
 * ahead of the caller's (`cn("flex", className)`), or a word passed in where its piece stands (`cn("block", className)`).
 */
export function mergeKeeps(oracle: { merge: (classes: string) => string }, word: string, before: string[], after: string[]): boolean {
  let cache = keptRead.get(oracle);
  if (!cache) keptRead.set(oracle, (cache = new Map()));
  const key = `${before.join(" ")}\u0000${word}\u0000${after.join(" ")}`;
  let found = cache.get(key);
  if (found === undefined) cache.set(key, (found = oracle.merge([...before, word, ...after].join(" ")).split(/\s+/).includes(word)));
  return found;
}

/**
 * Whether a site's merging function keeps a word passed in beside one side's words and drops it beside the other's: read
 * where the piece that passes it stands in the call (`cn("block", className)` keeps a passed `flex`, after `block`, on
 * both sides; `cn(className, "block")` drops it, and keeps it beside a Module's class), and, where it may come another
 * way (a name built at run time, a spread) or the pieces don't pair, ahead of every word.
 */
export function passedFlips(oracle: { merge: (classes: string) => string }, word: string, pair: { old: Merging; new: Merging }, spread: boolean): boolean {
  const before = pair.old.passed;
  const after = pair.new.passed;
  const placed = before !== undefined && after !== undefined && before.length === after.length;
  if (placed && before.some((piece, index) => mergeKeeps(oracle, word, piece.before, piece.after) !== mergeKeeps(oracle, word, after[index]!.before, after[index]!.after))) return true;
  const otherwise = !placed || spread || pair.old.built === true || pair.new.built === true;
  return otherwise && mergeKeeps(oracle, word, [], pair.old.words) !== mergeKeeps(oracle, word, [], pair.new.words);
}

/**
 * Whether a word is on the element a site's classes land on, on one side and not the other, through what merges them
 * there: a component's root that merges its own words with the caller's keeps or drops one by what the caller passes,
 * read where the caller's className stands in its call (`cn("flex", className)` drops its `flex` beside a caller's
 * `block` before, and keeps it beside a Module's class after; `cn(className, "flex")` keeps it on both sides). `on` is the
 * element the site sits on, `byClassName` whether the site is its className; classes given another way, or on no element
 * the file shows, land somewhere that may merge any word, read as ahead of the caller's. `pairs` are the site's words on
 * each side, per combination.
 */
export function rootFlips(input: ReachInput, on: Element | undefined, byClassName: boolean, word: string, pairs: { old: Words; new: Words }[]): boolean {
  if (on?.closed) return false;
  let root: Map<string, RootPlace[]> | "any" | undefined = on && byClassName ? rootWordsRead.get(on) : "any";
  if (root === undefined && on) rootWordsRead.set(on, (root = rootWords(input, on)));
  const { oracle } = input.context;
  if (root === "any" || root === undefined) return pairs.some((pair) => mergeKeeps(oracle, word, [], pair.old.words) !== mergeKeeps(oracle, word, [], pair.new.words));
  const places = root.get(word) ?? [];
  const keeps = (place: RootPlace, words: string[]) => {
    const around = (items: (string | null)[]) => items.flatMap((item) => (item === null ? words : [item]));
    return mergeKeeps(oracle, word, around(place.before), around(place.after));
  };
  return pairs.some((pair) => places.some((place) => keeps(place, pair.old.words) !== keeps(place, pair.new.words)));
}

/** Whether a class attribute holds a word: unknown for a Module's class where it reads that Module by a key (`*@m…`). */
function holdsWord(side: Words, word: string): Tri {
  if (side.words.includes(word) || side.modules.includes(word)) return true;
  const own = MODULE_CLASS.exec(word);
  return own && side.modules.includes(`*@m${own[2]}`) ? "unknown" : false;
}

/**
 * Rules that reach other elements, each compared there with that element's own, old against new; what they
 * reach that the file can't show, reported. verify calls it once per file.
 */
export function checkReach(input: ReachInput, layout: Layout = layoutOf(input)): ReachReport {
  const { typescript: t, context, oldFile } = input;
  const { oracle } = context;
  const differences: Difference[] = [];
  const unproved = new Map<string, { line: number; reason: string; site?: string; rule?: string }>();
  /** The sites a difference or a row here is about. */
  const touched = new Set<number>();
  /** How the comparison reads a longhand no rule sets (verify's unsetReading): the project's base layer, the reset. */
  const reading = unsetReading(context.config);
  /**
   * A reason, at a line of the file as it was, about the class site there it concerns (siteKey), where there is one; about
   * one rule (`rule`, as the proof matches it), where it is: the first reason given for that rule there stands.
   */
  const report = (line: number, reason: string, view?: SiteView, rule?: string) => {
    if (view) touched.add(view.site.id);
    const site = view ? siteKey(view.site.node, oldFile, t) : undefined;
    // One row per line, site and reason, or rule: two sites on one line with the same reason are two rows.
    const key = JSON.stringify([line, site ?? null, rule === undefined ? reason : { rule }]);
    if (!unproved.has(key)) unproved.set(key, { line, reason, ...(site !== undefined ? { site } : {}), ...(rule !== undefined ? { rule } : {}) });
  };

  const { views, all, kidsOf, elsewhere, parents, beside } = layout;

  /** Whether `inner` is among the elements `outer` holds, as the JSX shows them. */
  const holds = new Map<Element, Set<Element>>();
  const within = (inner: Element, outer: Element): boolean => {
    let set = holds.get(outer);
    if (!set) {
      const found = new Set<Element>();
      const visit = (element: Element) => {
        for (const kid of kidsOf(element)) {
          if (!("element" in kid) || found.has(kid.element)) continue;
          found.add(kid.element);
          visit(kid.element);
        }
      };
      visit(outer);
      set = found;
      holds.set(outer, set);
    }
    return set.has(inner);
  };
  /** A site's rules on one side of one combination, with the joint utilities given. */
  const rulesFor = (side: Side, utilities: Entry[]) => asElementConditions([...utilities, ...side.extra]);
  /** The rules a site's classes can reach other elements by, on either side of any combination, by selector. */
  const reachingRules = (view: SiteView): Map<string, { reach: Reach | null; old: Entry[]; new: Entry[] }> => {
    const out = new Map<string, { reach: Reach | null; old: Entry[]; new: Entry[] }>();
    const leaves = (entry: Pick<Entry, "subject">) => entry.subject !== "" && !entry.subject.startsWith("::");
    for (const combo of view.combos ?? []) {
      if (!combo) continue;
      for (const side of ["old", "new"] as const) {
        // Most sites have no rule that leaves the element: nothing to sort.
        const any = combo[side].extra.some(leaves) || combo[side].tokens.some((token) => oracle.classCss(token)?.entries.some(leaves));
        if (!any) continue;
        const [utilities] = jointUtilities(context, [combo[side].tokens]);
        for (const entry of rulesFor(combo[side], utilities!)) {
          const reach = readReach(entry);
          if (reach === "own") continue;
          const key = reach?.selector ?? selectorOf(entry);
          const row = out.get(key) ?? { reach, old: [], new: [] };
          row[side].push(entry);
          out.set(key, row);
        }
      }
    }
    return out;
  };
  /** The selector and what it sets, as the old classes wrote it where they did. */
  const describe = (selector: string, row: { old: Entry[]; new: Entry[] }) =>
    `through \`${selector}\`: ${propsOf(row.old.length > 0 ? row.old : row.new).join(", ") || "custom properties"}`;

  const straightRoots = new Map<Element, RootClasses | undefined>();
  const straight = (element: Element) => {
    if (!straightRoots.has(element)) straightRoots.set(element, straightRoot(input, element));
    return straightRoots.get(element) !== undefined;
  };

  type RulesBySelector = Map<string, { old: Entry[]; new: Entry[] }>;
  /**
   * What a site's rules reach that the file can't show, each with those rules by selector: one row for each, as what
   * settles it is a look at that one thing, whichever of the rules it meets. No change goes unsaid: the row stands
   * wherever one rule alone would have it, and names every property they set.
   */
  const unseen = new Map<SiteView, Map<string, RulesBySelector>>();
  const reachUnseen = (view: SiteView, what: string, selector: string, row: { old: Entry[]; new: Entry[] }) => {
    const byWhat = unseen.get(view) ?? new Map<string, RulesBySelector>();
    const rules: RulesBySelector = byWhat.get(what) ?? new Map();
    unseen.set(view, byWhat.set(what, rules.set(selector, row)));
  };
  /**
   * How several rules reach, and every property they set between them; one alone, as describe says it. The hash is of each
   * rule's selector and the names of the properties it sets, sorted: an `accept` that takes this row by its text is asked
   * again once a rule joins or leaves, or its selector or the names it sets change. A rule's values and its conditions
   * aren't in it, as they aren't in the row of a rule alone.
   */
  const describeAll = (rules: RulesBySelector) => {
    const [only, ...more] = [...rules];
    if (only && more.length === 0) return describe(only[0], only[1]);
    const each = [...rules.values()].map((rule) => propsOf(rule.old.length > 0 ? rule.old : rule.new));
    const props = [...new Set(each.flat()), ...(each.some((list) => list.length === 0) ? ["custom properties"] : [])];
    const texts = [...rules].map(([selector, rule]) => {
      const set = (rule.old.length > 0 ? rule.old : rule.new).flatMap((entry) => entry.decls.map((decl) => decl.prop));
      return JSON.stringify([selector, [...new Set(set)].sort()]);
    });
    const hash = createHash("sha1").update(texts.sort().join("\n")).digest("hex").slice(0, 6);
    return `through ${rules.size} rules (${hash}): ${props.join(", ")}`;
  };

  // Reported: what a site's rules reach that the file can't show, where the conversion touched the site.
  const hits = new Map<Element, { view: SiteView; selector: string; row: { old: Entry[]; new: Entry[] }; reach: Reach; what: string }[]>();
  const incoming = new Map<Element, { view: SiteView; from: Element; reach: Reach; landing: Landing[] }[]>();
  const holders = new Map<SiteView, Element>();
  for (const element of all) if (element.site) holders.set(element.site, element);

  /**
   * The elements around one the file shows, as a selector can name them: those above it, those it holds, those beside
   * it, and theirs; and whether what's around it opens onto what the file can't show (a component, `{children}`).
   */
  const nearOf = (element: Element): { near: Element[]; open: boolean } => {
    const near = new Set<Element>();
    let open = false;
    const down = (at: Element) => {
      if (!at.closed) open = true;
      for (const kid of kidsOf(at)) {
        if (!("element" in kid)) open = true;
        else if (kid.element !== element && !near.has(kid.element)) {
          near.add(kid.element);
          down(kid.element);
        }
      }
    };
    const up = (at: Element) => {
      for (const parent of parents.get(at) ?? []) {
        if (near.has(parent)) continue;
        near.add(parent);
        for (const kid of kidsOf(parent)) {
          if (!("element" in kid)) open = true;
          else if (kid.element !== at && kid.element !== element && !near.has(kid.element)) {
            near.add(kid.element);
            down(kid.element);
          }
        }
        up(parent);
      }
    };
    down(element);
    up(element);
    return { near: [...near], open };
  };

  /**
   * Whether a site's conversion changes whether the element has any of these classes, as its class attribute holds them
   * whether or not their rules are found: its own words and Module classes (a Module's class one a read by a computed key
   * may give); one passed in (a prop, a spread) that the site's merging function keeps beside one side's words and drops
   * beside the other's, where it stands in the call (passedFlips: `cn(className, "block")` drops a passed `flex`, and
   * keeps it beside a Module's class); or a word its element's root merges in (rootFlips).
   */
  const flips = (view: SiteView, words: string[]) => {
    if (!view.attribute) return true;
    const holder = holders.get(view);
    const spread = holder?.spread === true;
    return (
      view.attribute.some((pair) =>
        words.some((word) => {
          const before = holdsWord(pair.old, word);
          const after = holdsWord(pair.new, word);
          if (before === "unknown" || after === "unknown" || before !== after) return true;
          return view.merged && (pair.old.open || pair.new.open || spread) && passedFlips(oracle, word, pair, spread);
        }),
      ) || words.some((word) => rootFlips(input, holder ?? elsewhere.find((row) => row.view === view)?.on, holder !== undefined, word, view.attribute!))
    );
  };

  // A rule that tests the class attribute (testsClassAttribute), which a conversion always rewrites, is never compared,
  // nor is one that tests a class on an element around the one it styles (one that names no class, any class it names;
  // one that names one, aroundWords: `[class~="flex"] .title`, `.card:has(> .rounded-lg)`), where the conversion changes
  // that class. Each is said at every converted site where it may land, every test of the class attribute taken to hold
  // or not: on the site's element, on an element around it the file shows, or, where what's around opens onto what the
  // file can't show (a component, `{children}`, or the page around the file for a rule with `:has()`, a `+` or a `~`, or
  // an `of S` in `:nth-child()` or `:nth-last-child()`, anywhere in it), on any element.
  const attributeRules: { selector: string; matched: string; words?: string[]; loose?: boolean; token?: string; past?: boolean }[] = [
    ...input.elementRules.pairs.flatMap((pair) => {
      const matched = matchedOf((pair.old ?? pair.new)!);
      if (testsClassAttribute(pair.selector)) return [{ selector: pair.selector, matched }];
      const words = classWords(matched);
      return words.length > 0 ? [{ selector: pair.selector, matched, words }] : [];
    }),
    ...(input.classAttributeRules ?? []).map((rule) => ({ selector: rule.selector, matched: rule.matched ?? rule.selector, ...(rule.words ? { words: rule.words } : {}), loose: rule.loose })),
  ];
  // So is a utility a site keeps (a class string the conversion holds keeps all of its own, on both sides) whose rule tests
  // a class, or the class attribute, on an element other than the one it styles, its own element (`[.flex_&]:text-red-500`,
  // `[[class~=flex]_&]:text-red-500`, `[&:has(>.flex)]:p-2`) or one past it (`[.flex_&_svg]:size-4`): written with the
  // utility's class for `&`, and read, as a sheet's rule is, against each class it tests there. Its own class counts where
  // `&` is written more than once (`[&+&]:mt-4`), all but one `&` another element; written once, `&` is the element the
  // rule starts from, and a site that converts the utility compares what its rule gives there and past it. One the
  // conversion moves is said as the rule it writes in the Module (classAttributeRules). One that tests the class attribute
  // isn't said again at a site that keeps it, whose own comparison says it (verify.ts), nor, where it styles past its
  // element, at a converted site around an element whose site keeps it: the rules that site's classes reach other elements
  // by say it there (below).
  const kept = new Set<string>();
  for (const pair of input.pairs) for (const leaf of leavesOf(pair.tree)) for (const token of leaf.tokens) kept.add(token);
  const utilityRules = new Map<string, (typeof attributeRules)[number]>();
  for (const token of kept) {
    for (const entry of oracle.classCss(token)?.entries ?? []) {
      const written = selectorOf(entry);
      const matched = written.replaceAll("&", `.${token.replace(/[^\w-]/g, (ch) => `\\${ch}`)}`);
      if (utilityRules.has(matched)) continue;
      const selector = written.replaceAll("&", `.${escapeClass(token)}`);
      if (aroundTexts(matched).some(testsClassAttribute)) utilityRules.set(matched, { selector, matched, token, ...(readReach(entry) === "own" ? {} : { past: true }) });
      else {
        const once = ampersands(written) === 1;
        const words = aroundWords(matched).filter((word) => !once || word !== token);
        if (words.length > 0) utilityRules.set(matched, { selector, matched, words });
      }
    }
  }
  attributeRules.push(...utilityRules.values());
  /** For a kept utility whose rule styles past its element and tests the class attribute: the elements around one whose site keeps it. */
  const saidAround = new Map<string, Set<Element>>();
  for (const rule of utilityRules.values()) {
    if (!rule.past || saidAround.has(rule.token!)) continue;
    const near = new Set<Element>();
    for (const view of views) {
      const from = holders.get(view);
      if (from && view.combos?.some((combo) => combo?.new.tokens.includes(rule.token!))) for (const element of nearOf(from).near) near.add(element);
    }
    saidAround.set(rule.token!, near);
  }
  if (attributeRules.length > 0) {
    for (const view of views) {
      if (!view.changed) continue;
      const holder = holders.get(view);
      const shown = holder && holder.closed && holder.intrinsic ? holder : undefined;
      const around = shown ? nearOf(shown) : { near: [], open: true };
      for (const rule of attributeRules) {
        if (rule.token !== undefined && view.combos?.some((combo) => combo?.new.tokens.includes(rule.token!))) continue;
        if (rule.past && holder && saidAround.get(rule.token!)?.has(holder)) continue;
        const words = rule.words?.filter((word) => flips(view, [word]));
        if (words && words.length === 0) continue;
        const parts = partsOf(rule.matched);
        // `+` or `~` anywhere, inside `:is()` or `:not()` too (`p:is([class^="x"] ~ *)`), never an escaped one, which is part
        // of a name; a `+` in `:nth-child(2n+1)` counts as well, and so does an `of S` in `:nth-child()` or
        // `:nth-last-child()`, which counts the siblings matching S, in the caller's file where the element is a component's root.
        const quoted = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
        const outward =
          !parts ||
          /:has\(/i.test(rule.matched) ||
          parts.slice(1).some((part) => part.combinator === "+" || part.combinator === "~") ||
          countsSiblings(rule.matched.replace(quoted, '""')) ||
          /[+~](?!=)/.test(rule.matched.replace(/\\(?:[0-9a-fA-F]{1,6}\s?|[^])/g, "_").replace(quoted, '""'));
        const loose = rule.loose === true;
        const lands = (element?: Element) => landOn(rule.matched, element ? { element, exact: true } : undefined, element && !loose ? eitherSide(element) : undefined, parents) !== false;
        const may = shown ? lands(shown) || around.near.some((element) => lands(element)) || ((around.open || outward) && lands()) : lands();
        if (may) report(view.line, words ? classAroundReason(rule.selector, words) : classAttributeReason(rule.selector), view, rule.matched);
      }
    }
  }

  for (const view of views) {
    if (!view.combos) continue;
    const rules = reachingRules(view);
    if (rules.size === 0) continue;
    const from = holders.get(view);
    for (const [selector, row] of rules) {
      const reach = row.reach;
      // One whose own selector tests the class attribute is said at its site, where that changed, and at each converted
      // site around the element it starts from.
      if (testsClassAttribute(selector)) {
        const rule = ruleOf(row.old[0] ?? row.new[0]!)?.key;
        if (view.changed) report(view.line, classAttributeReason(selector), view, rule);
        if (from) for (const element of nearOf(from).near) if (element.site?.changed) report(element.site.line, classAttributeReason(selector), element.site, rule);
      }
      // One this can't follow is said at its site, where that changed. One that writes `&` where this can't follow it
      // (`[:has(>&)]:p-2`, which styles the parent; `&` inside `:not()` or an `of S`; an `:is()` list with `&` in two of its
      // selectors) may style any element around the one it starts from: said at each converted site around that element
      // too, as above. A utility's nested rule that writes no `&` is a descendant of that element, `& :where(p)` as the
      // oracle gives it, and followed.
      if (!reach) {
        if (view.changed) report(view.line, `reaches through a selector this can't follow, ${describe(selector, row)}`, view);
        if (from && ampersands(selector) > 0) {
          for (const element of nearOf(from).near) {
            if (element.site?.changed) report(element.site.line, `the classes of ${labelOf(from)} reach through a selector this can't follow, ${describe(selector, row)}`, element.site);
          }
        }
        continue;
      }
      if (!from) {
        const place = elsewhere.find((row) => row.view === view)?.on;
        const where = place ? `where <${place.tag}> puts ${view.site.attribute}` : "wherever this class string lands";
        if (view.changed) report(view.line, `reaches from ${where}, ${describe(selector, row)}`, view);
        continue;
      }
      const { landings, unknown } = follow(from, reach.hops, kidsOf, parents, beside, straight);
      // One step to a component: its root is the element reached, and its file can say what that sets.
      const direct = reach.hops.length === 1 && reach.hops[0]!.combinator !== " ";
      for (const [what, components] of unknown) {
        // A component given its own classes here: those moved too, onto whatever it renders.
        const touched = view.changed || components.some((component) => component.site?.changed);
        if (!touched) continue;
        if (direct && components.length > 0 && /^<[^>]+>(?: in .*)?$/.test(what)) {
          for (const component of components) hits.set(component, [...(hits.get(component) ?? []), { view, selector, row, reach, what }]);
        } else reachUnseen(view, what, selector, row);
      }
      const byElement = new Map<Element, Landing[]>();
      for (const landing of landings) byElement.set(landing.element, [...(byElement.get(landing.element) ?? []), landing]);
      for (const [element, list] of byElement) {
        const rows = incoming.get(element) ?? [];
        rows.push({ view, from, reach, landing: list });
        incoming.set(element, rows);
      }
    }
  }

  // A straight root's own classes reach the children it holds as the caller's rules do: each of its rules that
  // reaches one is a source there too, whether or not a rule of this file reaches it as well. Every component
  // that holds JSX children is read for its root.
  for (const element of all) if (!element.closed && kidsOf(element).some((kid) => "element" in kid)) straight(element);
  const rootIncoming = new Map<Element, { from: Element; root: RootClasses; reach: Reach; landing: Landing[] }[]>();
  for (const [from, root] of straightRoots) {
    if (!root) continue;
    const [utilities] = jointUtilities(context, [root.tokens]);
    const followed = new Set<string>();
    for (const entry of asElementConditions([...utilities!, ...root.extra])) {
      const reach = readReach(entry);
      if (!reach || reach === "own" || followed.has(reach.selector)) continue;
      followed.add(reach.selector);
      const byElement = new Map<Element, Landing[]>();
      for (const landing of follow(from, reach.hops, kidsOf, parents, beside, straight).landings) byElement.set(landing.element, [...(byElement.get(landing.element) ?? []), landing]);
      for (const [element, landing] of byElement) rootIncoming.set(element, [...(rootIncoming.get(element) ?? []), { from, root, reach, landing }]);
    }
  }

  /**
   * Whether a class built at run time could style other elements: by what's known of its start (builtCouldReach),
   * or because the project's stylesheet has a class with that start whose rules do (`btn-${v}` beside
   * `.btn-primary > :where(svg)`).
   */
  const couldReach = (name: BuiltName) => builtCouldReach(name) || (name.start !== "" && input.projectReaches(name.start));

  /** Why a class built at run time on a site leaves what it gives an element unknown. */
  const builtReason = (name: BuiltName, view: SiteView, element: Element) =>
    `${name.text} is a class built at run time on line ${view.line}: what it gives ${labelOf(element)} can't be compared`;

  // A class built at run time that could style other elements (`${variant}:mb-2`) reaches what no rule above
  // is followed to: each element under it or beside it that the conversion touched is reported.
  for (const view of views) {
    const from = holders.get(view);
    if (!from || !view.combos) continue;
    const names = view.combos.flatMap((combo) => (combo ? combo.old.built.filter(couldReach) : []));
    if (names.length === 0) continue;
    const near = new Set<Element>();
    const under = (element: Element) => {
      for (const kid of kidsOf(element)) {
        if (!("element" in kid) || near.has(kid.element)) continue;
        near.add(kid.element);
        under(kid.element);
      }
    };
    under(from);
    for (const parent of parents.get(from) ?? []) for (const kid of kidsOf(parent)) if ("element" in kid && kid.element !== from) near.add(kid.element);
    for (const element of near) {
      if (!element.site?.changed) continue;
      for (const name of names) report(element.site.line, builtReason(name, view, element), view);
    }
  }

  /**
   * Whether a rule that names no class may land on a component's root and count against a rule reaching it there
   * (rankOn), or is one this reader doesn't read.
   */
  const rootRulesCompete = (roots: Element[], row: { old: Entry[]; new: Entry[] }): boolean => {
    const onRoot = (entry: Entry): Entry => ({ ...entry, subject: "", specificity: entrySpecificity(entry) });
    const others = { old: row.old.map(onRoot), new: row.new.map(onRoot) };
    const reaching = [...row.old, ...row.new];
    for (const root of roots) {
      const landings = new Map<string, RuleLanding | false>();
      const landAt = (selector: string) => {
        let found = landings.get(selector);
        if (found === undefined) landings.set(selector, (found = landOn(selector, { element: root, exact: true }, undefined, parents)));
        return found;
      };
      if (input.elementRules.unread.some((rule) => landAt(matchedOf(rule)) !== false)) return true;
      // The root's class attribute holds what the caller passes too, read here on neither side: a rule that turns on it,
      // may land there and sets what the reaching rule sets competes.
      const competes = (pair: RulePair) => {
        const rule = (pair.old ?? pair.new)!;
        return pair.byClass && touch(reaching, [{ at: rule.at, states: [], subject: "", decls: rule.decls, order: rule.order }]) && landAt(matchedOf(rule)) !== false;
      };
      if (input.elementRules.pairs.some(competes)) return true;
      const ranked = rankOn(
        input.elementRules.pairs,
        (_side, rule) => landAt(matchedOf(rule)),
        (rule, at) => ({ at: rule.at, states: at.states, subject: at.pseudo, decls: rule.decls, order: rule.order, specificity: rule.weight, ...(rule.layer ? { layer: rule.layer } : {}) }),
        (side, box) => (box === "" ? others[side] : []),
        context.layers,
        reading,
      );
      if ([...ranked.old, ...ranked.new].some((item) => item.counts && item.box === "" && touch(reaching, [item.entry]))) return true;
    }
    return false;
  };

  // A component reached in one step, read from its file: not reported where its root sets none of what the
  // rule sets, in any state, no rule that names no class could win there otherwise than before, and no other rule
  // of this file reaching it competes, from its site or another.
  for (const [component, list] of hits) {
    const all = (hit: (typeof list)[number]) => [...hit.row.old, ...hit.row.new];
    // Any two rules that reach it, from one site or two, rank against each other there.
    const competing = list.some((x, i) => list.some((y, j) => i < j && touch(all(x), all(y))));
    const landing = competing ? undefined : landingOf(input, component, component.site);
    for (const hit of list) {
      if (landing) {
        const simples = splitCompound(hit.reach.hops[0]!.compound);
        const lands = !simples || landing.elements.some((element) => compoundOn(simples, element, undefined) !== false);
        if (!lands || (!touch(all(hit), landing.entries) && !rootRulesCompete(landing.elements, hit.row))) continue;
      }
      reachUnseen(hit.view, hit.what, hit.selector, hit.row);
    }
  }
  for (const [view, byWhat] of unseen) for (const [what, rules] of byWhat) report(view.line, `reaches ${what} ${describeAll(rules)}`, view);

  // Compared: each element the file shows a rule reaching, a rule of its own sites' or a straight root's, with its
  // own rules and every other rule reaching it.
  for (const element of new Set([...incoming.keys(), ...rootIncoming.keys()])) {
    const rows = incoming.get(element) ?? [];
    const sources = [...new Set([...(element.site ? [element.site] : []), ...rows.map((row) => row.view)])];
    if (!sources.some((view) => view.changed)) continue;
    const line = element.site?.line ?? element.line;
    const unreadable = sources.filter((view) => !view.combos || view.combos.some((combo) => !combo));
    if (unreadable.length > 0) {
      const lines = [...rows.map((row) => row.view.line), ...(rootIncoming.get(element) ?? []).map((row) => row.from.line)];
      report(line, `rules reach ${labelOf(element)} from line ${[...new Set(lines)].join(", ")}, and the classes at line ${unreadable.map((view) => view.line).join(", ")} can't be read to compare them`, element.site);
      continue;
    }
    // A sheet a Module on the way imports that wasn't read, or a class nothing the proof reads defines, could
    // hold rules for this element too. So could a class built at run time: on the element itself, always; on
    // another site, where what's known of its start doesn't show it styles its own element alone.
    for (const view of sources) {
      for (const combo of view.combos!) {
        // Said about the site the class is on, at the element it reaches; from another site, naming that element, so
        // the row about what it gives there is apart from the site's own.
        for (const reason of [...combo!.old.unknown, ...combo!.new.unknown]) report(line, view === element.site ? reason : `${labelOf(element)}: ${reason}`, view);
        for (const name of combo!.old.built) if (view === element.site || couldReach(name)) report(line, builtReason(name, view, element), view);
      }
    }
    // Rules that name no class may land on it: each read once, and once per side's classes for one that names a class.
    const landings = new Map<string, RuleLanding | false>();
    const landedOn = (rule: PlacedRule, classes: Classes | undefined) => {
      const selector = matchedOf(rule);
      const key = classes ? `${selector}\u0000${classes.open}\u0000${Boolean(classes.hashed)}\u0000${classes.words.join(" ")}\u0000${(classes.modules ?? []).join(" ")}` : selector;
      let found = landings.get(key);
      if (found === undefined) landings.set(key, (found = landOn(selector, { element, exact: true }, classes, parents, beside)));
      return found;
    };
    // One with an at-rule this reader doesn't read could give it anything.
    for (const rule of input.elementRules.unread) {
      if (landedOn(rule, undefined) !== false) report(line, unreadReason(rule, labelOf(element)), element.site);
    }
    const tuples = product(sources.map((view) => view.combos!.length));
    const fromLines = [...new Set([...rows.map((row) => row.view.line), ...(rootIncoming.get(element) ?? []).map((row) => row.from.line)])].sort((a, b) => a - b);
    const label = `<${element.tag}>, reached from line ${fromLines.join(", ")}`;
    if (!tuples) {
      report(line, `too many combinations of the sites whose rules reach ${labelOf(element)} to compare`, element.site);
      continue;
    }
    // Rules from elements nested in one another reach it together. Where two aren't (an element a const holds,
    // rendered in two places), each reaches it only where it is, so each is a condition of its own.
    const froms = [...new Set(rows.map((row) => row.from))];
    const apart = froms.some((x, i) => froms.some((y, j) => i < j && !within(x, y) && !within(y, x)));
    const seen = new Set<string>();
    const found: { difference: Difference; when: Condition }[] = [];
    const cut = new Map<string, Condition>();
    const rootRows = rootIncoming.get(element) ?? [];
    // A spread written after its className may pass one in its place, or not: both are compared. Where it does, neither
    // side's own classes are there, and both have the same class attribute, whatever it passes.
    const worlds = element.spreadOverClass && element.site ? [false, true] : [false];
    for (const tuple of tuples) for (const passed of worlds) {
      const combos = sources.map((view, index) => view.combos![tuple[index]!]!);
      const boxes = { old: new Map<string, Tagged[]>(), new: new Map<string, Tagged[]>() };
      /** The classes it has on each side: its own site's words, for a rule that names one of them. */
      const classesOn = {} as Record<"old" | "new", Classes>;
      /** The element, as rows about it name it. */
      const named = passed ? `${labelOf(element)} where a spread passes its className` : labelOf(element);
      for (const side of ["old", "new"] as const) {
        // A straight root's own utilities sit in the same sheet as the sites', after theirs in the lists.
        const utilities = jointUtilities(context, [...combos.map((combo) => combo[side].tokens), ...rootRows.map((row) => row.root.tokens)]);
        const add = (pseudo: string, entry: Tagged) => {
          const list = boxes[side].get(pseudo);
          if (list) list.push(entry);
          else boxes[side].set(pseudo, [entry]);
        };
        const ownView = element.site;
        const ownIndex = ownView ? sources.indexOf(ownView) : -1;
        // No class site of its own: no class, unless a spread can pass one, the same on both sides. With one, each side's
        // own words, and any a spread written after it may pass in their place (open).
        const own = ownIndex >= 0 ? combos[ownIndex]![side] : undefined;
        const classes: Classes = passed
          ? { words: [], open: true }
          : !own
            ? { words: [], open: element.spread }
            : { words: own.words, open: own.open || element.spread, hashed: own.hashed, modules: own.modules };
        classesOn[side] = classes;
        if (ownIndex >= 0 && !passed) {
          for (const entry of rulesFor(combos[ownIndex]![side], utilities[ownIndex]!)) {
            if (entry.subject !== "" && !entry.subject.startsWith("::")) continue;
            const weight = specificity(selectorOf(entry));
            add(entry.subject, boxed(entry, weight, entry.subject, entry.at, entry.states, "own", side === "new" && Boolean((entry as Tagged)[UTILITY])));
          }
        }
        for (const row of rows) {
          const index = sources.indexOf(row.view);
          const from = row.from;
          for (const entry of rulesFor(combos[index]![side], utilities[index]!)) {
            const reach = readReach(entry);
            if (!reach || reach === "own" || reach.selector !== row.reach.selector) continue;
            const weight = specificity(selectorOf(entry));
            const tag = labelOf(from);
            const isDark = (state: string) => (context.config.darkStates ?? [DEFAULT_DARK_STATE]).includes(state);
            const theirs = reach.states.map((state) => (isDark(state) ? state : `${tag}${state}`));
            const above = reach.above ? [`${reach.above} ${tag}`] : [];
            if (apart) above.push(`under ${tag}`);
            for (const landing of row.landing) {
              const held = compoundOn(landing.simples, element, classes, { element, beside });
              if (held === false) continue;
              // Each rule is a source of its own, by its site (not its line: two sites can share one) and selector, so
              // two rules that reach this element are ranked against each other here; one selector's rules from one
              // site meet as one subject where that site is compared.
              const source = `site ${row.view.site.id} ${row.reach.selector}`;
              add(held.pseudo, boxed(entry, weight, held.pseudo, entry.at, [...theirs, ...above, ...landing.path, ...held.open], source, side === "new" && Boolean((entry as Tagged)[UTILITY])));
            }
          }
        }
        // A straight root's own rules, as its file has them on both sides: its utilities held, valued as before.
        rootRows.forEach((row, index) => {
          const tag = labelOf(row.from);
          for (const entry of asElementConditions([...utilities[combos.length + index]!, ...row.root.extra])) {
            const reach = readReach(entry);
            if (!reach || reach === "own" || reach.selector !== row.reach.selector) continue;
            const weight = specificity(selectorOf(entry));
            const theirs = reach.states.map((state) => `${tag}${state}`);
            const above = reach.above ? [`${reach.above} ${tag}`] : [];
            for (const landing of row.landing) {
              const held = compoundOn(landing.simples, element, classes, { element, beside });
              if (held === false) continue;
              const source = `root of ${tag} ${row.reach.selector}`;
              add(held.pseudo, boxed(entry, weight, held.pseudo, entry.at, [...theirs, ...above, ...landing.path, ...held.open], source, side === "new" && Boolean((entry as Tagged)[UTILITY])));
            }
          }
        });
      }
      // The rules that name no class that count here (rankOn), each one box of its own weight: a source of their own.
      const ranked = rankOn(
        input.elementRules.pairs,
        (side, rule, pair) => landedOn(rule, pair.byClass ? classesOn[side] : undefined),
        (rule, at) => boxed({ at: rule.at, states: [], subject: "", decls: rule.decls, order: rule.order, ...(rule.layer ? { layer: rule.layer } : {}) }, rule.weight, at.pseudo, rule.at, at.states, ELEMENT, false),
        (side, box) => boxes[side].get(box) ?? [],
        context.layers,
        reading,
      );
      for (const pseudo of new Set([...boxes.old.keys(), ...boxes.new.keys()])) {
        const a = boxes.old.get(pseudo) ?? [];
        const b = boxes.new.get(pseudo) ?? [];
        const here = { old: ranked.old.filter((item) => item.box === pseudo), new: ranked.new.filter((item) => item.box === pseudo) };
        // A box one rule alone styles: nothing competes there, and the site it comes from compares it. Its own rules
        // and the rules that name no class alone are compared at its own site.
        const bySource = new Map<string, Entry[]>();
        for (const entry of [...a, ...b, ...[...here.old, ...here.new].map((item) => item.entry as Tagged)]) {
          const source = entry[SOURCE] ?? "";
          const list = bySource.get(source);
          if (list) list.push(entry);
          else bySource.set(source, [entry]);
        }
        const groups = [...bySource];
        const reaching = (source: string) => source !== "own" && source !== ELEMENT;
        if (!groups.some(([x, gx], i) => groups.some(([y, gy], j) => i < j && (reaching(x) || reaching(y)) && touch(gx, gy)))) continue;
        const text = combos.map((combo, index) => `${sources[index] === element.site ? "" : `L${sources[index]!.line}: `}${combo.text}`).join(" | ");
        // As verify compares an element, a held utility valued as the old side values it. A change the ledger
        // allows passes, uncounted here: the sites' own comparisons count theirs. The project's base layer stands where
        // verify puts it, as one box of no weight; where that can't be read, at each place it may, said where they differ.
        let unplaced = false;
        const run = (x: Entry[], y: Entry[]) =>
          compareRanked((oldExtra, newExtra) => {
            const old = [...x, ...oldExtra];
            const next = [...y, ...newExtra];
            // Where the project's base layer may stand (verify's baselinePlaces), as a box of no weight: compared at each.
            const [first, ...rest] = baselinePlaces(context, [...old, ...next], SHIFT).map((at) => compareApart(old, next, context, { line, classes: text }, at));
            if (rest.some((other) => sameRows(other) !== sameRows(first!))) unplaced = true;
            return first!;
          }, here);
        const compared = run(a, b);
        if (unplaced) report(line, `${named}: ${BASELINE_UNPLACED}`, element.site);
        const result = compared.result;
        for (const row of compared.uncertain) report(line, uncertainReason(row, named), element.site);
        for (const when of result.cut) cut.set(conditionKey(when), when);
        for (const reason of result.unproved) report(line, `${named}: ${reason}`, element.site);
        for (const difference of result.differences) {
          for (const view of sources) touched.add(view.site.id);
          const key = JSON.stringify([pseudo, difference.theme, difference.condition, difference.prop, difference.before, difference.after]);
          if (seen.has(key)) continue;
          seen.add(key);
          found.push({
            difference: { ...difference, subject: `${label}${pseudo}${passed ? ", where a spread passes its className" : ""}` },
            when: result.conditions.get(difference.condition)!,
          });
        }
        // A sheet a Module imports is the Module's where a bundler inlines it; where one scopes it on its own, the
        // Module's classes get none of its rules. Both readings are compared, as verify compares a site's own.
        if ([...a, ...b].some(isImported)) {
          const keyOf = (row: Difference) => JSON.stringify([row.theme, row.condition, row.prop, row.before, row.after]);
          const inlined = new Set(result.differences.map(keyOf));
          const own = (entries: Tagged[]) => entries.filter((entry) => !isImported(entry));
          const props = [...new Set(run(own(a), own(b)).result.differences.filter((row) => !inlined.has(keyOf(row))).map((row) => row.prop))];
          if (props.length > 0) {
            for (const view of sources) touched.add(view.site.id);
            report(line, `${named}: where a bundler scopes a sheet a Module imports on its own, the Module's classes get none of that sheet's rules, and then this differs (${props.join(", ")})`, element.site);
          }
        }
      }
    }
    differences.push(...leastConditions(found));
    if (cut.size > 0) {
      const named = [...cut.values()].map((when) => [...when.at, ...when.states].join(" ")).join("; ");
      report(line, `more than ${COMBINED_CONDITIONS} conditions where rules reach ${labelOf(element)}: where these meet another, nothing was worked out: ${named}`, element.site);
    }
  }
  return { differences, unproved: [...unproved.values()], sites: [...touched] };
}
