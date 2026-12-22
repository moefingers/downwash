// A selector read against the class it styles: `&` for that class, what state it's in, and which
// box the declarations land on.

import { closingBracket, closingParen, splitTopLevel } from "./values.ts";

/** Where a rule applies and to what. */
export interface Target {
  /** Enclosing conditional at-rules, outermost first: `@media (hover: hover)`. */
  at: string[];
  /** States of the element itself, in the order written: `:hover`, `[data-state="open"]`. */
  states: string[];
  /** Which box: "" for the element, `::before`, ` > svg`, or a whole selector that's neither. */
  subject: string;
}

const COMBINATOR = /^\s*[>+~]\s*|^\s+/;

/** One simple selector from the start of `text`: a class, an attribute (to its closing bracket, quotes read), a pseudo, a tag or `*`. */
function readSimple(text: string): string | null {
  const first = text[0];
  if (first === ":") {
    const pseudo = /^::?[\w-]+/.exec(text);
    if (!pseudo) return null;
    const end = pseudo[0].length;
    if (text[end] === "(") {
      const close = closingParen(text, end);
      return close < 0 ? null : text.slice(0, close + 1);
    }
    return pseudo[0];
  }
  if (first === "[") {
    const close = closingBracket(text, 0);
    return close < 0 ? null : text.slice(0, close + 1);
  }
  if (first === "." || first === "#") {
    const name = /^[.#](?:\\.|[\w-])+/.exec(text);
    return name ? name[0] : null;
  }
  if (first === "*") return "*";
  const tag = /^[a-zA-Z][\w-]*/.exec(text);
  return tag ? tag[0] : null;
}

/**
 * A selector in `&` form split into the element's states and the box it lands on. A selector that
 * doesn't start at the element, such as `:where(& > :not(:last-child))`, is a subject of its own.
 */
export function readSelector(selector: string): Pick<Target, "states" | "subject"> {
  const text = selector.trim();
  const child = /^:is\(&\s*([>+~])\s*(.+)\)$/.exec(text);
  if (child && closingParen(text, 3) === text.length - 1) {
    return { states: [], subject: ` ${child[1]} ${child[2]}` };
  }
  if (!text.startsWith("&")) return { states: [], subject: text };
  let rest = text.slice(1);
  const states: string[] = [];
  while (rest.length > 0) {
    if (rest.startsWith("::")) return { states, subject: rest };
    if (COMBINATOR.test(rest)) {
      const combinator = COMBINATOR.exec(rest)![0].trim();
      const after = rest.replace(COMBINATOR, "");
      return { states, subject: combinator ? ` ${combinator} ${after}` : ` ${after}` };
    }
    const simple = readSimple(rest);
    if (!simple) return { states: [], subject: text };
    states.push(simple);
    rest = rest.slice(simple.length);
  }
  return { states, subject: "" };
}

/** The selector for a target, in `&` form. */
export function writeSelector(states: string[], subject: string): string {
  if (subject && !subject.startsWith("::") && !subject.startsWith(" ")) {
    return subject;
  }
  return `&${states.join("")}${subject}`;
}

/**
 * A selector's text with its CSS escapes decoded (`cl\61ss` is `class`), as a browser reads its names: zero, a surrogate
 * or a code point past U+10FFFF is U+FFFD.
 */
export function decoded(selector: string): string {
  const point = (code: number) => (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "�" : String.fromCodePoint(code));
  return selector.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_, hex: string | undefined, ch: string | undefined) => (hex ? point(parseInt(hex, 16)) : ch!));
}

