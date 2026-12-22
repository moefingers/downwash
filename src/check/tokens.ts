// Space and type follow the levers: padding, margin, gap and font-size read their tokens.

import type { Node as CssNode, Declaration, Rule } from "postcss";
import { splitTopLevel, tidy } from "../css/values.ts";
import { filesUnder, parseCss, readProjectFile, type Check, type Finding } from "./framework.ts";

export interface TokensOptions {
  root: string;
  /** Directories or files holding the stylesheets to read. */
  directories: string[];
  /** Which stylesheets to read. Defaults to CSS Modules. */
  include?: RegExp;
}

type Family = "pad" | "gap" | "text";

function familyOf(prop: string): Family | null {
  if (prop === "font-size") return "text";
  if (prop.startsWith("padding")) return "pad";
  if (prop.startsWith("margin") || prop === "gap" || prop === "row-gap" || prop === "column-gap") return "gap";
  return null;
}

/**
 * The selector of the rule a declaration sits in, through an at-rule nested in it, such as an `@media`, on one line with
 * single spaces, so a key prints as it's written in the config.
 */
function ruleAround(decl: Declaration): string {
  for (let node: CssNode | undefined = decl.parent; node; node = node.parent) {
    if (node.type === "rule") return (node as Rule).selector.replace(/[ \t\n\r\f]+/g, " ").replace(/^ | $/g, "");
  }
  return "";
}

const KEYWORD = /^(?:0|auto|inherit|initial|unset|revert|revert-layer|normal)$/;
/** A CSS number's digits: none ends in a dot. */
const DIGITS = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const PERCENT = new RegExp(`^-?${DIGITS}%$`);
/** A hairline: outside the scales on purpose. */
const HAIRLINE = /^-?(?:0?\.\d+|1(?:\.\d+)?|2)px$/;

/**
 * A token, or the lever's scale, read as it is or with a fallback for a page without the tokens: a token's a
 * plain length, the scale's 1. Either way the lever reaches it wherever the tokens are.
 */
function tokenForm(family: Family): RegExp {
  const token = `var\\(--${family}-[\\w]+(?:, -?${DIGITS}(?:rem|px))?\\)`;
  const scale = `var\\(--${family}-scale(?:, 1)?\\)`;
  return new RegExp(
    `^(?:${token}|calc\\(${token} \\* -1\\)|calc\\(-?${DIGITS}(?:rem|px) \\* ${scale}\\)|calc\\(${scale} \\* -?${DIGITS}(?:rem|px)\\)|calc\\(${token} [+-] ${token}\\))$`,
  );
}

/** The device's own inset, outside the scales by nature: a comparison may take it beside a token. */
const SAFE_AREA = /^env\(safe-area-inset-(?:top|right|bottom|left)(?:,\s*0(?:px)?)?\)$/;

/**
 * Each part of a value, judged for one family.
 * - A custom property is followed into every value any sheet of the run gives it, and its fallback is
 *   judged too. One no sheet declares is judged by its fallback alone; with none, it's a finding.
 * - `max()`, `min()` and `clamp()` pass when each argument does, or is the device's safe-area inset.
 * `path` holds the properties being followed, so a cycle is a finding and a repeat isn't.
 */
function problemIn(value: string, family: Family, locals: Map<string, string[]>, path = new Set<string>()): string | null {
  const form = tokenForm(family);
  for (const part of splitTopLevel(tidy(value), " ")) {
    if (KEYWORD.test(part) || form.test(part)) continue;
    if (family !== "text" && (PERCENT.test(part) || HAIRLINE.test(part))) continue;
    const comparison = /^(?:max|min|clamp)\((.*)\)$/s.exec(part);
    if (comparison) {
      const args = splitTopLevel(comparison[1]!, ",").map(tidy);
      if (args.every((arg) => SAFE_AREA.test(arg) || problemIn(arg, family, locals, path) === null)) continue;
      return part;
    }
    const local = /^var\((--[\w-]+)(?:\s*,\s*(.*))?\)$/s.exec(part);
    if (local && !path.has(local[1]!)) {
      const [, name, fallback] = local;
      const held = locals.get(name!) ?? [];
      if (held.length === 0 && fallback === undefined) return part;
      const along = new Set(path).add(name!);
      for (const value of fallback === undefined ? held : [...held, fallback]) {
        const problem = problemIn(value, family, locals, along);
        if (problem) return problem;
      }
      continue;
    }
    return part;
  }
  return null;
}

/** Every custom property a sheet declares, with each value it gives it. */
export function customProperties(text: string, into = new Map<string, string[]>()): Map<string, string[]> {
  parseCss(text).walkDecls(/^--/, (decl) => {
    const list = into.get(decl.prop) ?? [];
    list.push(decl.value);
    into.set(decl.prop, list);
  });
  return into;
}

