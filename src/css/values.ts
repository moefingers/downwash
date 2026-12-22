// CSS values as text: splitting at the top level, substituting var(), and reducing calc().

/** Index of the parenthesis that closes the one at `open`, quotes and escapes (`.x\)`) respected. */
export function closingParen(text: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") i++;
    else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Index of the `]` that closes the bracket at `open` (an attribute selector's), quotes and escapes (`"w-[10px]"`, `\]`) respected. */
export function closingBracket(text: string, open: number): number {
  let quote = "";
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") i++;
    else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "]") return i;
  }
  return -1;
}

/**
 * Split on a separator outside any parentheses or quotes, an escaped character (`.a\,b`, `.x\(`) never one of them. A
 * space separator takes any run of whitespace.
 */
export function splitTopLevel(text: string, separator: "," | " " | "/"): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let current = "";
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
    if (ch === '"' || ch === "'") quote = ch;
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    const hit = separator === " " ? /\s/.test(ch) : ch === separator;
    if (hit && depth === 0) {
      out.push(current.trim());
      current = "";
    } else current += ch;
  }
  out.push(current.trim());
  return separator === " " ? out.filter(Boolean) : out;
}

/**
 * Every var() in a value, replaced by what `lookup` returns for it: a string, or null to leave that
 * var() as written. Replacements are read again, so a value that holds a var() resolves too. An
 * empty fallback, `var(--x, )`, reaches `lookup` as "".
 */
export function mapVars(
  value: string,
  lookup: (name: string, fallback: string | undefined) => string | null,
): string {
  let out = "";
  let i = 0;
  while (i < value.length) {
    const at = value.indexOf("var(", i);
    if (at < 0 || (at > 0 && /[\w-]/.test(value[at - 1]!))) {
      if (at < 0) return out + value.slice(i);
      out += value.slice(i, at + 4);
      i = at + 4;
      continue;
    }
    const end = closingParen(value, at + 3);
    if (end < 0) return out + value.slice(i);
    out += value.slice(i, at);
    const inner = value.slice(at + 4, end);
    const comma = topLevelComma(inner);
    const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma < 0 ? undefined : inner.slice(comma + 1).trim();
    const replaced = lookup(name, fallback);
    if (replaced === null) {
      out += `var(${name}${fallback === undefined ? "" : `, ${mapVars(fallback, lookup)}`})`;
    } else out += mapVars(replaced, lookup);
    i = end + 1;
  }
  return out;
}

/** The first comma outside parentheses, an escaped one (`--a\,b`) part of the name before it. */
function topLevelComma(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") i++;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) return i;
  }
  return -1;
}

/** Whitespace collapsed, and none around commas or just inside parentheses. */
export function tidy(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();
}

// calc(), reduced as far as its terms allow.

type Linear = Map<string, number>;

const NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/i;