/** A name as written, its escapes kept: a word of An+B, or `of`. */
const WORD = /(?:\\[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?|\\[^\n\r\f0-9a-fA-F]|[\w-]|[^\x00-\x7f])+/y;

/**
 * The S of an `:nth-child()` or `:nth-last-child()` argument (`An+B of S`), as written; undefined where it has none. `of` is
 * the first word after An+B and a space or a comment, read as a browser reads a name: escaped (`\6f f`) or in capitals
 * (`OF`) it's still `of`. S may follow it with no space (`odd of.x`): the grammar needs none where the tokens don't run
 * together.
 */
export function nthOf(argument: string): string | undefined {
  let apart = false;
  for (let i = 0; i < argument.length; ) {
    if (argument.startsWith("/*", i)) {
      const end = argument.indexOf("*/", i + 2);
      if (end < 0) return undefined;
      i = end + 2;
      apart = true;
      continue;
    }
    WORD.lastIndex = i;
    const word = WORD.exec(argument);
    if (word) {
      i = WORD.lastIndex;
      if (apart && decoded(word[0]).toLowerCase() === "of") return argument.slice(i).trim() || undefined;
      apart = false;
      continue;
    }
    // Past An+B's own characters, there's no `of` to find.
    if (/\s/.test(argument[i]!)) apart = true;
    else if (argument[i] === "+") apart = false;
    else return undefined;
    i++;
  }
  return undefined;
}

/** Selector specificity as one comparable number: ids, classes, types, with `&` as one class. */
export function specificity(selector: string): number {
  return best(selector.replaceAll("&", ".x"));
}

function best(list: string): number {
  return Math.max(...splitTopLevel(list, ",").map(single));
}

function single(selector: string): number {
  let total = 0;
  let rest = selector.trim();
  while (rest.length > 0) {
    const gap = /^[\s>+~]+/.exec(rest);
    if (gap) {
      rest = rest.slice(gap[0].length);
      continue;
    }
    const simple = readSimple(rest);
    if (!simple) break;
    rest = rest.slice(simple.length);
    if (simple[0] === "#") total += 1_000_000;
    else if (simple === "*") continue;
    else if (simple.startsWith("::")) total += 1;
    else if (simple[0] === "." || simple[0] === "[") total += 1_000;
    else if (simple[0] === ":") {
      const name = /^:([\w-]+)/.exec(simple)![1]!.toLowerCase();
      const args = simple.includes("(") ? simple.slice(simple.indexOf("(") + 1, -1) : "";
      if (name === "where") continue;
      if (name === "is" || name === "not" || name === "has" || name === "matches") total += best(args);
      else if (name === "nth-child" || name === "nth-last-child") {
        const of = nthOf(args);
        total += 1_000 + (of !== undefined ? best(of) : 0);
      } else if (name === "before" || name === "after" || name === "first-line" || name === "first-letter") total += 1;
      else total += 1_000;
    } else total += 1;
  }
  return total;
}

/** A class name as it appears in a stylesheet: CSS.escape's rules. */
export function escapeClass(name: string): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    const ch = name[i]!;
    const code = name.charCodeAt(i);
    if (code === 0) out += "�";
    else if ((code >= 1 && code <= 31) || code === 127) out += `\\${code.toString(16)} `;
    else if (i === 0 && /\d/.test(ch)) out += `\\${code.toString(16)} `;
    else if (i === 1 && /\d/.test(ch) && name[0] === "-") out += `\\${code.toString(16)} `;
    else if (i === 0 && ch === "-" && name.length === 1) out += `\\${ch}`;
    else if (code >= 128 || ch === "-" || ch === "_" || /[a-zA-Z0-9]/.test(ch)) out += ch;
    else out += `\\${ch}`;
  }
  return out;
}

// Conditions: when does one hold whenever another does?

const MIN_WIDTH = /^@media \(width >= (\d+(?:\.\d+)?|\.\d+)rem\)$/;
const MAX_WIDTH = /^@media \(width < (\d+(?:\.\d+)?|\.\d+)rem\)$/;

/** Whether at-rule or state `a` holds whenever `b` does. */
export function implied(a: string, b: string): boolean {
  if (a === b) return true;
  const minA = MIN_WIDTH.exec(a);
  const minB = MIN_WIDTH.exec(b);
  if (minA && minB) return Number(minB[1]) >= Number(minA[1]);
  const maxA = MAX_WIDTH.exec(a);
  const maxB = MAX_WIDTH.exec(b);
  if (maxA && maxB) return Number(maxB[1]) <= Number(maxA[1]);
  return false;
}

/** Whether two conditions can't hold at once. */
export function exclusive(a: string, b: string): boolean {
  const minA = MIN_WIDTH.exec(a);
  const maxA = MAX_WIDTH.exec(a);
  const minB = MIN_WIDTH.exec(b);
  const maxB = MAX_WIDTH.exec(b);
  if (minA && maxB) return Number(maxB[1]) <= Number(minA[1]);
  if (maxA && minB) return Number(maxA[1]) <= Number(minB[1]);
  return false;
}
