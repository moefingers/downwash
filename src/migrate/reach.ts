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

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type ts from "typescript";
import { cascadeWinners, conditionKey, type Condition, type Entry } from "../css/cascade.ts";
import { longhandsOf } from "../css/longhands.ts";
import { specificity, writeSelector } from "../css/selector.ts";
import { kindOf, readModule, type ModuleRules } from "../css/sheet.ts";
import { closingParen, mapVars, tidy } from "../css/values.ts";
import { COMBINED_CONDITIONS, settle } from "./compose.ts";
import { DEFAULT_DARK_STATE, matchesProp, moduleAt, sheetPath, siteKey } from "./config.ts";
import type { Oracle } from "./oracle.ts";
import { builtCouldReach, combinations, readSites, splitBuilt, type BuiltName, type ClassTree, type Site } from "./sites.ts";
import { compareEntries, newValues, type Difference, type Theme, type VerifyContext } from "./verify.ts";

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
      let quote = "";
      for (let i = 1; i < rest.length; i++) {
        const ch = rest[i]!;
        if (quote) {
          if (ch === "\\") i++;
          else if (ch === quote) quote = "";
        } else if (ch === "\\") i++;
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "]") {
          simple = rest.slice(0, i + 1);
          break;
        }
      }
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

/** `:global(.x)` is the `.x` the old selector named. */
const plain = (text: string) => text.replace(/:global\((\.[^()]+)\)/g, "$1");