/** A number formatted without float dust. */
export function formatNumber(n: number): string {
  const rounded = Number(n.toFixed(6));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

class CalcParser {
  private i = 0;
  private readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  parse(): Linear | null {
    const value = this.sum();
    this.space();
    return value && this.i === this.text.length ? value : null;
  }

  private space() {
    while (/\s/.test(this.text[this.i] ?? "")) this.i++;
  }

  private sum(): Linear | null {
    let left = this.product();
    while (left) {
      this.space();
      const op = this.text[this.i];
      if (op !== "+" && op !== "-") return left;
      this.i++;
      const right = this.product();
      if (!right) return null;
      const merged: Linear = new Map(left);
      for (const [unit, coef] of right)
        merged.set(unit, (merged.get(unit) ?? 0) + (op === "+" ? coef : -coef));
      left = merged;
    }
    return left;
  }

  private product(): Linear | null {
    let left = this.unit();
    while (left) {
      this.space();
      const op = this.text[this.i];
      if (op !== "*" && op !== "/") return left;
      this.i++;
      const right = this.unit();
      if (!right) return null;
      if (op === "*") {
        if (isNumber(right)) left = scale(left, right.get("") ?? 0);
        else if (isNumber(left)) left = scale(right, left.get("") ?? 0);
        else return null;
      } else {
        if (!isNumber(right) || (right.get("") ?? 0) === 0) return null;
        left = scale(left, 1 / (right.get("") ?? 1));
      }
    }
    return left;
  }

  private unit(): Linear | null {
    this.space();
    const rest = this.text.slice(this.i);
    if (rest.startsWith("(") || /^calc\(/i.test(rest)) {
      const open = this.i + rest.indexOf("(");
      const close = closingParen(this.text, open);
      if (close < 0) return null;
      const inner = new CalcParser(this.text.slice(open + 1, close)).parse();
      this.i = close + 1;
      return inner;
    }
    if (rest.startsWith("-(") || /^-calc\(/i.test(rest)) {
      this.i++;
      const inner = this.unit();
      return inner && scale(inner, -1);
    }
    if (rest.startsWith("var(")) {
      const close = closingParen(this.text, this.i + 3);
      if (close < 0) return null;
      const atom = this.text.slice(this.i, close + 1);
      this.i = close + 1;
      return new Map([[atom, 1]]);
    }
    const number = NUMBER.exec(rest);
    if (!number) return null;
    this.i += number[0].length;
    const unit = /^(?:[a-z]+|%)/i.exec(this.text.slice(this.i));
    if (unit) this.i += unit[0].length;
    return new Map([[unit ? unit[0].toLowerCase() : "", Number(number[0])]]);
  }
}

function isNumber(value: Linear): boolean {
  return [...value.keys()].every((unit) => unit === "");
}

function scale(value: Linear, by: number): Linear {
  return new Map([...value].map(([unit, coef]) => [unit, coef * by]));
}

function printLinear(value: Linear): string | null {
  const terms = [...value].filter(([, coef]) => Math.abs(coef) > 1e-9);
  if (terms.length === 0) {
    const hasUnit = [...value.keys()].some((unit) => unit !== "");
    return hasUnit ? `0${[...value.keys()].find((u) => u !== "" && !u.startsWith("var(")) ?? "px"}` : "0";
  }
  const print = ([unit, coef]: [string, number]) =>
    unit.startsWith("var(")
      ? coef === 1
        ? unit
        : `${unit} * ${formatNumber(coef)}`
      : `${formatNumber(coef)}${unit}`;
  if (terms.length === 1) {
    const only = print(terms[0]!);
    return terms[0]![0].startsWith("var(") && terms[0]![1] !== 1 ? `calc(${only})` : only;
  }
  const [first, ...others] = terms;
  let out = print(first!);
  for (const [unit, coef] of others) {
    const term = print([unit, Math.abs(coef)]);
    out += coef < 0 ? ` - ${term}` : ` + ${term}`;
  }
  return `calc(${out})`;
}

/** Every calc() in a value reduced as far as it can be; one that can't is left as written. */
export function reduceCalc(value: string): string {
  let out = "";
  let i = 0;
  while (i < value.length) {
    const at = value.indexOf("calc(", i);
    if (at < 0) return out + value.slice(i);
    if (at > 0 && /[\w-]/.test(value[at - 1]!)) {
      out += value.slice(i, at + 5);
      i = at + 5;
      continue;
    }
    const open = at + 4;
    const close = closingParen(value, open);
    if (close < 0) return out + value.slice(i);
    out += value.slice(i, at);
    const parsed = new CalcParser(value.slice(open + 1, close)).parse();
    const printed = parsed && printLinear(parsed);
    out += printed ?? `calc(${reduceCalc(value.slice(open + 1, close))})`;
    i = close + 1;
  }
  return out;
}

/** A length in rem at the root's default size, or null if it isn't a plain rem or px length. */
export function lengthInRem(value: string): { rem: number; unit: "rem" | "px" } | null {
  const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(rem|px)$/.exec(value.trim());
  if (!match) return null;
  const n = Number(match[1]);
  return match[2] === "rem" ? { rem: n, unit: "rem" } : { rem: n / 16, unit: "px" };
}

const NAMED: Record<string, string> = {
  white: "#ffffff",
  black: "#000000",
  "#fff": "#ffffff",
  "#000": "#000000",
};

/**
 * A resolved value in one form for comparing: calc() reduced with rem taken as 16 px, zero lengths
 * without a unit, quotes doubled, and the few colour spellings that are the same colour.
 */
export function comparable(value: string): string {
  const reduced = reduceCalc(tidy(value).toLowerCase().replace(/calc\(infinity \* 1px\)/g, "9999px"));
  return tidy(
    reduced
      .replace(/(^|[\s,(/])(-?(?:\d+(?:\.\d+)?|\.\d+))rem\b/g, (_m, lead: string, n: string) =>
        `${lead}${formatNumber(Number(n) * 16)}px`,
      )
      .replace(/(^|[\s,(/])-?0(?:px|em|%|deg|ms|s)\b(?!\s*\/)/g, "$10")
      .replace(/(^|[\s,(/])(-?)(\.\d+)\b/g, "$1$20$3")
      .replace(/'/g, '"')
      .replace(/(^|[\s,(])(white|black|#fff|#000)\b/g, (_m, lead: string, name: string) => `${lead}${NAMED[name]}`),
  );
}
