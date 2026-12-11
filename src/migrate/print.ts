// Rules written back as nested, logical, standard CSS.

import { compress } from "../css/longhands.ts";
import { writeSelector } from "../css/selector.ts";
import { closingParen, splitTopLevel } from "../css/values.ts";
import type { Entry } from "../css/cascade.ts";
import type { Block } from "./factor.ts";

/** A class name as CSS writes it, escapes included: `group`, `group\/item`, `-mt-1`. */
const CLASS_NAME = /^\.(-?(?:[_a-zA-Z]|\\.)(?:[\w-]|\\.)*)/;

/**
 * Class names in a Tailwind selector are global: a Module would otherwise rename them. Every class is
 * wrapped on its own, the second of a compound too (`.a.b`), since an unwrapped one is renamed and the
 * selector then matches nothing. What's quoted or inside an attribute's brackets is a value, not a
 * class, and an existing `:global(…)` is left whole. The Module's own class is `&`, never named here.
 */
export function globalClasses(selector: string): string {
  let out = "";
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i]!;
    if (ch === "\\") {
      out += selector.slice(i, i + 2);
      i += 2;
    } else if (ch === "'" || ch === '"' || ch === "[") {
      const end = closingOf(selector, i);
      out += selector.slice(i, end);
      i = end;
    } else if (selector.startsWith(":global(", i)) {
      const close = closingParen(selector, i + ":global".length);
      const end = close < 0 ? selector.length : close + 1;
      out += selector.slice(i, end);
      i = end;
    } else if (ch === "." && CLASS_NAME.test(selector.slice(i))) {
      const name = CLASS_NAME.exec(selector.slice(i))![1]!;
      out += `:global(.${name})`;
      i += 1 + name.length;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Where a quoted value or an attribute selector that opens at `start` ends (one past its close). */
function closingOf(text: string, start: number): number {
  const close = text[start] === "[" ? "]" : text[start]!;
  let i = start + 1;
  while (i < text.length && text[i] !== close) {
    if (text[i] === "\\") i += 1;
    else if (close === "]" && (text[i] === "'" || text[i] === '"')) i = closingOf(text, i) - 1;
    i += 1;
  }
  return Math.min(i + 1, text.length);
}

interface Node {
  head: string | null;
  lines: string[];
  children: Node[];
}

const NAMED_TRANSITIONS: Record<string, string> = {
  "color, background-color, border-color, outline-color, text-decoration-color, fill, stroke": "--transition-colors",
  "transform, translate, scale, rotate": "--transition-transform",
  "color, background-color, border-color, outline-color, text-decoration-color, fill, stroke, opacity, box-shadow, transform, translate, scale, rotate, filter, backdrop-filter, display, content-visibility, overlay, pointer-events":
    "--transition-common",
};
const DEFAULT_DURATION = "var(--duration-fast)";
const DEFAULT_EASE = "var(--ease-default)";

/** What the `transition` shorthand also sets, back to its initial value, when it doesn't say it. */
const TRANSITION_RESETS = ["transition-delay", "transition-behavior"];

/**
 * Three transition longhands that always travel together, as the one line they mean. Off the scales, a list
 * of properties keeps its longhands rather than repeating its duration and easing for each name.
 *
 * The shorthand also puts a delay and a behaviour back to their initial values. `resets` are those of them
 * another rule for the same class says: a rule that doesn't say one itself keeps its longhands, or it would
 * undo that rule's value wherever both apply. One it says itself is written after the shorthand, so it holds.
 */
function foldTransition(lines: [string, string][], scales: boolean, resets: ReadonlySet<string>): [string, string][] {
  const find = (prop: string) => lines.find(([name]) => name === prop)?.[1];
  const property = find("transition-property");
  const duration = find("transition-duration");
  const ease = find("transition-timing-function");
  if (!property || !duration || !ease) return lines;
  if ([...resets].some((prop) => find(prop) === undefined)) return lines;
  const named = scales ? NAMED_TRANSITIONS[property] : undefined;
  if (!named && !scales && property.includes(",")) return lines;
  const folded: [string, string][] = [];
  if (named) {
    folded.push(["transition", `var(${named})`]);
    if (duration !== DEFAULT_DURATION) folded.push(["transition-duration", duration]);
    if (ease !== DEFAULT_EASE) folded.push(["transition-timing-function", ease]);
  } else {
    folded.push(["transition", splitTopLevel(property, ",").map((name) => `${name} ${duration} ${ease}`).join(", ")]);
  }
  const at = lines.findIndex(([name]) => name.startsWith("transition-"));
  const rest = lines.filter(([name]) => !["transition-property", "transition-duration", "transition-timing-function"].includes(name));
  rest.splice(Math.min(at, rest.length), 0, ...folded);
  return rest;
}

function declarations(entry: Entry, fold: boolean, scales: boolean, resets: ReadonlySet<string>): string[] {
  const props = new Map(entry.decls.map(({ prop, value }) => [prop, value]));
  const lines = compress(props);
  return (fold ? foldTransition(lines, scales, resets) : lines).map(([prop, value]) => `${prop}: ${value};`);
}

/** The longhands a `transition` shorthand would reset that some of these rules say. */
function resetsSaid(entries: Entry[]): Set<string> {
  return new Set(entries.flatMap((entry) => entry.decls.map((decl) => decl.prop)).filter((prop) => TRANSITION_RESETS.includes(prop)));
}

export interface PrintOptions {
  /** Write transition longhands as one line. Off when the output is to be read back and compared. */
  fold?: boolean;
  /** Name a transition's properties by Downwash's tokens. True by default; false with the config's `scales: false`. */
  scales?: boolean;
}

function printBlock(names: string[], entries: Entry[], options: PrintOptions, resets: ReadonlySet<string> = resetsSaid(entries)): string {
  const fold = options.fold ?? true;
  const scales = options.scales ?? true;
  const root: Node = { head: names.map((name) => `.${name}`).join(",\n"), lines: [], children: [] };
  const own = (e: Entry) => e.subject === "" && e.at.length === 0 && e.states.length === 0;
  for (const entry of [...entries.filter(own), ...entries.filter((e) => !own(e))]) {
    let parent = root;
    for (const at of entry.at) {
      const last = parent.children.at(-1);
      if (last && last.head === at) parent = last;
      else {
        const node: Node = { head: at, lines: [], children: [] };
        parent.children.push(node);
        parent = node;
      }
    }
    const selector = globalClasses(writeSelector(entry.states, entry.subject));
    if (selector === "&") parent.lines.push(...declarations(entry, fold, scales, resets));
    else parent.children.push({ head: selector, lines: declarations(entry, fold, scales, resets), children: [] });
  }
  return printNode(root, "");
}

/** One class's rules. The element's own declarations come first, then what's nested. */
export function printRule(name: string, entries: Entry[], options: PrintOptions = {}): string {
  return printBlock([name], entries, options);
}

function printNode(node: Node, indent: string): string {
  const inner = `${indent}  `;
  const body: string[] = node.lines.map((line) => `${inner}${line}`);
  for (const child of node.children) body.push(printNode(child, inner));
  const head = (node.head ?? "").split("\n").map((line) => `${indent}${line}`).join("\n");
  return `${head} {\n${body.join("\n")}\n${indent}}`;
}

/** A class's reach into a shared Module. `composes` can't sit inside a layer, so it stands outside. */
export interface Composition {
  name: string;
  /** Class names to compose. */
  classes: string[];
  /** The sheet they're in; none for this one. */
  from?: string;
}

/** A Module's new rules, in the layer the file belongs to. */
export function printModule(
  blocks: Block[],
  layer: string | undefined,
  compositions: Composition[] = [],
  options: PrintOptions = {},
): string {
  const composes = compositions.map(
    ({ name, classes, from }) => `.${name} {\n  composes: ${classes.join(" ")}${from ? ` from "${from}"` : ""};\n}`,
  );
  // A class's rules can be spread over several blocks: what any of them says counts for all of them.
  const saidFor = new Map<string, Set<string>>();
  for (const block of blocks) {
    const said = resetsSaid(block.entries);
    for (const name of block.names) saidFor.set(name, new Set([...(saidFor.get(name) ?? []), ...said]));
  }
  const printed = blocks.map((block) =>
    printBlock(block.names, block.entries, options, new Set(block.names.flatMap((name) => [...(saidFor.get(name) ?? [])]))),
  );
  const parts: string[] = [...composes];
  if (printed.length > 0) {
    if (layer) {
      const indented = printed.join("\n\n").replace(/^(?=.)/gm, "  ");
      parts.push(`@layer ${layer} {\n${indented}\n}`);
    } else parts.push(printed.join("\n\n"));
  }
  return parts.length > 0 ? `${parts.join("\n\n")}\n` : "";
}
