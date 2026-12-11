// Names for a draft's placeholders. A namer, person or model, returns a map of placeholder to name;
// this checks it and applies it. It can't change a value, a word or any logic, because all it holds
// is names.

import { UTILITY_SHAPED } from "../check/classes.ts";
import type { Draft } from "./translate.ts";

const CAMEL = /^[a-z][a-zA-Z0-9]*$/;

export function nameProblems(draft: Draft, names: Record<string, string>): string[] {
  const problems: string[] = [];
  // Only new rules take a name: one written under a class the Module already held keeps that one.
  const ids = new Set(draft.rules.map((rule) => rule.id));
  const held = new Set([...draft.moduleClasses, ...draft.joined.map((rule) => rule.name)]);
  const seen = new Map<string, string>();
  for (const id of ids) {
    if (!(id in names)) problems.push(`${id} has no name`);
  }
  for (const [id, name] of Object.entries(names)) {
    if (!ids.has(id)) problems.push(`${id} isn't in this draft`);
    if (!CAMEL.test(name)) problems.push(`${name} isn't camelCase`);
    if (UTILITY_SHAPED.test(name)) problems.push(`${name} is shaped like a utility class`);
    const other = seen.get(name);
    if (other) problems.push(`${name} names both ${other} and ${id}`);
    seen.set(name, id);
    if ((held.has(name) || new RegExp(`\\.${name}\\b`).test(draft.moduleCss)) && !ids.has(name)) {
      problems.push(`${name} is already a class in this Module`);
    }
  }
  return problems;
}

/** The draft with its names in, or an error listing what's wrong with them. */
export function applyNames(draft: Draft, names: Record<string, string>): Draft {
  const problems = nameProblems(draft, names);
  if (problems.length > 0) throw new Error(`names refused:\n- ${problems.join("\n- ")}`);
  const rename = (id: string) => names[id] ?? id;
  const output = draft.output.replace(
    new RegExp(`\\b${draft.binding}\\.(c\\d+)\\b`, "g"),
    (whole, id: string) => (names[id] ? `${draft.binding}.${names[id]}` : whole),
  );
  // Only in what the draft added: what the Module held before stays as it was, whatever it says.
  const before = draft.moduleCss.startsWith(draft.moduleBefore) ? draft.moduleBefore : "";
  const added = draft.moduleCss.slice(before.length).replace(/\.(c\d+)\b/g, (whole, id: string) => (names[id] ? `.${names[id]}` : whole));
  return {
    ...draft,
    output,
    moduleCss: before + added,
    rules: draft.rules.map((rule) => ({
      ...rule,
      id: rename(rule.id),
      css: rule.css.replace(/\.(c\d+)\b/, (whole, id: string) => (names[id] ? `.${names[id]}` : whole)),
    })),
    unfactored: draft.unfactored.map((row) => ({ ...row, names: row.names.map(rename) })),
  };
}

function words(name: string): string[] {
  return name.split(/(?=[A-Z])/).map((word) => word.toLowerCase());
}

const LOOKS = new Set(["bold", "small", "large", "big", "tiny", "red", "green", "blue", "amber", "gray", "grey", "muted", "faint", "thin", "thick", "round", "rounded", "flex", "centered", "dark", "light", "uppercase"]);
const GENERIC = new Set(["wrapper", "container", "inner", "outer", "box", "div", "element", "style", "class", "misc", "thing"]);
const STATES = new Set(["open", "closed", "selected", "active", "inactive", "focused", "disabled", "expanded", "collapsed", "current", "loading", "pending", "overdue", "hidden", "checked", "dragging", "highlighted"]);
/** A variant's name, which no element is by itself. Not `error`, `primary` or `ghost`: an element can be one. */
const VARIANTS = new Set(["destructive", "default"]);
const SYNONYMS: [string, string][] = [
  ["head", "header"],
  ["title", "heading"],
  ["btn", "button"],
  ["img", "image"],
  ["info", "information"],
  ["desc", "description"],
];

