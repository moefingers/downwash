// Named pairs of text and surface read at the ratio they promise, in every theme. A colour token is
// only as good as what it sits on, so the pairs are written out.

import { contrast, over, parseColor, type Rgba } from "../css/color.ts";
import { readTokens, type TokenTables } from "../css/sheet.ts";
import { mapVars, tidy } from "../css/values.ts";
import type { Check, Finding } from "./framework.ts";

export interface ContrastPair {
  /** Token names the words take. */
  text: string[];
  /** Surfaces, each an opaque token or a stack written top first, down to an opaque one: "--tint over --background". */
  on: string[];
  /** Ratio required: 4.5 for words, 3 for a mark. */
  min: number;
}

export interface ContrastOptions {
  root: string;
  /** Sheets holding the tokens. */
  tokens: string[];
  pairs: ContrastPair[];
}

/**
 * The longest value a token resolves to that is read. Browsers make a longer one invalid (CSS Values 5, "Safely Handling
 * Overly-Long Substitution"), so it's unread here too.
 */
const LONGEST = 2 ** 21;

/**
 * The most one token's reading does. DEEPEST: how deep it goes, each property on the way counting once and once more for
 * each var() it holds, so nested fallbacks count too. MOST_READS: the properties it reads. MOST_WORK: the characters it
 * scans and builds; a property's text is charged once for itself and twice for each var() it holds, since each var() has
 * its parentheses and its fallback scanned. Past any of them, the token is unread.
 */
const DEEPEST = 1024;
const MOST_READS = 100_000;
const MOST_WORK = 2 ** 25;

/**
 * The longest custom property name a reading looks up. Past it the token is unread, before the name meets a Map or a Set:
 * V8 hashes a string longer than 16,383 characters by its length alone, so long names collide there and each lookup slows.
 */
const LONGEST_NAME = 1024;

/** How many `var(` a text holds: at least as many as its fallbacks nest deep. */
function varsIn(text: string): number {
  let count = 0;
  for (let at = text.indexOf("var("); at >= 0; at = text.indexOf("var(", at + 4)) count++;
  return count;
}

/**
 * A token's value with every var() in it resolved; null where one can't be: a name the sheets don't set and no fallback, a
 * property in a cycle, a value past LONGEST, a name past LONGEST_NAME, or a reading past DEEPEST, MOST_READS or MOST_WORK.
 * A cycle leaves only its own properties invalid, so a var() naming one from outside takes its fallback, as browsers
 * resolve it. A fallback is followed only where it's used. A property whose reading met no cycle reaching above it reads
 * the same wherever it's named, so it's read once.
 */
function resolved(name: string, table: Map<string, string>): string | null {
  const cyclic = new Set<string>();
  const known = new Map<string, string | null>();
  // How far up the path the cycles met in the reading under way reach.
  let reach = Number.POSITIVE_INFINITY;
  let reads = 0;
  let work = 0;
  let spent = false;
  const read = (current: string, path: readonly string[], depth: number): string | null => {
    if (spent) return null;
    if (current.length > LONGEST_NAME) {
      spent = true;
      return null;
    }
    if (known.has(current)) return known.get(current) ?? null;
    const start = table.get(current);
    if (start === undefined) return null;
    const vars = varsIn(start);
    const deeper = depth + 1 + vars;
    work += start.length * (1 + 2 * vars) + path.length;
    if (deeper > DEEPEST || ++reads > MOST_READS || work > MOST_WORK) {
      spent = true;
      return null;
    }
    const above = reach;
    reach = Number.POSITIVE_INFINITY;
    const inside = [...path, current];
    let length = 0;
    const value = mapVars(start, (ref, fallback) => {
      if (ref.length > LONGEST_NAME) {
        spent = true;
        return null;
      }
      const at = inside.indexOf(ref);
      if (at >= 0) {
        reach = Math.min(reach, at);
        for (const member of inside.slice(at)) cyclic.add(member);
        return null;
      }
      const got = table.has(ref) ? read(ref, inside, deeper) : null;
      if (got === null) return fallback ?? null;
      // What a property reads holds no var(), so once the value is past LONGEST, the rest is left out unread.
      length += got.length;
      return length > LONGEST ? "" : got;
    });
    work += value.length;
    if (work > MOST_WORK) spent = true;
    const out = cyclic.has(current) || value.includes("var(") || length > LONGEST || value.length > LONGEST ? null : value;
    if (reach >= path.length) known.set(current, out);
    reach = Math.min(above, reach);
    return out;
  };
  let value: string | null;
  try {
    value = read(name, [], 0);
  } catch (error) {
    // Past what the stack or a string holds, should the budgets above ever allow it, the token is unread too.
    if (error instanceof RangeError) return null;
    throw error;
  }
  return value === null || spent ? null : tidy(value);
}

