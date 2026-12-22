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
 * A token's value with every var() in it resolved; null where one can't be: a name the sheets don't set and no fallback, or
 * a property in a cycle. A cycle leaves only its own properties invalid, so a var() naming one from outside takes its
 * fallback, as browsers resolve it. A fallback is followed only where it's used.
 */
function resolved(name: string, table: Map<string, string>): string | null {
  const cyclic = new Set<string>();
  const read = (current: string, path: readonly string[]): string | null => {
    const start = table.get(current);
    if (start === undefined) return null;
    const inside = [...path, current];
    const value = mapVars(start, (ref, fallback) => {
      const at = inside.indexOf(ref);
      if (at >= 0) {
        for (const member of inside.slice(at)) cyclic.add(member);
        return null;
      }
      return (table.has(ref) ? read(ref, inside) : null) ?? fallback ?? null;
    });
    return cyclic.has(current) || value.includes("var(") ? null : value;
  };
  const value = read(name, []);
  return value === null ? null : tidy(value);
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