const NOT_CONTROLS = new Set(["div", "span", "p", "li", "ul", "ol", "tr", "td", "th", "section", "h1", "h2", "h3", "h4", "h5", "h6", "article", "aside", "header", "footer", "nav", "main", "dl", "dt", "dd", "label"]);

/** A name to send back, and why: mechanical, so it finds what a reader wouldn't look for. */
export interface NameFlag {
  id: string;
  name: string;
  reason: string;
}

/**
 * How two names are too alike for a reader, if they are. `columnHead` beside `columnHeader` is; `detail`
 * beside `detailRow` isn't. A plural (`action` beside `actions`) or a trailing capital counts only when
 * `strict`: two new names were chosen together, but a new name beside one the Module already holds reads
 * as that one.
 */
function alike(a: string, b: string, strict: boolean): "close" | "plural" | "words" | "synonym" | undefined {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const extra = long.slice(short.length);
  if (long.startsWith(short) && extra.length > 0) {
    const plural = /^(?:s|es)$/.test(extra);
    if (strict && plural) return "plural";
    if (strict && /^[a-zA-Z]$/.test(extra)) return "close";
    if (extra.length <= 3 && /^[a-z]/.test(extra) && !plural) return "close";
  }
  if (strict && short.endsWith("y") && long === `${short.slice(0, -1)}ies`) return "plural";
  const wa = words(a);
  const wb = words(b);
  if (wa.length > 1 && wa.join() !== wb.join() && [...wa].sort().join() === [...wb].sort().join()) return "words";
  for (const [x, y] of SYNONYMS) {
    const swap = (list: string[]) => list.map((word) => (word === x ? y : word)).join();
    if (wa.join() !== wb.join() && (swap(wa) === wb.join() || swap(wb) === wa.join())) return "synonym";
  }
  return undefined;
}