/** A rule's selector in `&` form, `:global(…)` unwrapped. */
function selectorOf(entry: Pick<Entry, "states" | "subject">): string {
  return plain(writeSelector(entry.states, entry.subject));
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

/** How a rule reaches another element; "own" when it styles the element itself; null if it can't be read. */
function readReach(entry: Entry): Reach | "own" | null {
  if (entry.subject === "" || entry.subject.startsWith("::")) return "own";
  const selector = selectorOf(entry);
  const read = splitComplex(selector);
  const parts = read && unwrap(read, true);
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

type Tri = boolean | "unknown";

interface Element {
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
  /** Each attribute: its text when a literal, true when bare, null when an expression. */
  attributes: Map<string, string | true | null>;
  spread: boolean;
  /** Its `className` site, when it has one. */
  site?: SiteView;
  /** Whether it's the first, the last child of its parent, as far as the JSX shows. */
  first: Tri;
  last: Tri;
}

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
  /** The words its class attribute holds, and whether more it can't see join them (a prop, a Module's hashed name). */
  words: string[];
  open: boolean;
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
  /** Some combination differs between the sides: the conversion touched it. */
  changed: boolean;
}

// The proof's own pieces, handed over by verify.

export interface ReachInput {
  typescript: typeof ts;
  /** verify's context, with the layers and the file's own properties read. */
  context: VerifyContext;
  oldFile: ts.SourceFile;
  /** Each class site of the old file, with what stands in its place in the new one. */
  pairs: { site: Site; tree: ClassTree; merged: boolean }[];
  /** A site's combinations as verify reads them: Module classes, literal words, and Module reads by a computed key. */
  readModules: (
    tree: ClassTree,
    side: "old" | "new",
  ) => { classes: { binding: string; name: string }[]; plain: string[]; keyed: { binding: string; text: string }[] }[];
  /**
   * A Module class's rules on one side, or undefined when none is found, with why each sheet its Modules import
   * that wasn't read leaves them unknown.
   */
  rulesOf: (side: "old" | "new", piece: { binding: string; name: string }) => { entries: Entry[]; unread: string[] } | undefined;
  /** A word's rules in the project's stylesheet, as verify reads them (classKind); `unknown`, why a word neither defines can't be compared. */
  projectRules: (word: string) => { entries: Entry[]; unknown?: string };
  /** Whether the project's stylesheet has a class starting so whose rules style other elements than its own. */
  projectReaches: (start: string) => boolean;
  /** Whether an opaque part reads a Module. */
  isStyleRead: (text: string) => boolean;
}

export interface ReachReport {
  differences: Difference[];
  unproved: { line: number; reason: string; site?: string }[];
}

const UTILITIES = "utilities";
/** Combinations of the sites a box involves, past which it isn't compared. */
const CAP = 256;

function opaqueParts(tree: ClassTree): string[] {
  switch (tree.kind) {
    case "opaque":
      return [tree.text];
    case "literal":
      return [];
    case "maybe":
      return opaqueParts(tree.item);
    default:
      return tree.items.flatMap(opaqueParts);
  }
}

function viewOf(input: ReachInput, pair: ReachInput["pairs"][number]): SiteView {
  const { oracle } = input.context;
  const { site, tree, merged } = pair;
  const line = site.line;
  const oldCombos = combinations(site.tree);
  const newCombos = input.readModules(tree, "new");
  if (!oldCombos || oldCombos.length !== newCombos.length) return { site, line, combos: null, changed: true };
  const oldModules = input.readModules(site.tree, "old");
  const opaqueOld = opaqueParts(site.tree).some((text) => !input.isStyleRead(text));
  const opaqueNew = opaqueParts(tree).some((text) => !input.isStyleRead(text));
  const known = (word: string) => Boolean(oracle.classCss(word));
  let changed = false;
  const combos = oldCombos.map((combo, index): Combo | null => {
    const text = combo.map((leaf) => leaf.text).join(" ");
    const words = (site.merged ? oracle.merge(text) : text).split(/\s+/).filter(Boolean);
    const before = oldModules[index]!;
    const after = newCombos[index]!;
    const still = after.plain.filter(known);
    const stayed = merged && still.length > 0 ? oracle.merge(still.join(" ")).split(/\s+/).filter(Boolean) : still;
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
      changed = true;
      return null;
    }
    // A Module read by a computed key could give the element any class it holds: its rules can't be told here.
    // verify reports such a read where the site changed.
    if (before.keyed.length > 0 || after.keyed.length > 0) return null;
    const keptNew = after.plain.filter((word) => !known(word));
    // The pieces of a name built at run time are no class of their own: the name is kept as what it is.
    const { whole, built } = splitBuilt(combo);
    const pieces = new Set(combo.flatMap((leaf) => leaf.tokens).filter((token) => !whole.includes(token)));
    // Each word's rules from the project's stylesheet, Tailwind's name or not, as verify reads them.
    const sideOf = (tokens: string[], all: string[], module: { entries: Entry[]; unread: string[] }, open: boolean): Side => {
      const found = all.filter((word) => !pieces.has(word)).map((word) => input.projectRules(word));
      return {
        tokens,
        extra: [...found.flatMap((row) => row.entries), ...module.entries],
        words: all,
        open: open || built.length > 0,
        unknown: [...module.unread, ...found.flatMap((row) => (row.unknown ? [row.unknown] : []))],
        built,
      };
    };
    const view: Combo = {
      text,
      old: sideOf(words.filter(known), words, oldModule, opaqueOld || before.classes.length > 0),
      new: sideOf(stayed, [...stayed, ...keptNew], newModule, opaqueNew || after.classes.length > 0),
    };
    const same = (a: string[], b: string[]) => [...a].sort().join(" ") === [...b].sort().join(" ");
    if (!same(view.old.tokens, view.new.tokens) || JSON.stringify(view.old.extra) !== JSON.stringify(view.new.extra)) changed = true;
    return view;
  });
  return { site, line, combos, changed };
}

