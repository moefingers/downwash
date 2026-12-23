// From what Tailwind wrote to what a stylesheet would: its `--tw-*` compositions worked out per
// condition, then every value put in token terms.
//
// Tailwind composes through non-inheriting custom properties: `ring-1` sets --tw-ring-shadow and
// reads the rest, and `focus-visible:ring-primary` changes a colour that base rule picks up. So a
// value is worked out for each condition from everything that applies in it, and a condition gets
// a declaration only where the rules so far don't already give that value.

import { bySubject, cascade, conditionKey, conditionsOf, entrySpecificity, holdsIn, union, type Condition, type Decl, type Entry } from "../css/cascade.ts";
import { exclusive } from "../css/selector.ts";
import { byLonghand, canonical, expand, longhandsOf, setterText } from "../css/longhands.ts";
import { lengthInRem, mapVars, reduceCalc, splitTopLevel, tidy } from "../css/values.ts";
import type { Oracle } from "./oracle.ts";

/** A condition's declarations: physical longhands, in first-set order. */
export interface Block extends Condition {
  subject: string;
  props: Map<string, string>;
}

const TW = /^--tw-/;

/** What working out a composition asks of the oracle. */
export type Compositions = Pick<Oracle, "initial" | "composed">;

/** Whether a property is one compositions are worked out from, so no rule says it (Oracle.composed). */
export const isComposition = (prop: string, oracle: Compositions) => TW.test(prop) && oracle.composed(prop);

/**
 * A condition's values with its compositions resolved. Each `--tw-*` takes the value set in this
 * condition, else the var()'s own fallback, else its registered initial value. One with none of
 * those makes the declaration invalid at computed-value time, so it's dropped, as a browser would. A `--tw-*` name
 * the elements inside inherit isn't one (Oracle.composed): a rule that sets it keeps it, and a var() of it stays as
 * written, its value whatever an element around gives.
 */
export function resolveCompositions(props: Map<string, string>, oracle: Compositions): Map<string, string> {
  const out = new Map<string, string>();
  for (const [prop, raw] of props) {
    if (isComposition(prop, oracle)) continue;
    let invalid = false;
    const value = mapVars(raw, (name, fallback) => {
      if (!isComposition(name, oracle)) return null;
      const set = props.get(name);
      if (set !== undefined) return set;
      if (fallback !== undefined) return fallback;
      const initial = oracle.initial(name);
      if (initial !== undefined) return initial;
      invalid = true;
      return "";
    });
    if (!invalid) out.set(prop, tidy(value));
  }
  return out;
}

/** Layer after layer of `color-mix(in oklab, X 100%, transparent)` is X. */
function unwrapFullMix(value: string): string {
  const open = "color-mix(in oklab, ";
  let at = value.indexOf(open);
  while (at >= 0) {
    let depth = 0;
    let end = at + 9;
    for (; end < value.length; end++) {
      if (value[end] === "(") depth++;
      else if (value[end] === ")" && --depth === 0) break;
    }
    const inner = value.slice(at + open.length, end);
    const parts = splitTopLevel(inner, ",");
    const first = parts[0] ?? "";
    if (parts.length === 2 && parts[1] === "transparent" && first.endsWith(" 100%")) {
      value = `${value.slice(0, at)}${first.slice(0, -5)}${value.slice(end + 1)}`;
      at = value.indexOf(open, at);
    } else at = value.indexOf(open, at + 1);
  }
  return value;
}

/**
 * A shadow layer that draws nothing: zero offsets, blur and spread in a fully transparent colour. Tailwind
 * writes it `0 0 #0000`; a Module that keeps a ring's place empty until focus may write it
 * `0 0 0 0 transparent`, so a transition pairs layer with layer.
 */