/**
 * A sheet's findings. `shared` holds the custom properties the run's other sheets declare, so a
 * property one Module sets and another reads is judged by its values.
 */
export function readSheet(text: string, file: string, shared?: Map<string, string[]>): { findings: Finding[]; read: number } {
  const root = parseCss(text);
  const locals = customProperties(text, new Map([...(shared ?? new Map<string, string[]>())].map(([name, values]) => [name, [...values]])));
  const findings: Finding[] = [];
  let read = 0;
  root.walkDecls((decl: Declaration) => {
    const family = familyOf(decl.prop);
    if (!family) return;
    read++;
    const problem = problemIn(decl.value, family, locals);
    if (problem) {
      findings.push({
        file,
        line: decl.source?.start?.line ?? 0,
        message: `${decl.prop}: ${decl.value} isn't on a token (${problem})`,
        key: [file, ruleAround(decl), decl.prop].filter(Boolean).join(" "),
      });
    }
  });
  return { findings, read };
}

export const tokensCheck: Check<TokensOptions> = {
  name: "tokens",
  promise: "padding, margin, gap and font-size read their tokens, so a lever reaches them",
  run({ root, directories, include = /\.module\.css$/ }) {
    const findings: Finding[] = [];
    let read = 0;
    const sheets = filesUnder(root, directories, [".css"]).map((file) => ({ file, text: readProjectFile(root, file) }));
    // A property one sheet declares and another reads: every sheet's declarations, read first.
    const shared = new Map<string, string[]>();
    for (const { text } of sheets) customProperties(text, shared);
    for (const { file, text } of sheets) {
      if (!include.test(file)) continue;
      const result = readSheet(text, file, shared);
      findings.push(...result.findings);
      read += result.read;
    }
    return { findings, read };
  },
  probes() {
    const bad: [string, string][] = [
      ["a literal padding", ".a { padding: 0.5rem; }"],
      ["padding on the gap tokens", ".a { padding: var(--gap-2); }"],
      ["a gap on the pad tokens", ".a { gap: var(--pad-2); }"],
      ["a literal font size", ".a { font-size: 14px; }"],
      ["an em font size", ".a { font-size: 0.9em; }"],
      ["one bad part of two", ".a { margin: var(--gap-2) 1rem; }"],
      ["through a local property", ".a { --x: 1rem; padding: var(--x); }"],
      ["a property no sheet declares, with no fallback", ".a { padding: var(--nowhere); }"],
      ["a literal fallback", ".a { padding: var(--nowhere, 1rem); }"],
      ["a fallback off the tokens, though the property is on them", ".a { --x: var(--pad-2); padding: var(--x, 1rem); }"],
      ["a comparison over a literal", ".a { padding: max(1rem, env(safe-area-inset-top)); }"],
      ["a comparison over the other family's token", ".a { padding: max(var(--gap-6), env(safe-area-inset-top)); }"],
      ["a property that reads itself", ".a { --x: var(--x); padding: var(--x); }"],
      ["a token whose fallback is the other family's token", ".a { padding: var(--pad-2, var(--gap-2)); }"],
      ["a token whose fallback isn't a plain length", ".a { padding: var(--pad-2, 1em); }"],
      ["a scale whose fallback isn't 1", ".a { padding: calc(1.375rem * var(--pad-scale, 2)); }"],
    ];
    const good = [
      ".a { padding: var(--pad-2) var(--pad-3); }",
      ".a { margin-block-start: calc(var(--gap-1) * -1); gap: var(--gap-4); font-size: var(--text-sm); }",
      ".a { padding: calc(1.375rem * var(--pad-scale)); margin: 0 auto; }",
      ".a { --x: var(--pad-2); padding: var(--x) 1px; }",
      ".a { --x: var(--pad-2); padding: var(--x) var(--x); }",
      ".a { padding: var(--nowhere, var(--pad-2)); }",
      ".a { padding: max(var(--pad-6), env(safe-area-inset-top)) max(var(--pad-6), env(safe-area-inset-right)); }",
      ".a { gap: clamp(var(--gap-2), var(--gap-4), var(--gap-6)); }",
      ".a { padding: var(--pad-2, 0.5rem) calc(1.375rem * var(--pad-scale, 1)); margin: calc(var(--gap-1, 0.25rem) * -1); font-size: var(--text-sm, 0.875rem); }",
    ];
    return [
      ...bad.map(([label, css]) => ({ label, findings: readSheet(css, "probe.css").findings })),
      {
        label: "a rule that follows the tokens was flagged",
        findings: good.flatMap((css) => readSheet(css, "probe.css").findings).length === 0 ? [{ message: "clean" }] : [],
      },
    ];
  },
};