/** The file's JSX: every element, what each holds, and the class site on it. */
function readElements(t: typeof ts, file: ts.SourceFile, views: SiteView[], passThrough: string[]) {
  const elements = new Map<ts.Node, Element>();
  const byOpening = new Map<ts.Node, Element>();
  const kidsCache = new Map<Element, Kid[]>();
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  const elementOf = (node: ts.JsxElement | ts.JsxSelfClosingElement): Element => {
    const found = elements.get(node);
    if (found) return found;
    const opening = t.isJsxElement(node) ? node.openingElement : node;
    const tag = opening.tagName.getText(file);
    const attributes = new Map<string, string | true | null>();
    let spread = false;
    for (const property of opening.attributes.properties) {
      if (t.isJsxSpreadAttribute(property)) {
        spread = true;
        continue;
      }
      const name = property.name.getText(file);
      const init = property.initializer;
      if (!init) attributes.set(name, true);
      else if (t.isStringLiteral(init)) attributes.set(name, init.text);
      else if (t.isJsxExpression(init) && init.expression && t.isStringLiteralLike(init.expression)) attributes.set(name, init.expression.text);
      else attributes.set(name, null);
    }
    const intrinsic = isIntrinsic(tag);
    const element: Element = { node, opening, tag, intrinsic, closed: intrinsic || passThrough.includes(tag), line: lineOf(opening), attributes, spread, first: "unknown", last: "unknown" };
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
    kids.forEach((kid, index) => {
      if (!("element" in kid)) return;
      const element = kid.element;
      const side = (others: Kid[]): Tri => {
        if (kid.repeated) return "unknown";
        if (others.some((other) => "element" in other && !other.dynamic)) return false;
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
  return { all, kidsOf, elsewhere };
}

// Matching a compound against an element, as far as the file can tell.

/** The class attribute an element has on one side of one combination. */
interface Classes {
  words: string[];
  open: boolean;
}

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

const ATTRIBUTE = /^\[\s*([\w:-]+)\s*(?:([~|^$*]?=)\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s\]]+))\s*([is])?\s*)?\]$/;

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

/** Whether one simple selector holds for an element; classes undefined where the side isn't known yet. */
function simpleHolds(simple: string, element: Element, classes: Classes | undefined): Tri {
  if (simple === "*") return true;
  if (simple === "&") return "unknown";
  if (/^[a-zA-Z]/.test(simple)) return element.intrinsic ? simple.toLowerCase() === element.tag.toLowerCase() : "unknown";
  if (simple.startsWith(".")) {
    if (!classes) return "unknown";
    const name = simple.slice(1).replace(/\\(.)/g, "$1");
    if (classes.words.includes(name)) return true;
    return classes.open ? "unknown" : false;
  }
  if (simple.startsWith("#")) return simpleHolds(`[id="${simple.slice(1)}"]`, element, classes);
  if (simple.startsWith("[")) {
    const match = ATTRIBUTE.exec(simple);
    if (!match) return "unknown";
    const [, rawName, op, double, single, bare, flag] = match;
    const name = rawName!.toLowerCase();
    const wanted = (double ?? single ?? bare ?? "").replace(/\\(.)/g, "$1");
    const insensitive = flag === "i";
    if (name === "class") {
      if (!classes) return "unknown";
      const text = classes.words.join(" ");
      if (attributeMatches(op, text, wanted, insensitive)) {
        // More classes can only add to a containing match; an exact or anchored one they could break.
        return !classes.open || op === undefined || op === "~=" || op === "*=" ? true : "unknown";
      }
      return classes.open ? "unknown" : false;
    }
    if (!element.intrinsic) return "unknown";
    const jsxName = name === "for" ? "htmlFor" : name;
    const value = element.attributes.has(jsxName) ? element.attributes.get(jsxName) : element.attributes.get(rawName!);
    if (value === undefined) return element.spread ? "unknown" : false;
    if (value === null) return "unknown";
    return attributeMatches(op, value === true ? "" : value, wanted, insensitive);
  }
  if (simple.startsWith(":") && !simple.startsWith("::")) {
    const name = /^:([\w-]+)/.exec(simple)?.[1]?.toLowerCase();
    if (name === "not") return not(listHolds(argumentOf(simple), element, classes));
    if (name === "is" || name === "where" || name === "matches") return listHolds(argumentOf(simple), element, classes);
    if (name === "first-child") return element.first;
    if (name === "last-child") return element.last;
    if (name === "only-child") return and(element.first, element.last);
    return "unknown";
  }
  return "unknown";
}