const ZERO = /^-?0(?:px|rem|em)?$/;
const CLEAR = /^(?:#0000|#00000000|transparent|rgba?\(0,? 0,? 0(?:,| \/) 0\))$/;
function emptyShadow(part: string): boolean {
  const words = splitTopLevel(part, " ");
  const color = words.at(-1) ?? "";
  const lengths = words.slice(0, -1);
  return lengths.length >= 2 && lengths.length <= 4 && lengths.every((word) => ZERO.test(word)) && CLEAR.test(color);
}

/** Values the reset already gives every element, so a rule needn't say them. */
export function baseline(prop: string): string | undefined {
  return /^border-(?:top|right|bottom|left)-style$/.test(prop) ? "solid" : undefined;
}

/**
 * A box's rules with what the project's base layer gives every element, as the `*` rule it stands for: in the base
 * layer, with no weight, at `order`: right after Tailwind's reset (verify's baselinePlaces), or below every rule given
 * where none is the stylesheet's.
 * Only an element gets it: a base rule on `*` doesn't reach a pseudo-element.
 */
export function onBaseline(subject: string, entries: Entry[], given: Record<string, string> | undefined, order = -2_000_000): Entry[] {
  if (!given || subject.includes("::")) return entries;
  const decls = Object.entries(given).map(([prop, value]) => ({ prop, value }));
  return decls.length > 0 ? [{ at: [], states: [], subject, decls, order, layer: "base", specificity: 0 }, ...entries] : entries;
}

/**
 * What an unset longhand of an element reads as where the project's base layer gives it (MigrateConfig.baseline):
 * its value, or undefined where a shorthand the comparison can't read by value gives it. One it doesn't give is absent.
 */
export function baselineReading(given: Record<string, string> | undefined): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const [prop, value] of Object.entries(given ?? {})) {
    for (const [part, read] of expand(canonical(prop), value)) {
      const members = longhandsOf(part);
      for (const longhand of members) out.set(longhand, members.length === 1 ? read : undefined);
    }
  }
  return out;
}

/** The base layer's declarations a rule leaves to it: none of its unconditional ones on the element sets a longhand of it. */
export function leftToBaseline(entries: Entry[], given: Record<string, string> | undefined): Decl[] {
  if (!given) return [];
  const said = new Set(
    entries
      .filter((entry) => entry.subject === "" && entry.at.length === 0 && entry.states.length === 0)
      .flatMap((entry) => entry.decls.flatMap((decl) => longhandsOf(decl.prop))),
  );
  // In longhands where they read by value, as a rule's entries are.
  return Object.entries(given)
    .map(([prop, value]) => expand(canonical(prop), value))
    .filter((parts) => parts.every(([part]) => longhandsOf(part).every((longhand) => !said.has(longhand))))
    .flatMap((parts) => parts.map(([prop, value]) => ({ prop, value })));
}

/** Clean what a composition leaves behind: empty shadows, full mixes, percent opacity. */
export function settle(prop: string, value: string): string {
  let out = tidy(reduceCalc(unwrapFullMix(value)));
  if (prop === "box-shadow") {
    const parts = splitTopLevel(out, ",").map(tidy).filter((part) => !emptyShadow(part));
    out = parts.length > 0 ? parts.join(", ") : "none";
  }
  if (prop === "opacity" && out.endsWith("%")) {
    out = String(Number(out.slice(0, -1)) / 100);
  }
  if (prop === "transition-property") {
    out = splitTopLevel(out, ",")
      .filter((name) => !TW.test(name) && name !== "-webkit-backdrop-filter")
      .join(", ");
  }
  if (/^grid-template-(?:columns|rows)$/.test(prop)) out = out.replace(/^repeat\(1, (minmax\(0, 1fr\))\)$/, "$1");
  // A zero is a zero. A custom property keeps its unit: what reads it may multiply it.
  if (!prop.startsWith("--")) {
    out = splitTopLevel(out, " ").map((part) => (/^-?0(?:px|rem|em)$/.test(part) ? "0" : part)).join(" ");
  }
  return out;
}

/** Values for a list of entries, per box and condition, before any token mapping. */
export function valuesIn(entries: Entry[], when: Condition, oracle: Compositions): Map<string, string> {
  return valuesAt(entries, when, oracle);
}