/** The values a rule's own selectors test on a data attribute: `destructive` in `[data-variant="destructive"]`. */
function dataValues(css: string): { attribute: string; value: string }[] {
  return [...css.matchAll(/\[data-([\w-]+)=["']?([\w-]+)["']?\]/g)].map((match) => ({ attribute: match[1]!, value: match[2]! }));
}

/**
 * Names a script can tell are wrong or too close to another: near-duplicates in the file or beside the
 * Module's own names, a name its own rule or element contradicts, a name that says how something looks,
 * and a state's or a variant's name on a rule that's always on.
 */
export function nameFlags(draft: Draft, names: Record<string, string>): NameFlag[] {
  const flags: NameFlag[] = [];
  const entries = Object.entries(names);
  const rules = new Map(draft.rules.map((rule) => [rule.id, rule]));
  const held = [...new Set([...draft.moduleClasses, ...draft.joined.map((rule) => rule.name)])];
  for (let i = 0; i < entries.length; i++) {
    const [idA, a] = entries[i]!;
    for (let j = i + 1; j < entries.length; j++) {
      const [idB, b] = entries[j]!;
      const how = alike(a, b, false);
      if (how === "close") flags.push({ id: idB, name: b, reason: `too close to ${a}: a reader can't tell them apart` });
      if (how === "words") flags.push({ id: idB, name: b, reason: `the same words as ${a}` });
      if (how === "synonym") flags.push({ id: idB, name: b, reason: `says the same as ${a}` });
    }
    // Beside the names the Module already holds, which a namer didn't choose and may not have seen.
    for (const name of held) {
      if (name === a) continue;
      const how = alike(name, a, true);
      const there = `.${name}, which the Module already has`;
      if (how === "close") flags.push({ id: idA, name: a, reason: `too close to ${there}: a reader can't tell them apart` });
      if (how === "plural") flags.push({ id: idA, name: a, reason: `differs from ${there}, only by a plural: a reader takes one for the other` });
      if (how === "words") flags.push({ id: idA, name: a, reason: `the same words as ${there}` });
      if (how === "synonym") flags.push({ id: idA, name: a, reason: `says the same as ${there}` });
    }
    const rule = rules.get(idA);
    const nameWords = words(a);
    const last = nameWords.at(-1)!;
    for (const word of nameWords) {
      if (LOOKS.has(word)) flags.push({ id: idA, name: a, reason: `"${word}" says how it looks, not what it is` });
      if (GENERIC.has(word)) flags.push({ id: idA, name: a, reason: `"${word}" says nothing about what it is` });
    }
    if (/\d$/.test(a)) flags.push({ id: idA, name: a, reason: "a number says nothing unless the interface has it" });
    if (!rule) continue;
    const tags = rule.uses.map((use) => use.tag).filter((tag): tag is string => Boolean(tag));
    const plain = tags.filter((tag) => /^[a-z]/.test(tag));
    const css = rule.css;
    if (last === "icon" && plain.length > 0 && plain.every((tag) => tag !== "svg" && tag !== "img")) {
      flags.push({ id: idA, name: a, reason: `says icon, on <${plain[0]}>` });
    }
    if (last === "button" && plain.length > 0 && plain.every((tag) => NOT_CONTROLS.has(tag))) {
      flags.push({ id: idA, name: a, reason: `says button, on <${plain[0]}>` });
    }
    if (last === "link" && plain.length > 0 && plain.every((tag) => NOT_CONTROLS.has(tag))) {
      flags.push({ id: idA, name: a, reason: `says link, on <${plain[0]}>` });
    }
    if ((last === "input" || last === "select") && plain.length > 0 && plain.every((tag) => !["input", "textarea", "select"].includes(tag))) {
      flags.push({ id: idA, name: a, reason: `says ${last}, on <${plain[0]}>` });
    }
    if (last === "row" && /flex-direction: column/.test(css) && !/@media/.test(css)) flags.push({ id: idA, name: a, reason: "says row, and it stacks in a column" });
    if (last === "column" && /display: flex/.test(css) && !/flex-direction: column/.test(css)) flags.push({ id: idA, name: a, reason: "says column, and it lays out in a row" });
    if (last === "grid" && !/display: (?:inline-)?grid/.test(css)) flags.push({ id: idA, name: a, reason: "says grid, and it isn't one" });
    const always = rule.uses.every((use) => !use.conditional);
    if (STATES.has(nameWords[0]!) && nameWords.length === 1 && always) {
      flags.push({ id: idA, name: a, reason: "a state's name on a rule that's always on" });
    } else if (VARIANTS.has(nameWords[0]!) && nameWords.length === 1 && always) {
      flags.push({ id: idA, name: a, reason: "a variant's name on a rule that's always on" });
    } else if (always) {
      // `destructive` on every item, its colours under `[data-variant="destructive"]`: the attribute makes
      // an item destructive, not the class. Only the value itself: `openButton` may well open something.
      const tested = dataValues(css).find(({ value }) => value.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase()) === a);
      if (tested) {
        flags.push({ id: idA, name: a, reason: `named for [data-${tested.attribute}="${tested.value}"], a state its rule tests, though it's on every use` });
      }
    }
  }
  return flags;
}

/** A map from placeholder to name, filled in from names already chosen for the same content. */
export function reuseNames(draft: Draft, byHash: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rule of draft.rules) {
    const name = byHash[rule.hash];
    if (name) out[rule.id] = name;
  }
  return out;
}

/** What a namer reads: the rules, where each is used, and the names the Module already holds. */
export function namingRequest(draft: Draft): string {
  return JSON.stringify(
    {
      file: draft.file,
      rules: draft.rules.map((rule) => ({ id: rule.id, hash: rule.hash, css: rule.css, uses: rule.uses })),
      existing: [...new Set([...draft.moduleClasses, ...draft.joined.map((rule) => rule.name)])],
    },
    null,
    1,
  );
}