/** A selector list of compounds against an element; a complex one in the list is unknown. */
function listHolds(list: string, element: Element, classes: Classes | undefined): Tri {
  const results: Tri[] = [];
  for (const item of splitList(list)) {
    const parts = splitComplex(item);
    const simples = parts && parts.length === 1 ? splitCompound(parts[0]!.compound) : null;
    results.push(simples ? simples.reduce<Tri>((held, simple) => and(held, simpleHolds(simple, element, classes)), true) : "unknown");
  }
  return or(results);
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
function compoundOn(simples: string[], element: Element, classes: Classes | undefined): { pseudo: string; open: string[] } | false {
  const open: string[] = [];
  let pseudo = "";
  for (const simple of simples) {
    if (isPseudoElement(simple) || pseudo) {
      pseudo += simple;
      continue;
    }
    const held = simpleHolds(simple, element, classes);
    if (held === false) return false;
    if (held === "unknown") open.push(simple);
  }
  return { pseudo, open };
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
          if ("element" in kid && !kid.dynamic) break;
          absent.push("element" in kid ? `no ${labelOf(kid.element)} before it` : `nothing from ${kid.unknown} before it`);
        }
      }
    }
    for (const { element, path: way } of candidates) {
      if (lastHop) {
        if (compoundOn(simples, element, undefined) !== false) landings.push({ element, path: way, simples });
        continue;
      }
      const held = compoundOn(simples, element, undefined);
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
/** On a Tailwind rule: object spreads carry it through every copy. */
const UTILITY = Symbol("utility");
type Tagged = Entry & { [SOURCE]?: string; [HELD]?: boolean; [UTILITY]?: boolean };

/**
 * Every rule on a reached element is read as one box, whatever selector it came by: its weight goes in
 * its order (weight first, then where it stands), so the cascade ranks it as written.
 */
const BOX = ":where(*)";
const WEIGHT = 1e9;
const SHIFT = 5e8;

function boxed(entry: Entry, weight: number, pseudo: string, at: string[], states: string[], source: string, held: boolean): Tagged {
  return {
    at,
    states,
    subject: `${BOX}${pseudo}`,
    decls: entry.decls,
    order: weight * WEIGHT + entry.order + SHIFT,
    ...(entry.layer ? { layer: entry.layer } : {}),
    [SOURCE]: source,
    [HELD]: held,
  };
}

/** Each list's Tailwind classes ranked together, as one stylesheet holds them. */
function jointUtilities(oracle: Oracle, lists: string[][]): Entry[][] {
  const all = [...new Set(lists.flat())];
  const start = new Map<string, number>();
  let n = 0;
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

const TW = /^--tw-/;
/** A value no declaration can have: a held utility's declaration invalid at computed-value time. */
const INVALID = "invalid-at-computed-value-time";

/**
 * A utility the conversion left as it was, on the new side, valued as the old side values it: its
 * compositions from what wins on this element now, then the old theme. Otherwise a held `space-y-4` would
 * read `var(--spacing)` where the old side read 1rem.
 */
function asBefore(prop: string, raw: string, compositions: Map<string, string>, context: VerifyContext, theme: Theme): string {
  if (TW.test(prop)) return raw;
  let invalid = false;
  const composed = mapVars(raw, (name, fallback) => {
    if (!TW.test(name)) return null;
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
  for (const [prop, winner] of cascadeWinners(entries, when, context.layers)) if (TW.test(prop)) compositions.set(prop, winner.value);
  const valued = entries.map((entry) =>
    (entry as Tagged)[HELD] ? { ...entry, decls: entry.decls.map((decl) => ({ ...decl, value: asBefore(decl.prop, decl.value, compositions, context, theme) })) } : entry,
  );
  const out = newValues(valued, when, context, theme);
  // A composition's own inputs are not compared, as on the old side (resolveCompositions).
  for (const [prop, value] of out) if (value.includes(INVALID) || TW.test(prop)) out.delete(prop);
  return out;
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
    for (const side of [combo.old, combo.new]) fromCaller.push(...jointUtilities(oracle, [side.tokens])[0]!, ...side.extra);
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
    elements.push({ ...component, node: root, opening, tag, intrinsic: true, closed: true, attributes, spread: opening.attributes.properties.some((p) => t.isJsxSpreadAttribute(p)) });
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
    const [utilities] = jointUtilities(oracle, [mine.tokens]);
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
 * Rules that reach other elements, each compared there with that element's own, old against new; what they
 * reach that the file can't show, reported. verify calls it once per file.
 */
export function checkReach(input: ReachInput): ReachReport {
  const { typescript: t, context, oldFile } = input;
  const { oracle } = context;
  const differences: Difference[] = [];
  const unproved = new Map<string, { line: number; reason: string; site?: string }>();
  /** A reason, at a line of the file as it was, about the class site there it concerns (siteKey), where there is one. */
  const report = (line: number, reason: string, view?: SiteView) => {
    const site = view ? siteKey(view.site.node, oldFile, t) : undefined;
    // One row per line, site and reason: two sites on one line with the same reason are two rows.
    unproved.set(JSON.stringify([line, site ?? null, reason]), { line, reason, ...(site !== undefined ? { site } : {}) });
  };

  const views = input.pairs.map((pair) => viewOf(input, pair));
  const { all, kidsOf, elsewhere } = readElements(t, oldFile, views, context.config.passThrough ?? []);
  const parents = new Map<Element, Element[]>();
  for (const parent of all) {
    if (!parent.closed) continue;
    for (const kid of kidsOf(parent)) {
      if ("element" in kid) parents.set(kid.element, [...(parents.get(kid.element) ?? []), parent]);
    }
  }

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
        const [utilities] = jointUtilities(oracle, [combo[side].tokens]);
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

  // Reported: what a site's rules reach that the file can't show, where the conversion touched the site.
  const hits = new Map<Element, { view: SiteView; selector: string; row: { old: Entry[]; new: Entry[] }; reach: Reach; what: string }[]>();
  const incoming = new Map<Element, { view: SiteView; from: Element; reach: Reach; landing: Landing[] }[]>();
  const holders = new Map<SiteView, Element>();
  for (const element of all) if (element.site) holders.set(element.site, element);
  for (const view of views) {
    if (!view.combos) continue;
    const rules = reachingRules(view);
    if (rules.size === 0) continue;
    const from = holders.get(view);
    for (const [selector, row] of rules) {
      const reach = row.reach;
      if (!reach) {
        if (view.changed) report(view.line, `reaches through a selector this can't follow, ${describe(selector, row)}`, view);
        continue;
      }
      if (!from) {
        const place = elsewhere.find((row) => row.view === view)?.on;
        const where = place ? `where <${place.tag}> puts ${view.site.attribute}` : "wherever this class string lands";
        if (view.changed) report(view.line, `reaches from ${where}, ${describe(selector, row)}`, view);
        continue;
      }
      const { landings, unknown } = follow(from, reach.hops, kidsOf, parents, straight);
      // One step to a component: its root is the element reached, and its file can say what that sets.
      const direct = reach.hops.length === 1 && reach.hops[0]!.combinator !== " ";
      for (const [what, components] of unknown) {
        // A component given its own classes here: those moved too, onto whatever it renders.
        const touched = view.changed || components.some((component) => component.site?.changed);
        if (!touched) continue;
        if (direct && components.length > 0 && /^<[^>]+>(?: in .*)?$/.test(what)) {
          for (const component of components) hits.set(component, [...(hits.get(component) ?? []), { view, selector, row, reach, what }]);
        } else report(view.line, `reaches ${what} ${describe(selector, row)}`, view);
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
    const [utilities] = jointUtilities(oracle, [root.tokens]);
    const followed = new Set<string>();
    for (const entry of asElementConditions([...utilities!, ...root.extra])) {
      const reach = readReach(entry);
      if (!reach || reach === "own" || followed.has(reach.selector)) continue;
      followed.add(reach.selector);
      const byElement = new Map<Element, Landing[]>();
      for (const landing of follow(from, reach.hops, kidsOf, parents, straight).landings) byElement.set(landing.element, [...(byElement.get(landing.element) ?? []), landing]);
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

  // A component reached in one step, read from its file: not reported where its root sets none of what the
  // rule sets, in any state, and no other rule of this file reaching it competes, from its site or another.
  for (const [component, list] of hits) {
    const all = (hit: (typeof list)[number]) => [...hit.row.old, ...hit.row.new];
    // Any two rules that reach it, from one site or two, rank against each other there.
    const competing = list.some((x, i) => list.some((y, j) => i < j && touch(all(x), all(y))));
    const landing = competing ? undefined : landingOf(input, component, component.site);
    for (const hit of list) {
      if (landing) {
        const simples = splitCompound(hit.reach.hops[0]!.compound);
        const lands = !simples || landing.elements.some((element) => compoundOn(simples, element, undefined) !== false);
        if (!lands || !touch(all(hit), landing.entries)) continue;
      }
      report(hit.view.line, `reaches ${hit.what} ${describe(hit.selector, hit.row)}`, hit.view);
    }
  }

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
    const cut = new Map<string, Condition>();
    const rootRows = rootIncoming.get(element) ?? [];
    for (const tuple of tuples) {
      const combos = sources.map((view, index) => view.combos![tuple[index]!]!);
      const boxes = { old: new Map<string, Tagged[]>(), new: new Map<string, Tagged[]>() };
      for (const side of ["old", "new"] as const) {
        // A straight root's own utilities sit in the same sheet as the sites', after theirs in the lists.
        const utilities = jointUtilities(oracle, [...combos.map((combo) => combo[side].tokens), ...rootRows.map((row) => row.root.tokens)]);
        const add = (pseudo: string, entry: Tagged) => boxes[side].set(pseudo, [...(boxes[side].get(pseudo) ?? []), entry]);
        const ownView = element.site;
        const ownIndex = ownView ? sources.indexOf(ownView) : -1;
        // No class site of its own: no class, unless a spread can pass one.
        const classes: Classes = ownIndex >= 0 ? { words: combos[ownIndex]![side].words, open: combos[ownIndex]![side].open } : { words: [], open: element.spread };
        if (ownIndex >= 0) {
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
              const held = compoundOn(landing.simples, element, classes);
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
              const held = compoundOn(landing.simples, element, classes);
              if (held === false) continue;
              const source = `root of ${tag} ${row.reach.selector}`;
              add(held.pseudo, boxed(entry, weight, held.pseudo, entry.at, [...theirs, ...above, ...landing.path, ...held.open], source, side === "new" && Boolean((entry as Tagged)[UTILITY])));
            }
          }
        });
      }
      for (const pseudo of new Set([...boxes.old.keys(), ...boxes.new.keys()])) {
        const a = boxes.old.get(pseudo) ?? [];
        const b = boxes.new.get(pseudo) ?? [];
        // A box one rule alone styles: nothing competes there, and the site it comes from compares it.
        const bySource = (list: Tagged[]) => {
          const out = new Map<string, Entry[]>();
          for (const entry of list) out.set(entry[SOURCE] ?? "", [...(out.get(entry[SOURCE] ?? "") ?? []), entry]);
          return out;
        };
        const groups = [...bySource([...a, ...b]).values()];
        if (groups.length < 2 || !groups.some((x, i) => groups.some((y, j) => i < j && touch(x, y)))) continue;
        const text = combos.map((combo, index) => `${sources[index] === element.site ? "" : `L${sources[index]!.line}: `}${combo.text}`).join(" | ");
        // As verify compares an element, a held utility valued as the old side values it. A change the ledger
        // allows passes, uncounted here: the sites' own comparisons count theirs.
        const result = compareEntries(a, b, context, { line, classes: text }, newSideValues);
        for (const when of result.cut) cut.set(conditionKey(when), when);
        for (const reason of result.unproved) report(line, `${labelOf(element)}: ${reason}`, element.site);
        for (const difference of result.differences) {
          const key = JSON.stringify([pseudo, difference.theme, difference.condition, difference.prop, difference.before, difference.after]);
          if (seen.has(key)) continue;
          seen.add(key);
          differences.push({ ...difference, subject: `${label}${pseudo}` });
        }
      }
    }
    if (cut.size > 0) {
      const named = [...cut.values()].map((when) => [...when.at, ...when.states].join(" ")).join("; ");
      report(line, `more than ${COMBINED_CONDITIONS} conditions where rules reach ${labelOf(element)}: where these meet another, nothing was worked out: ${named}`, element.site);
    }
  }
  return { differences, unproved: [...unproved.values()] };
}