export function blocksOf(entries: Entry[], oracle: Compositions): Block[] {
  const blocks: Block[] = [];
  for (const [subject, list] of bySubject(entries)) {
    for (const condition of conditionsOf(list)) {
      blocks.push({ ...condition, subject, props: valuesAt(list, condition, oracle) });
    }
  }
  return blocks;
}

// A prefix the build adds beside its twin with the same value doesn't come out of the cascade (withoutBuildTwins), so
// it isn't written; one alone, or with a value of its own, is written as it is.
function valuesAt(list: Entry[], when: Condition, oracle: Compositions): Map<string, string> {
  const resolved = resolveCompositions(cascade(list, when), oracle);
  const out = new Map<string, string>();
  for (const [prop, value] of resolved) out.set(prop, settle(prop, value));
  return out;
}

/**
 * What to declare on top of `have` so every longhand ends as `want` gives it, both being declarations in the
 * order they apply. A declaration goes in where some longhand it wins isn't already set that way: by `have`,
 * by the reset (baseline), or by a shorthand just written ahead of it. A longhand `have` sets and `want`
 * doesn't goes back to its initial value.
 */
function needed(have: Map<string, string>, want: Map<string, string>): Decl[] {
  const state = new Map<string, string>();
  for (const [longhand, setter] of byLonghand(have)) state.set(longhand, setterText(setter, longhand));
  const wanted = [...want];
  const last = new Map<string, number>();
  wanted.forEach(([prop], index) => {
    for (const longhand of longhandsOf(prop)) last.set(longhand, index);
  });
  const out: Decl[] = [];
  wanted.forEach(([prop, value], index) => {
    const setter = byLonghand([[prop, value]]);
    const missing = [...setter].some(([longhand, one]) => last.get(longhand) === index && (state.get(longhand) ?? baseline(longhand)) !== setterText(one, longhand));
    if (!missing) return;
    out.push({ prop, value });
    for (const [longhand, one] of setter) state.set(longhand, setterText(one, longhand));
  });
  const gone = new Set([...state.keys()].filter((longhand) => !last.has(longhand)));
  for (const [prop] of have) {
    const members = longhandsOf(prop).filter((longhand) => gone.has(longhand));
    if (members.length === 0) continue;
    if (members.length === longhandsOf(prop).length) out.push({ prop, value: "initial" });
    else for (const longhand of members) out.push({ prop: longhand, value: "initial" });
    for (const longhand of members) gone.delete(longhand);
  }
  return out;
}

/** A value's token form, or the value itself. */
export type TokenMap = (prop: string, value: string, condition: Condition & { subject: string }) => string;

/** Whether a subject is past the element: another element, which a second such subject may name too (`& h2 + *` and `& p`). */
export const isPast = (subject: string) => subject !== "" && !subject.startsWith("::");

const longhandsSet = (entry: Pick<Entry, "decls">) => new Set(entry.decls.flatMap((decl) => longhandsOf(decl.prop)));

/**
 * The subjects past the element whose rules can't be written subject by subject: one's rule comes between two of
 * another's, sets a longhand the later one sets, and doesn't outweigh it, so on an element both name the order decides.
 * With each, every subject that sets a longhand with it, and theirs.
 */
function interleaved(entries: Entry[]): Set<string> {
  const past = entries.filter((entry) => isPast(entry.subject)).map((entry) => ({ subject: entry.subject, sets: longhandsSet(entry), weight: entrySpecificity(entry) }));
  const meet = (a: Set<string>, b: Set<string>) => [...a].some((longhand) => b.has(longhand));
  const out = new Set<string>();
  const begun = new Map<string, number>();
  past.forEach((later, index) => {
    const first = begun.get(later.subject);
    if (first === undefined) begun.set(later.subject, index);
    else if (past.slice(first + 1, index).some((between) => between.subject !== later.subject && between.weight <= later.weight && meet(between.sets, later.sets))) out.add(later.subject);
  });
  let size = 0;
  while (size !== out.size) {
    size = out.size;
    const theirs = new Set(past.filter((row) => out.has(row.subject)).flatMap((row) => [...row.sets]));
    for (const row of past) if (meet(row.sets, theirs)) out.add(row.subject);
  }
  return out;
}

