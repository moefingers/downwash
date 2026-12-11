// What a set of rules gives one class, condition by condition: the cascade, run by hand.

import { implied, specificity, writeSelector, type Target } from "./selector.ts";
import { byLonghand, canonical, expand, longhandsOf, setterText, withoutBuildTwins } from "./longhands.ts";

export interface Decl {
  prop: string;
  value: string;
  /** Written `!important`. Absent for a normal declaration. */
  important?: boolean;
}

/** A rule read against the class it styles. */
export interface Entry extends Target {
  decls: Decl[];
  /** Position among the rules for this element, where specificity ties. */
  order: number;
  /** The cascade layer the rule sits in, dotted when nested (`ui`, `a.b`). Absent for an unlayered rule. */
  layer?: string;
  /**
   * The selector's weight, where its states and subject don't say it: a rule that names no class (`article p`),
   * read on an element it matched. Absent, it's read from them.
   */
  specificity?: number;
}

/** Cascade layers lowest first, as the stylesheets first name them. */
export type LayerOrder = readonly string[];

/** One state of the world a value can differ in. */
export interface Condition {
  at: string[];
  states: string[];
}

export function conditionKey({ at, states }: Condition): string {
  return JSON.stringify([[...at].sort(), [...states].sort()]);
}

/** Whether every part of `rule` holds whenever `when` does. */
export function holdsIn(rule: Condition, when: Condition): boolean {
  return (
    rule.at.every((a) => when.at.some((b) => implied(a, b))) &&
    rule.states.every((a) => when.states.some((b) => implied(a, b)))
  );
}

export function entrySpecificity(entry: Pick<Entry, "states" | "subject" | "specificity">): number {
  return entry.specificity ?? specificity(writeSelector(entry.states, entry.subject));
}

/**
 * Whether one declaration wins over another for a longhand both set, as cascadeWinners ranks them: importance,
 * then layer (reversed for important ones), then specificity, then order.
 */
export function outranks(a: { entry: Entry; decl: Decl }, b: { entry: Entry; decl: Decl }, layers?: LayerOrder): boolean {
  const important = Number(Boolean(a.decl.important)) - Number(Boolean(b.decl.important));
  if (important !== 0) return important > 0;
  if (layers) {
    const layer = compareLayers(a.entry.layer, b.entry.layer, layers);
    if (layer !== 0) return a.decl.important ? layer < 0 : layer > 0;
  }
  const weight = entrySpecificity(a.entry) - entrySpecificity(b.entry);
  return weight !== 0 ? weight > 0 : a.entry.order > b.entry.order;
}

/**
 * How two layers rank for normal declarations: below zero when `a` is the lower. A layer's own rules sit
 * above its sublayers', so an unlayered rule sits above every layer. A name the order doesn't hold
 * ranks above every name it does, as a name first seen later would.
 */
export function compareLayers(a: string | undefined, b: string | undefined, order: LayerOrder): number {
  const x = a ? a.split(".") : [];
  const y = b ? b.split(".") : [];
  for (let i = 0; ; i++) {
    const xDone = i >= x.length;
    const yDone = i >= y.length;
    if (xDone && yDone) return 0;
    if (xDone) return 1;
    if (yDone) return -1;
    if (x[i] === y[i]) continue;
    const rank = (path: string[]) => {
      const at = order.indexOf(path.slice(0, i + 1).join("."));
      return at < 0 ? order.length : at;
    };
    return rank(x) - rank(y) || (x[i]! < y[i]! ? -1 : 1);
  }
}

/** The rules that apply in a condition, in the order the cascade applies their normal declarations. */
export function applying(entries: Entry[], when: Condition, layers?: LayerOrder): Entry[] {
  return entries
    .filter((entry) => holdsIn(entry, when))
    .map((entry) => ({ entry, spec: entrySpecificity(entry) }))
    .sort((a, b) => (layers ? compareLayers(a.entry.layer, b.entry.layer, layers) : 0) || a.spec - b.spec || a.entry.order - b.entry.order)
    .map(({ entry }) => entry);
}

/** A longhand's winning value, and whether the declaration that won was important. */
export interface Winner {
  value: string;
  important: boolean;
}