function surface(stack: string, table: Map<string, string>): Rgba | null {
  const layers = stack.split(/\s+over\s+/).map((name) => name.trim());
  let painted: Rgba | null = null;
  for (const name of [...layers].reverse()) {
    const value = resolved(name, table);
    const color = value && parseColor(value);
    if (!color) return null;
    painted = painted ? over(color, painted) : color;
  }
  return painted;
}

export function readPairs(pairs: ContrastPair[], tables: TokenTables): { findings: Finding[]; read: number } {
  const findings: Finding[] = [];
  let read = 0;
  for (const theme of ["light", "dark"] as const) {
    const table = tables[theme];
    for (const pair of pairs) {
      for (const textName of pair.text) {
        for (const stack of pair.on) {
          const under = surface(stack, table);
          const value = resolved(textName, table);
          const text = value && parseColor(value);
          const pairKey = `${theme} ${textName} on ${stack}`;
          if (!under || !text) {
            findings.push({ message: `${textName} on ${stack} in ${theme}: can't read ${under ? textName : stack}`, key: `${pairKey} unread` });
            continue;
          }
          if (under.a < 1 - 1e-9) {
            findings.push({
              message: `${textName} on ${stack} in ${theme}: ${stack} is translucent, so name what's under it, "${stack} over --<surface>"`,
              key: `${pairKey} translucent`,
            });
            continue;
          }
          read++;
          const ratio = contrast(over(text, under), under);
          if (ratio + 1e-9 < pair.min) {
            findings.push({ message: `${textName} on ${stack} in ${theme} is ${ratio.toFixed(2)}:1, under ${pair.min}:1`, key: pairKey });
          }
        }
      }
    }
  }
  return { findings, read };
}

export const contrastCheck: Check<ContrastOptions> = {
  name: "contrast",
  promise: "named pairs of text and surface read at their ratio in every theme",
  run({ root, tokens, pairs }) {
    return readPairs(pairs, readTokens(tokens, root));
  },
  probes() {
    const table = new Map([
      ["--bg", "hsl(0 0% 100%)"],
      ["--pale", "hsl(0 0% 70%)"],
      ["--ink", "hsl(0 0% 10%)"],
      ["--tint", "color-mix(in oklab, hsl(0 0% 10%) 90%, transparent)"],
      ["--ref", "var(--ink)"],
      ["--relative", "oklch(from hsl(0 0% 100%) 0.97 0 h)"],
      ["--scaled", "oklch(0.97 calc(0.01 * 2) 80)"],
      ["--from-pair", "oklch(from light-dark(#0b5fff, #6ea8ff) 0.97 0.01 h)"],
    ]);
    const tables: TokenTables = { names: new Set(table.keys()), light: table, dark: table };
    const check = (pair: ContrastPair) => readPairs([pair], tables).findings;
    return [
      { label: "pale text on white", findings: check({ text: ["--pale"], on: ["--bg"], min: 4.5 }) },
      { label: "a token that isn't there", findings: check({ text: ["--nope"], on: ["--bg"], min: 4.5 }) },
      { label: "a relative colour it can't read", findings: check({ text: ["--relative"], on: ["--bg"], min: 4.5 }) },
      { label: "a calc() channel it can't read", findings: check({ text: ["--scaled"], on: ["--bg"], min: 4.5 }) },
      { label: "a relative colour from a light-dark() pair", findings: check({ text: ["--from-pair"], on: ["--bg"], min: 4.5 }) },
      { label: "a translucent surface with nothing under it", findings: check({ text: ["--bg"], on: ["--tint"], min: 4.5 }) },
      { label: "dark text on a dark tint", findings: check({ text: ["--ink"], on: ["--tint over --bg"], min: 4.5 }) },
      {
        label: "dark text on white, through a reference, flagged",
        findings: check({ text: ["--ref"], on: ["--bg"], min: 4.5 }).length === 0 ? [{ message: "clean" }] : [],
      },
    ];
  },
};