/**
 * The rules to write for a list of entries: values mapped to tokens, then only what each condition
 * needs on top of the rules before it. Two conditions at once can need a rule of their own, when
 * each sets a different part of one composition, and those are added at the end. Subjects whose order
 * against each other decides (interleaved) keep every rule, in the order given (writeInOrder).
 */
export function writeRules(entries: Entry[], oracle: Compositions, map: TokenMap): Entry[] {
  const out: Entry[] = [];
  const mixed = interleaved(entries);
  for (const [subject, list] of bySubject(entries.filter((entry) => !mixed.has(entry.subject)))) {
    const mapped = (when: Condition): Map<string, string> => {
      const values = valuesAt(list, when, oracle);
      for (const [prop, value] of values) values.set(prop, map(prop, value, { ...when, subject }));
      return values;
    };
    const emitted: Entry[] = [];
    const add = (when: Condition) => {
      const decls = needed(cascade(emitted, when), mapped(when));
      if (decls.length > 0) emitted.push({ ...when, subject, decls, order: emitted.length });
    };
    const conditions = conditionsOf(list);
    for (const when of conditions) add(when);
    for (const when of combinations(conditions)) add(when);
    out.push(...emitted);
  }
  out.push(...writeInOrder(entries.filter((entry) => mixed.has(entry.subject)), oracle, map));
  return out.map((entry, order) => ({ ...entry, order }));
}

/**
 * The rules for subjects that may name one element, each where it stands: a rule says what it sets, valued in its
 * condition, though a rule before it gives its subject the same, since another subject's may come between. What a
 * later rule of the same subject and condition sets again is left to that one.
 */
function writeInOrder(entries: Entry[], oracle: Compositions, map: TokenMap): Entry[] {
  const emitted: Entry[] = [];
  const lists = bySubject(entries);
  const write = (subject: string, when: Condition, own: Set<string>, whole: boolean) => {
    const want = valuesAt(lists.get(subject)!, when, oracle);
    for (const [prop, value] of want) want.set(prop, map(prop, value, { at: when.at, states: when.states, subject }));
    const more = whole ? needed(cascade(emitted.filter((entry) => entry.subject === subject), when), want) : [];
    const written = new Set<string>();
    const decls: Decl[] = [];
    for (const [prop, value] of want) {
      const members = longhandsOf(prop);
      // One that sets a longhand of a shorthand just written goes after it, as the cascade applies them.
      if (!members.some((longhand) => own.has(longhand) || written.has(longhand)) && !more.some((decl) => decl.prop === prop)) continue;
      decls.push({ prop, value });
      for (const longhand of members) written.add(longhand);
    }
    // What goes back to its initial value here (needed).
    decls.push(...more.filter((decl) => !want.has(decl.prop)));
    if (decls.length > 0) emitted.push({ at: when.at, states: when.states, subject, decls, order: emitted.length });
  };
  entries.forEach((entry, index) => {
    const again = entries.slice(index + 1).filter((later) => later.subject === entry.subject && conditionKey(later) === conditionKey(entry));
    const own = longhandsSet(entry);
    for (const later of again) for (const longhand of longhandsSet(later)) own.delete(longhand);
    write(entry.subject, entry, own, again.length === 0);
  });
  for (const [subject, list] of lists) for (const when of combinations(conditionsOf(list))) write(subject, when, new Set(), true);
  return emitted;
}

/** How many of an element's conditions are combined with each other; past it, the rest are cut. */
export const COMBINED_CONDITIONS = 10;

/** Each set of two or three conditions that can hold at once, and isn't already written. */
export function combinations(conditions: Condition[]): Condition[] {
  return combine(conditions).combinations;
}

/**
 * The combinations of an element's first ten conditions, two or three at once, and the conditions past
 * the tenth that weren't combined at all: what holds where one of those meets another is never worked out.
 */