/**
 * The declarations that win in a condition, each longhand going to the highest-ranked declaration that sets
 * it, itself or through a shorthand: importance first, then layer (given an order: unlayered on top for
 * normal declarations, at the bottom for important ones, the layers between reversed too), then
 * specificity, then order. A family read by value comes as its physical longhands, an alias as the
 * property it names, any other shorthand as itself; one that a later declaration overrides wholly is gone.
 * In the map's order, each sits where the cascade applies it, so applying them in that order gives every
 * longhand its winner. A shorthand is followed by the longhands of it that something later won.
 */
export function cascadeWinners(entries: Entry[], when: Condition, layers?: LayerOrder): Map<string, Winner> {
  const decls: { entry: Entry; spec: number; position: number; index: number; decl: Decl }[] = [];
  entries.forEach((entry, position) => {
    if (!holdsIn(entry, when)) return;
    const spec = entrySpecificity(entry);
    // A prefix the build adds is dropped where its twin says the same in this rule (withoutBuildTwins).
    withoutBuildTwins(entry.decls).forEach((decl, index) => decls.push({ entry, spec, position, index, decl }));
  });
  decls.sort((a, b) => {
    const important = Number(Boolean(a.decl.important)) - Number(Boolean(b.decl.important));
    if (important !== 0) return important;
    if (layers) {
      const layer = compareLayers(a.entry.layer, b.entry.layer, layers);
      if (layer !== 0) return a.decl.important ? -layer : layer;
    }
    return a.spec - b.spec || a.entry.order - b.entry.order || a.position - b.position || a.index - b.index;
  });
  const applied: { prop: string; winner: Winner }[] = [];
  for (const { decl } of decls) {
    for (const [prop, value] of expand(canonical(decl.prop), decl.value)) {
      applied.push({ prop, winner: { value, important: Boolean(decl.important) } });
    }
  }
  // A declaration keeps its place while it is the last to set some longhand.
  const last = new Map<string, number>();
  applied.forEach(({ prop }, index) => {
    for (const longhand of longhandsOf(prop)) last.set(longhand, index);
  });
  const props = new Map<string, Winner>();
  applied.forEach(({ prop, winner }, index) => {
    if (!longhandsOf(prop).some((longhand) => last.get(longhand) === index)) return;
    props.delete(prop);
    props.set(prop, winner);
  });
  return props;
}

/** The winning declarations' values in a condition (see cascadeWinners). */
export function cascade(entries: Entry[], when: Condition, layers?: LayerOrder): Map<string, string> {
  const props = new Map<string, string>();
  for (const [prop, { value }] of cascadeWinners(entries, when, layers)) props.set(prop, value);
  return props;
}

/**
 * What sets each longhand in a condition, as it compares: two rule sets give an element the same thing
 * where the same declaration wins every longhand (see setterText).
 */
export function cascadeLonghands(entries: Entry[], when: Condition, layers?: LayerOrder): Map<string, string> {
  const out = new Map<string, string>();
  for (const [longhand, setter] of byLonghand(cascade(entries, when, layers))) out.set(longhand, setterText(setter, longhand));
  return out;
}

/** Entries grouped by the box they land on, in first-appearance order. */
export function bySubject(entries: Entry[]): Map<string, Entry[]> {
  const out = new Map<string, Entry[]>();
  for (const entry of entries) {
    const list = out.get(entry.subject);
    if (list) list.push(entry);
    else out.set(entry.subject, [entry]);
  }
  return out;
}

/** The distinct conditions a list of entries is written under, in first-appearance order. */
export function conditionsOf(entries: Entry[]): Condition[] {
  const seen = new Map<string, Condition>();
  for (const { at, states } of entries) {
    const key = conditionKey({ at, states });
    if (!seen.has(key)) seen.set(key, { at, states });
  }
  return [...seen.values()];
}

/** A condition built from several: all of them at once. */
export function union(conditions: Condition[]): Condition {
  const at: string[] = [];
  const states: string[] = [];
  for (const condition of conditions) {
    for (const a of condition.at) if (!at.includes(a)) at.push(a);
    for (const s of condition.states) if (!states.includes(s)) states.push(s);
  }
  return { at, states };
}