export function combine(conditions: Condition[]): { combinations: Condition[]; cut: Condition[] } {
  // Each distinct condition once: one both sides of a comparison name is still one condition.
  const distinct = new Map<string, Condition>();
  for (const c of conditions) if (c.at.length + c.states.length > 0 && !distinct.has(conditionKey(c))) distinct.set(conditionKey(c), c);
  const all = [...distinct.values()];
  const parts = all.slice(0, COMBINED_CONDITIONS);
  const cut = all.slice(COMBINED_CONDITIONS);
  const seen = new Set(conditions.map(conditionKey));
  const out: Condition[] = [];
  const consider = (group: Condition[]) => {
    const atoms = group.flatMap((c) => c.at);
    if (atoms.some((a, i) => atoms.some((b, j) => i !== j && exclusive(a, b)))) return;
    const when = union(group);
    const key = conditionKey(when);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(when);
  };
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      consider([parts[i]!, parts[j]!]);
      for (let k = j + 1; k < parts.length; k++) consider([parts[i]!, parts[j]!, parts[k]!]);
    }
  }
  return { combinations: out, cut };
}

/** A composition value a class sets that nothing in its list reads. */
export function orphans(tokens: string[], oracle: Oracle): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    // Every class is read first: one may register what another sets.
    const all = tokens.flatMap((other) => (oracle.classCss(other)?.entries ?? []).flatMap((entry) => entry.decls));
    const decls = (oracle.classCss(token)?.entries ?? []).flatMap((entry) => entry.decls);
    if (decls.length === 0 || !decls.every((decl) => isComposition(decl.prop, oracle))) continue;
    const written = decls.map((decl) => decl.prop);
    const reader = all.some(
      (decl) => !isComposition(decl.prop, oracle) && reads(decl.value, written, all),
    );
    if (!reader) out.push(token);
  }
  return out;
}

function reads(value: string, names: string[], all: Decl[], seen = new Set<string>()): boolean {
  if (names.some((name) => value.includes(`var(${name}`))) return true;
  for (const decl of all) {
    if (!TW.test(decl.prop) || seen.has(decl.prop)) continue;
    if (value.includes(`var(${decl.prop}`)) {
      seen.add(decl.prop);
      if (reads(decl.value, names, all, seen)) return true;
    }
  }
  return false;
}

// Token mapping.

const STEP_NAMES = new Set([
  0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 20, 24, 28, 32,
]);

const FONT_SIZES: Record<string, string> = {
  "0.5625": "4xs",
  "0.625": "3xs",
  "0.6875": "2xs",
  "0.75": "xs",
  "0.875": "sm",
  "1": "base",
  "1.125": "lg",
  "1.25": "xl",
  "1.5": "2xl",
  "1.875": "3xl",
  "2.25": "4xl",
  "3": "5xl",
  "3.75": "6xl",
  "4.5": "7xl",
  "6": "8xl",
  "8": "9xl",
};

const DURATIONS: Record<string, string> = {
  "75ms": "instant",
  "150ms": "fast",
  "200ms": "normal",
  "300ms": "slow",
  "500ms": "slower",
};

const PAD = /^padding-(?:top|right|bottom|left)$/;
const GAP = /^(?:margin-(?:top|right|bottom|left)|row-gap|column-gap)$/;

/** Hairlines stay in px, outside the scale and the levers: 2px of hairline isn't a size to scale. */
const HAIRLINE_REM = 2 / 16;

function spaceToken(value: string, family: "pad" | "gap"): string | undefined {
  const length = lengthInRem(value);
  if (!length) return undefined;
  if (length.rem === 0) return "0";
  const size = Math.abs(length.rem);
  const step = size / 0.25;
  if (STEP_NAMES.has(step)) {
    const token = `var(--${family}-${String(step).replace(".", "_")})`;
    return length.rem < 0 ? `calc(${token} * -1)` : token;
  }
  if (length.unit === "px" && size <= HAIRLINE_REM) return value;
  return `calc(${Number(length.rem.toFixed(5))}rem * var(--${family}-scale))`;
}

function fontSizeToken(value: string): string | undefined {
  const length = lengthInRem(value);
  if (!length) return undefined;
  const name = FONT_SIZES[String(length.rem)];
  return name ? `var(--text-${name})` : `calc(${Number(length.rem.toFixed(5))}rem * var(--text-scale))`;
}

const ICON_SIZES: Record<string, string> = {
  "0.75": "xs",
  "0.875": "sm",
  "1": "md",
  "1.25": "lg",
  "1.5": "xl",
};

/** An icon's width or height on the icon scale, so the icon lever reaches it. */
export function iconToken(prop: string, value: string): string {
  if (prop !== "width" && prop !== "height") return value;
  const length = lengthInRem(value);
  const name = length && ICON_SIZES[String(length.rem)];
  return name ? `var(--icon-size-${name})` : value;
}

/** Downwash's map from a plain value to a token, by property. */
export function downwashToken(prop: string, value: string): string {
  if (PAD.test(prop)) return spaceToken(value, "pad") ?? value;
  if (GAP.test(prop)) return spaceToken(value, "gap") ?? value;
  if (prop === "font-size") return fontSizeToken(value) ?? value;
  if (prop === "transition-duration" || prop === "animation-duration") {
    const name = DURATIONS[value];
    return name ? `var(--duration-${name})` : value;
  }
  return value;
}

/** Tailwind's theme names that Downwash holds under another name. */
const RENAMED: [RegExp, (match: RegExpExecArray) => string][] = [
  [/^--text-(.+)--line-height$/, (m) => `--text-${m[1]}-leading`],
  [/^--default-transition-duration$/, () => "--duration-fast"],
  [/^--default-transition-timing-function$/, () => "--ease-default"],
];

/**
 * The custom properties a file sets for itself: a style object's `"--x": …` and `setProperty("--x", …)`.
 * Their value is the element's own at run time, so they stay as written even where the theme holds the
 * same name (a chart that sets `--color-border` per series, beside the theme's `--color-border`).
 */
export function ownProperties(source: string): Set<string> {
  const own = new Set<string>();
  for (const match of source.matchAll(/["'`](--[\w-]+)["'`]\s*:/g)) own.add(match[1]!);
  for (const match of source.matchAll(/setProperty\(\s*["'`](--[\w-]+)["'`]/g)) own.add(match[1]!);
  return own;
}

/**
 * Put a value's var()s on the new token set: a name the new tokens hold stays or is renamed to its
 * new name, a name only the old theme holds is replaced by its value, and anything else, such as a
 * property a component sets for itself (`own`), stays as written.
 */
export function onNewTokens(
  value: string,
  known: Set<string>,
  theme: (name: string) => string | undefined,
  own: Set<string> = new Set(),
): string {
  // A text size's line height is the ratio the theme gives (`calc(1 / 0.75)`), kept as written: reduced,
  // it would be a rounded decimal (1.333333) that no reader recognises as the size's own leading.
  let ratio = false;
  const mapped = mapVars(value, (name) => {
    if (own.has(name)) return null;
    for (const [pattern, rename] of RENAMED) {
      const match = pattern.exec(name);
      if (match && known.has(rename(match))) return `var(${rename(match)})`;
    }
    if (known.has(name)) return null;
    const held = theme(name) ?? null;
    if (held && LEADING.test(name) && RATIO.test(held)) ratio = true;
    return held;
  });
  return ratio ? mapped : reduceCalc(mapped);
}

const LEADING = /^--text-[\w-]+--line-height$/;
const RATIO = /^calc\(\s*(?:\d+(?:\.\d+)?|\.\d+)\s*\/\s*(?:\d+(?:\.\d+)?|\.\d+)\s*\)$/;

/** Whether a rule set holds in a condition: used by callers comparing a whole site. */
export function effectiveAt(entries: Entry[], when: Condition, subject: string): Map<string, string> {
  return cascade(
    entries.filter((entry) => entry.subject === subject && holdsIn(entry, when)),
    when,
  );
}

export { conditionsOf, conditionKey };
