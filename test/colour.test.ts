// css/colour.css promises, by WCAG 2.x, that its roles keep their contrast for any opaque seed inside sRGB, at a contrast
// scale of 1 or more and a chroma scale of 1 or less; that every derived role is opaque; that a browser that can't derive
// keeps the package's seeds over a site's own; and that forced colours map every seed and role to the reader's palette.
// These tests read the file as CSS does, `!important` and each block's condition and order included, and evaluate its own
// expressions (light-dark(), relative colour, calc(), min(), max(), clamp(), var()), so every lightness, margin, cap and
// threshold they use is the file's: a change there that breaks a promise fails here, and so does an expression they
// can't read.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import postcss, { type AtRule, type ChildNode, type Declaration, type Rule } from "postcss";

type Vec3 = [number, number, number];
type Scheme = "light" | "dark";
type Space = "oklch" | "srgb" | "xyz-d65";

const SCHEMES: readonly Scheme[] = ["light", "dark"];

/** Each pair is read twice: as an sRGB screen paints it, each channel clipped, and as the colour is exactly. */
const SCREENS = [
  { name: "clipped to sRGB", clipped: true },
  { name: "exact", clipped: false },
] as const;

// The maths: OKLCH, sRGB and XYZ (D65) as CSS Color 4 converts them, every colour held as linear-light sRGB, unclipped.

/** sRGB's transfer, extended past 0..1 by its sign. */
const toLinear = (c: number) => (Math.abs(c) <= 0.04045 ? c / 12.92 : Math.sign(c) * ((Math.abs(c) + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (Math.abs(c) <= 0.0031308 ? c * 12.92 : Math.sign(c) * (1.055 * Math.abs(c) ** (1 / 2.4) - 0.055));
const clip = (c: number) => Math.min(1, Math.max(0, c));

function oklchToLinear([L, C, H]: Vec3): Vec3 {
  const lightness = clip(L);
  const chroma = Math.max(0, C);
  const a = chroma * Math.cos((H * Math.PI) / 180);
  const b = chroma * Math.sin((H * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function linearToOklch([r, g, b]: Vec3): Vec3 {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  // An achromatic colour's hue is powerless, and reads as 0.
  return [L, C, C < 1e-7 ? 0 : (((Math.atan2(B, A) * 180) / Math.PI) % 360 + 360) % 360];
}

const linearToXyz = ([r, g, b]: Vec3): Vec3 => [
  (506752 / 1228815) * r + (87881 / 245763) * g + (12673 / 70218) * b,
  (87098 / 409605) * r + (175762 / 245763) * g + (12673 / 175545) * b,
  (7918 / 409605) * r + (87881 / 737289) * g + (1001167 / 1053270) * b,
];

const xyzToLinear = ([x, y, z]: Vec3): Vec3 => [
  (12831 / 3959) * x - (329 / 214) * y - (1974 / 3959) * z,
  -(851781 / 878810) * x + (1648619 / 878810) * y + (36519 / 878810) * z,
  (705 / 12673) * x - (2585 / 12673) * y + (705 / 667) * z,
];

/** A space's channels, as a relative colour names them. */
const CHANNELS: Record<Space, readonly string[]> = { oklch: ["l", "c", "h"], srgb: ["r", "g", "b"], "xyz-d65": ["x", "y", "z"] };
const FROM: Record<Space, (channels: Vec3) => Vec3> = {
  oklch: oklchToLinear,
  srgb: ([r, g, b]) => [toLinear(r), toLinear(g), toLinear(b)],
  "xyz-d65": xyzToLinear,
};
const TO: Record<Space, (linear: Vec3) => Vec3> = {
  oklch: linearToOklch,
  srgb: ([r, g, b]) => [toGamma(r), toGamma(g), toGamma(b)],
  "xyz-d65": linearToXyz,
};

/** WCAG 2.x's relative luminance. */
function luminance([r, g, b]: Vec3, clipped: boolean): number {
  if (clipped) return 0.2126 * clip(r) + 0.7152 * clip(g) + 0.0722 * clip(b);
  return Math.max(0, 0.2126 * r + 0.7152 * g + 0.0722 * b);
}

const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

function hexToLinear(text: string): Vec3 {
  const digits = text.slice(1);
  assert.ok([3, 4, 6, 8].includes(digits.length), `${text} is a colour`);
  const wide = digits.length <= 4 ? [...digits].map((d) => d + d).join("") : digits;
  assert.ok(wide.length === 6 || /^ff$/i.test(wide.slice(6)), `${text} is opaque`);
  const at = (i: number) => toLinear(parseInt(wide.slice(i, i + 2), 16) / 255);
  return [at(0), at(2), at(4)];
}

const asOklch = (linear: Vec3) => {
  const [l, c, h] = linearToOklch(linear);
  return `oklch(${l.toFixed(3)} ${c.toFixed(3)} ${h.toFixed(1)})`;
};

/** A seed, in each space a relative colour reads it in. */
interface Seed {
  linear: Vec3;
  oklch: Vec3;
  srgb: Vec3;
  "xyz-d65": Vec3;
}
type Seeds = Readonly<Record<string, Seed>>;

const seedOf = (linear: Vec3): Seed => ({ linear, oklch: TO.oklch(linear), srgb: TO.srgb(linear), "xyz-d65": TO["xyz-d65"](linear) });

// Reading a value: a function holds comma-separated groups of space-separated components. As in CSS, + - * / and ( ) are
// math only inside calc(), min(), max() and clamp(); outside them a slash parts a colour's channels from its alpha, and
// anything else is refused.

type Node =
  | { kind: "number"; value: number }
  | { kind: "word"; text: string }
  | { kind: "math"; op: string; left: Node; right: Node }
  | Call;

interface Call {
  kind: "call";
  name: string;
  args: Node[][];
}

interface Token {
  type: "hash" | "number" | "word" | "function" | "symbol";
  text: string;
}

/** A hex colour, a number with no unit, a word or a function's name, or a symbol. Anything else can't be read. */
const TOKEN = /\s*(?:(#[0-9a-f]+)\b|([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(?![\w%.])|(-{0,2}[a-z_][\w-]*)(\()?|([-+*\/(),]))/iy;

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  const end = text.trimEnd().length;
  for (let at = 0; at < end; ) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(text);
    if (!match) throw new Error(`can't read ${JSON.stringify(text.slice(at, at + 30))} in ${JSON.stringify(text)}`);
    at = TOKEN.lastIndex;
    if (match[1]) out.push({ type: "hash", text: match[1] });
    else if (match[2]) out.push({ type: "number", text: match[2] });
    else if (match[3]) out.push({ type: match[4] ? "function" : "word", text: match[3] });
    else out.push({ type: "symbol", text: match[5]! });
  }
  return out;
}

/** The math functions: inside them, and only there, + - * / and ( ) are calc()'s grammar. */
const MATH = new Set(["calc", "min", "max", "clamp"]);

function parse(text: string): Node[] {
  const tokens = tokenize(text);
  let i = 0;
  const peek = () => tokens[i]?.text;
  const next = () => {
    const token = tokens[i++];
    if (!token) throw new Error(`${JSON.stringify(text)} ends early`);
    return token;
  };
  const call = (name: string): Call => {
    const args: Node[][] = [[]];
    while (peek() !== ")") {
      if (peek() === ",") {
        next();
        args.push([]);
      } else args.at(-1)!.push(MATH.has(name) ? sum() : component());
    }
    next();
    return { kind: "call", name, args };
  };
  /** A number, a hex colour, a word or a function, inside math or out. */
  const operand = (token: Token): Node | undefined => {
    if (token.type === "number") return { kind: "number", value: Number(token.text) };
    if (token.type === "hash" || token.type === "word") return { kind: "word", text: token.text };
    if (token.type === "function") return call(token.text.toLowerCase());
    return undefined;
  };
  /** A component outside math: an operand, or the slash before a colour's alpha, kept as a word. */
  const component = (): Node => {
    const token = next();
    const node = operand(token);
    if (node) return node;
    if (token.text === "/") return { kind: "word", text: "/" };
    if (/^[-+*(]$/.test(token.text)) throw new Error(`${token.text} outside calc(), min(), max() and clamp() in ${JSON.stringify(text)}`);
    throw new Error(`an unexpected ${token.text} in ${JSON.stringify(text)}`);
  };
  const primary = (): Node => {
    const token = next();
    const node = operand(token);
    if (node) return node;
    if (token.text === "(") {
      const inner = sum();
      if (next().text !== ")") throw new Error(`an unclosed ( in ${JSON.stringify(text)}`);
      return inner;
    }
    throw new Error(`an unexpected ${token.text} in ${JSON.stringify(text)}`);
  };
  const product = (): Node => {
    let left = primary();
    while (peek() === "*" || peek() === "/") left = { kind: "math", op: next().text, left, right: primary() };
    return left;
  };
  const sum = (): Node => {
    let left = product();
    while (peek() === "+" || peek() === "-") left = { kind: "math", op: next().text, left, right: product() };
    return left;
  };
  const nodes: Node[] = [];
  while (i < tokens.length) nodes.push(component());
  return nodes;
}

function only(group: Node[] | undefined, where: string): Node {
  if (!group || group.length !== 1) throw new Error(`${where}: one value expected, ${group?.length ?? 0} found`);
  return group[0]!;
}

const parseOne = (text: string) => only(parse(text), JSON.stringify(text));

function varName(node: Call): { name: string; fallback: Node[] | undefined } {
  const named = node.args[0]?.[0];
  if (node.args[0]?.length !== 1 || named?.kind !== "word" || !named.text.startsWith("--")) throw new Error("var() names no custom property");
  return { name: named.text, fallback: node.args[1] };
}

// Evaluating: each value compiles once per scheme and setting of the levers, to a function of the seeds.

/** A custom property's number: a lever, or a product of them. */
type Numbers = (name: string) => number | undefined;
type Channel = (channels: Vec3) => number;

function compileNumber(node: Node, channels: readonly string[], numbers: Numbers): Channel {
  if (node.kind === "number") {
    const value = node.value;
    return () => value;
  }
  if (node.kind === "word") {
    const index = channels.indexOf(node.text);
    if (index < 0) throw new Error(`${node.text} isn't a channel here`);
    return (values) => values[index]!;
  }
  if (node.kind === "math") {
    const a = compileNumber(node.left, channels, numbers);
    const b = compileNumber(node.right, channels, numbers);
    if (node.op === "+") return (values) => a(values) + b(values);
    if (node.op === "-") return (values) => a(values) - b(values);
    if (node.op === "*") return (values) => a(values) * b(values);
    return (values) => a(values) / b(values);
  }
  if (node.name === "var") {
    const { name, fallback } = varName(node);
    const value = numbers(name) ?? (fallback ? compileNumber(only(fallback, name), [], numbers)([0, 0, 0]) : undefined);
    if (value === undefined) throw new Error(`${name} has no number`);
    return () => value;
  }
  const args = node.args.map((group) => compileNumber(only(group, `${node.name}()`), channels, numbers));
  const [a, b, c] = args;
  if (node.name === "calc" && args.length === 1) return a!;
  if ((node.name === "min" || node.name === "max") && args.length >= 1) {
    const pick = node.name === "min" ? Math.min : Math.max;
    if (args.length === 2) return (values) => pick(a!(values), b!(values));
    return (values) => pick(...args.map((arg) => arg(values)));
  }
  if (node.name === "clamp" && args.length === 3) return (values) => Math.max(a!(values), Math.min(b!(values), c!(values)));
  throw new Error(`${node.name}() isn't read as a number`);
}

/** A colour, linear-light sRGB, for the seeds handed in. */
type Paint = (seeds: Seeds) => Vec3;

interface Context {
  scheme: Scheme;
  numbers: Numbers;
  /** Names whose var() reads the colour handed in. */
  seeds: ReadonlySet<string>;
  /** Other colours a var() may name, by their text. */
  colours: ReadonlyMap<string, string>;
}

function compileColour(node: Node, at: Context): Paint {
  if (node.kind === "word" && node.text.startsWith("#")) {
    const value = hexToLinear(node.text);
    return () => value;
  }
  if (node.kind !== "call") throw new Error(`can't read ${JSON.stringify(node)} as a colour`);
  if (node.name === "light-dark" && node.args.length === 2) {
    return compileColour(only(node.args[at.scheme === "light" ? 0 : 1], "light-dark()"), at);
  }
  if (node.name === "var") {
    const { name } = varName(node);
    if (at.seeds.has(name)) return (seeds) => seeds[name]!.linear;
    const text = at.colours.get(name);
    if (text === undefined) throw new Error(`${name} isn't declared`);
    return compileColour(parseOne(text), at);
  }
  if (node.name === "oklch" || node.name === "color") {
    // An alpha isn't painted: contrast is measured on opaque colours.
    const { origin, space, channels: written } = colourParts(node);
    const [p, q, r] = written.map((part) => compileNumber(part, origin ? CHANNELS[space] : [], at.numbers)) as [Channel, Channel, Channel];
    const out = FROM[space];
    if (!origin) {
      const value = out([p([0, 0, 0]), q([0, 0, 0]), r([0, 0, 0])]);
      return () => value;
    }
    const from = compileOrigin(origin, space, at);
    return (seeds) => {
      const channels = from(seeds);
      return out([p(channels), q(channels), r(channels)]);
    };
  }
  throw new Error(`${node.name}() isn't read as a colour`);
}

/** A colour function's parts: oklch([from <origin>] l c h [/ alpha]) or color([from <origin>] <space> 1 2 3 [/ alpha]). */
function colourParts(node: Call): { origin: Node | undefined; space: Space; channels: [Node, Node, Node]; alpha: Node | undefined } {
  if ((node.name !== "oklch" && node.name !== "color") || node.args.length !== 1) throw new Error(`${node.name}() isn't read as a colour`);
  let parts = node.args[0]!;
  let origin: Node | undefined;
  const first = parts[0];
  if (first?.kind === "word" && first.text === "from") {
    origin = parts[1];
    if (!origin) throw new Error(`${node.name}(from) names no colour`);
    parts = parts.slice(2);
  }
  let space: Space = "oklch";
  if (node.name === "color") {
    const named = parts[0];
    if (named?.kind !== "word" || !Object.hasOwn(CHANNELS, named.text)) throw new Error("color() in a space this test doesn't read");
    space = named.text as Space;
    parts = parts.slice(1);
  }
  let alpha: Node | undefined;
  const slash = parts.findIndex((part) => part.kind === "word" && part.text === "/");
  if (slash >= 0) {
    alpha = only(parts.slice(slash + 1), `${node.name}()'s alpha`);
    parts = parts.slice(0, slash);
  }
  const [p, q, r] = parts;
  if (parts.length !== 3 || !p || !q || !r) throw new Error(`${node.name}() takes three channels, not ${parts.length}`);
  return { origin, space, channels: [p, q, r], alpha };
}

/** A relative colour's origin, in the space it's read in. */
function compileOrigin(node: Node, space: Space, at: Context): (seeds: Seeds) => Vec3 {
  if (node.kind === "call" && node.name === "var") {
    const { name } = varName(node);
    if (at.seeds.has(name)) return (seeds) => seeds[name]![space];
  }
  const paint = compileColour(node, at);
  const to = TO[space];
  return (seeds) => to(paint(seeds));
}

/**
 * A colour's alpha when every seed's is `seed`. A relative colour keeps its origin's unless it gives its own after a
 * slash; an alpha that reads the origin's channels isn't read.
 */
function alphaOf(node: Node, at: Context, seed: number): number {
  if (node.kind === "word" && node.text.startsWith("#")) {
    hexToLinear(node.text); // refuses a hex that isn't opaque
    return 1;
  }
  if (node.kind !== "call") throw new Error(`can't read ${JSON.stringify(node)} as a colour`);
  if (node.name === "light-dark" && node.args.length === 2) {
    return alphaOf(only(node.args[at.scheme === "light" ? 0 : 1], "light-dark()"), at, seed);
  }
  if (node.name === "var") {
    const { name } = varName(node);
    if (at.seeds.has(name)) return seed;
    const text = at.colours.get(name);
    if (text === undefined) throw new Error(`${name} isn't declared`);
    return alphaOf(parseOne(text), at, seed);
  }
  const { origin, alpha } = colourParts(node);
  if (alpha) return clip(compileNumber(alpha, [], at.numbers)([0, 0, 0]));
  return origin ? alphaOf(origin, at, seed) : 1;
}

// The file.

/** One rule's custom properties, as written. */
interface Block {
  values: Map<string, string>;
  /** Those declared `!important`: postcss keeps that apart from the value. */
  important: Set<string>;
  /** The line the rule starts on: of two rules that tie on selector, the later wins. */
  line: number;
}

interface Sheet {
  /**
   * Every rule the tests read: the plain theme, the products of the levers, the derived roles, the seeds a browser that
   * can't derive keeps (pinned), forced colours, and what prefers-contrast: more sets.
   */
  blocks: Record<"plain" | "products" | "derived" | "pinned" | "forced" | "more", Block>;
  /** The plain theme: the seeds' defaults and every role as a literal. */
  plain: Map<string, string>;
  /** What every scope resolves outside any condition: the products of the levers. */
  products: Map<string, string>;
  /** The derived roles, in the block where relative colour computes. */
  derived: Map<string, string>;
  /** What prefers-contrast: more sets. */
  more: Map<string, string>;
  /** The two @supports conditions: where the roles are derived, and where they can't be; and the forced-colours block's condition. */
  conditions: { derive: string; fallback: string; forced: string };
  /** How many declarations in the whole sheet are `!important`. */
  importantCount: number;
  /** Each registered lever's initial value. */
  levers: Map<string, number>;
  /** What the plain theme declares and the derived block doesn't: the seeds, each a family's fill. */
  seeds: string[];
}

function readSheet(): Sheet {
  const sheet = postcss.parse(readFileSync(new URL("../css/colour.css", import.meta.url), "utf8"));
  const block = (name: string, params: (text: string) => boolean): AtRule => {
    const found = sheet.nodes.filter((node): node is AtRule => node.type === "atrule" && node.name === name && params(node.params));
    assert.equal(found.length, 1, `one @${name} block`);
    return found[0]!;
  };
  const rule = (container: { nodes: ChildNode[] | undefined }, ...selectors: string[]): Block => {
    const found = (container.nodes ?? []).filter(
      (node): node is Rule => node.type === "rule" && node.selectors.map((s) => s.trim()).join(",") === selectors.join(","),
    );
    assert.equal(found.length, 1, `one ${selectors.join(", ")} rule`);
    const out: Block = { values: new Map(), important: new Set(), line: found[0]!.source?.start?.line ?? Number.NaN };
    for (const child of found[0]!.nodes) {
      if (child.type !== "decl" || !child.prop.startsWith("--")) continue;
      out.values.set(child.prop, child.value);
      if (child.important) out.important.add(child.prop);
    }
    return out;
  };
  const levers = new Map<string, number>();
  sheet.walkAtRules("property", (at) => {
    const declared = (prop: string) => at.nodes?.find((child): child is Declaration => child.type === "decl" && child.prop === prop)?.value;
    assert.equal(declared("syntax"), '"<number>"', `${at.params} is registered as a number`);
    const initial = Number(declared("initial-value"));
    assert.ok(Number.isFinite(initial), `${at.params} has a number for its initial value`);
    levers.set(at.params.trim(), initial);
  });
  const derive = block("supports", (text) => !/^\s*not\b/i.test(text));
  const fallback = block("supports", (text) => /^\s*not\b/i.test(text));
  const forcedAt = block("media", (text) => /forced-colors:\s*active/.test(text));
  const blocks = {
    plain: rule(sheet, ":root"),
    products: rule(sheet, ":root", "[data-scope]"),
    derived: rule(derive, ":root", "[data-scope]"),
    pinned: rule(fallback, ":root", "[data-scope]"),
    forced: rule(forcedAt, ":root", "[data-scope]"),
    more: rule(block("media", (text) => /prefers-contrast:\s*more/.test(text)), ":root"),
  };
  let importantCount = 0;
  sheet.walkDecls((decl) => {
    if (decl.important) importantCount += 1;
  });
  return {
    blocks,
    plain: blocks.plain.values,
    products: blocks.products.values,
    derived: blocks.derived.values,
    more: blocks.more.values,
    conditions: { derive: derive.params, fallback: fallback.params, forced: forcedAt.params },
    importantCount,
    levers,
    seeds: [...blocks.plain.values.keys()].filter((name) => !blocks.derived.values.has(name)),
  };
}

function numbersFor(read: Sheet, levers: Readonly<Record<string, number>>): Numbers {
  const products = new Map<string, number>();
  const numbers: Numbers = (name) => {
    if (Object.hasOwn(levers, name)) return levers[name];
    if (read.levers.has(name)) return read.levers.get(name);
    const text = read.products.get(name);
    if (text === undefined) return undefined;
    if (!products.has(name)) products.set(name, compileNumber(parseOne(text), [], numbers)([0, 0, 0]));
    return products.get(name);
  };
  return numbers;
}

/** The seeds a role reads, through any var() it holds. A seed, the family's fill, reads itself. */
function seedsRead(name: string, read: Sheet): Set<string> {
  const out = new Set<string>();
  const visit = (node: Node): void => {
    if (node.kind === "math") {
      visit(node.left);
      visit(node.right);
    } else if (node.kind === "call") {
      if (node.name === "var") {
        const { name: inner } = varName(node);
        if (read.seeds.includes(inner)) out.add(inner);
        else if (read.derived.has(inner)) for (const child of parse(read.derived.get(inner)!)) visit(child);
      }
      for (const group of node.args) for (const child of group) visit(child);
    }
  };
  if (read.seeds.includes(name)) out.add(name);
  else for (const node of parse(read.derived.get(name)!)) visit(node);
  return out;
}

interface Pair {
  text: string;
  on: string;
  mark: number;
}

/**
 * What colour.css promises: --fg, --fg-muted and every family's --fg-X on every surface and every family's tinted fill at
 * 4.5:1; each --on-X on its fill at 4.5:1; --line-strong and --focus on every surface at 3:1.
 */
function promisedPairs(read: Sheet): Pair[] {
  const families = read.seeds.map((seed) => seed.slice(2));
  const surfaces = [...read.derived.keys()].filter((name) => /^--surface(-|$)/.test(name));
  const tinted = families.map((family) => `--${family}-muted`);
  const words = ["--fg", "--fg-muted", ...families.map((family) => `--fg-${family}`)];
  const pairs: Pair[] = [
    ...words.flatMap((text) => [...surfaces, ...tinted].map((on) => ({ text, on, mark: 4.5 }))),
    ...families.map((family) => ({ text: `--on-${family}`, on: `--${family}`, mark: 4.5 })),
    ...["--line-strong", "--focus"].flatMap((text) => surfaces.map((on) => ({ text, on, mark: 3 }))),
  ];
  for (const { text, on } of pairs) {
    for (const name of [text, on]) assert.ok(read.derived.has(name) || read.seeds.includes(name), `colour.css declares ${name}`);
  }
  return pairs;
}

const CHROMAS = [0, 0.01, 0.02, 0.04, 0.06, 0.08, 0.1, 0.13, 0.16, 0.2, 0.25, 0.3, 0.37];

/**
 * Seeds inside sRGB: in OKLCH, every third hue, lightness 0 to 1 in steps of 0.05 and chroma 0 to 0.37; and the sRGB
 * cube in steps of 15.
 */
function sweepSeeds(): Seed[] {
  const out: Seed[] = [];
  const inside = (linear: Vec3) => linear.every((c) => c >= -1e-4 && c <= 1 + 1e-4);
  for (let hue = 0; hue < 360; hue += 3) {
    for (let step = 0; step <= 20; step++) {
      for (const chroma of CHROMAS) {
        if (chroma === 0 && hue > 0) continue;
        const linear = oklchToLinear([step / 20, chroma, hue]);
        if (inside(linear)) out.push(seedOf(linear));
      }
    }
  }
  for (let r = 0; r <= 255; r += 15) {
    for (let g = 0; g <= 255; g += 15) {
      for (let b = 0; b <= 255; b += 15) out.push(seedOf([toLinear(r / 255), toLinear(g / 255), toLinear(b / 255)]));
    }
  }
  return out;
}

interface Setting {
  label: string;
  levers: Record<string, number>;
}

/**
 * The levers at their defaults (each registered initial value) and at their ends: the contrast scale at 1, raised by the
 * reader's prefers-contrast: more, and past where every role's lightness clamps; the chroma scale at 1, 0.5 and 0; the
 * greys untinted, tinted with all of the brand's chroma, and at the tint's cap whatever the chroma.
 */
function settings(read: Sheet): Setting[] {
  const reader = Number(read.more.get("--reader-contrast"));
  assert.ok(reader > 1, "prefers-contrast: more raises --reader-contrast");
  const contrast: Record<string, number>[] = [{}, { "--reader-contrast": reader }, { "--app-contrast": 2, "--scope-contrast": 1.5 }];
  const chroma: Record<string, number>[] = [{}, { "--scope-chroma": 0.5 }, { "--app-chroma": 0 }];
  const tint: Record<string, number>[] = [{}, { "--neutral-tint": 1 }, { "--neutral-tint": 1000 }];
  const out: Setting[] = [];
  for (const one of contrast) {
    for (const two of chroma) {
      for (const three of tint) {
        const levers = { ...one, ...two, ...three };
        for (const name of Object.keys(levers)) assert.ok(read.levers.has(name), `${name} is a registered lever`);
        const label = Object.entries(levers).map(([name, value]) => `${name}: ${value}`).join(", ");
        out.push({ label: label || "the levers at their defaults", levers });
      }
    }
  }
  return out;
}

/**
 * Every promised pair over the sweep, for one scheme and setting. A pair whose two roles read the same seed is measured
 * seed by seed. Roles that read different seeds (a status's text on a surface the brand tints) vary apart, so the pair is
 * measured at its worst: the nearest luminances either role reaches over the sweep.
 */
function sweep(read: Sheet, pairs: Pair[], seeds: Seed[], scheme: Scheme, setting: Setting): { lows: string[]; measured: number } {
  const at: Context = { scheme, numbers: numbersFor(read, setting.levers), seeds: new Set(read.seeds), colours: read.derived };
  // Every seed takes the sweep's colour at once, so roles written alike but for the seed they read are painted once.
  const paints: Paint[] = [];
  const byText = new Map<string, number>();
  const slot = new Map<string, number>();
  for (const name of [...read.seeds, ...read.derived.keys()]) {
    const text = read.derived.get(name) ?? `var(${name})`;
    const key = text.replace(/\s+/g, " ").replace(/--[\w-]+/g, (word) => (read.seeds.includes(word) ? "--seed" : word));
    let index = byText.get(key);
    if (index === undefined) {
      index = paints.push(compileColour(parseOne(text), at)) - 1;
      byText.set(key, index);
    }
    slot.set(name, index);
  }
  const reads = new Map([...slot.keys()].map((name) => [name, seedsRead(name, read)]));
  const sameSeeds = (pair: Pair) => {
    const a = reads.get(pair.text)!;
    const b = reads.get(pair.on)!;
    return a.size === b.size && [...a].every((seed) => b.has(seed));
  };
  const together = pairs.filter(sameSeeds);
  const apart = pairs.filter((pair) => !sameSeeds(pair));
  const tSlot = together.map((pair) => [slot.get(pair.text)!, slot.get(pair.on)!] as const);

  const y = SCREENS.map(() => new Float64Array(paints.length));
  const lowest = SCREENS.map(() => new Float64Array(paints.length).fill(Infinity));
  const highest = SCREENS.map(() => new Float64Array(paints.length).fill(-Infinity));
  const worst = SCREENS.map(() => new Float64Array(together.length).fill(Infinity));
  const worstSeed = SCREENS.map(() => new Array<Seed | undefined>(together.length));
  const handed: Record<string, Seed> = {};
  for (const seed of seeds) {
    for (const name of read.seeds) handed[name] = seed;
    for (let i = 0; i < paints.length; i++) {
      const colour = paints[i]!(handed);
      for (let s = 0; s < SCREENS.length; s++) {
        const value = luminance(colour, SCREENS[s]!.clipped);
        y[s]![i] = value;
        if (value < lowest[s]![i]!) lowest[s]![i] = value;
        if (value > highest[s]![i]!) highest[s]![i] = value;
      }
    }
    for (let s = 0; s < SCREENS.length; s++) {
      for (let p = 0; p < tSlot.length; p++) {
        const [text, on] = tSlot[p]!;
        const measuredRatio = ratio(y[s]![text]!, y[s]![on]!);
        if (measuredRatio < worst[s]![p]!) {
          worst[s]![p] = measuredRatio;
          worstSeed[s]![p] = seed;
        }
      }
    }
  }

  const lows: string[] = [];
  let measured = 0;
  const judge = (pair: Pair, s: number, value: number, where: string) => {
    measured++;
    if (value + 1e-9 < pair.mark) {
      lows.push(`${setting.label}, ${scheme}, ${SCREENS[s]!.name}: ${pair.text} on ${pair.on} is ${value.toFixed(2)}:1, under ${pair.mark}:1, ${where}`);
    }
  };
  for (let s = 0; s < SCREENS.length; s++) {
    together.forEach((pair, p) => judge(pair, s, worst[s]![p]!, `at seed ${asOklch(worstSeed[s]![p]!.linear)}`));
    for (const pair of apart) {
      const text = slot.get(pair.text)!;
      const on = slot.get(pair.on)!;
      const [tLow, tHigh, oLow, oHigh] = [lowest[s]![text]!, highest[s]![text]!, lowest[s]![on]!, highest[s]![on]!];
      const value = tHigh < oLow ? ratio(tHigh, oLow) : oHigh < tLow ? ratio(tLow, oHigh) : 1;
      judge(pair, s, value, "over the seeds each reads apart");
    }
  }
  return { lows, measured };
}

test("every role colour.css derives is in a promised pair, but --line, which is decoration", () => {
  const read = readSheet();
  assert.ok(read.seeds.includes("--brand"), "--brand is a seed");
  const paired = new Set(promisedPairs(read).flatMap((pair) => [pair.text, pair.on]));
  assert.deepEqual([...read.seeds, ...read.derived.keys()].filter((name) => !paired.has(name)), ["--line"]);
});

test("every promised pair meets its mark for seeds across hue, chroma and lightness, in light and dark, with the levers at their defaults and their ends", () => {
  const read = readSheet();
  const pairs = promisedPairs(read);
  const seeds = sweepSeeds();
  assert.ok(seeds.length > 15000, `${seeds.length} seeds`);
  const all = settings(read);
  const lows: string[] = [];
  let measured = 0;
  for (const setting of all) {
    for (const scheme of SCHEMES) {
      const result = sweep(read, pairs, seeds, scheme, setting);
      lows.push(...result.lows);
      measured += result.measured;
    }
  }
  assert.equal(measured, all.length * SCHEMES.length * SCREENS.length * pairs.length);
  assert.equal(lows.length, 0, `${lows.length} under their mark:\n${lows.slice(0, 20).join("\n")}`);
});

test("an on-colour is white or black, never a grey between: bisecting to each flip along the greys, every probe meets 4.5:1", () => {
  const read = readSheet();
  const numbers = numbersFor(read, {});
  for (const scheme of SCHEMES) {
    const at: Context = { scheme, numbers, seeds: new Set(read.seeds), colours: read.derived };
    for (const pair of promisedPairs(read).filter((p) => p.text.startsWith("--on-"))) {
      const onColour = compileColour(parseOne(read.derived.get(pair.text)!), at);
      const probe = (grey: number) => {
        const seed = seedOf([toLinear(grey), toLinear(grey), toLinear(grey)]);
        const fill = luminance(seed.linear, true);
        const on = luminance(onColour(Object.fromEntries(read.seeds.map((name) => [name, seed]))), true);
        return { ratio: ratio(on, fill), lighter: on > fill };
      };
      assert.ok(probe(0).lighter && !probe(1).lighter, `${scheme} ${pair.text} is light on black and dark on white`);
      let low = 0;
      let high = 1;
      let least = Infinity;
      let where = 0;
      for (let mid = (low + high) / 2; mid > low && mid < high; mid = (low + high) / 2) {
        const result = probe(mid);
        if (result.ratio < least) [least, where] = [result.ratio, mid];
        if (result.lighter) low = mid;
        else high = mid;
      }
      assert.ok(least >= pair.mark, `${scheme} ${pair.text} on a grey of ${where} is ${least.toFixed(2)}:1`);
    }
  }
});

test("the plain theme is what the roles derive from the default seeds, and exactly where the roles can't be derived, a browser keeps those seeds", () => {
  const read = readSheet();
  const roles = [...read.plain.keys()].filter((name) => !read.seeds.includes(name));
  assert.deepEqual([...roles].sort(), [...read.derived.keys()].sort(), "the plain theme holds every derived role");
  const numbers = numbersFor(read, {});
  for (const scheme of SCHEMES) {
    const literal: Context = { scheme, numbers, seeds: new Set<string>(), colours: read.plain };
    const derive: Context = { scheme, numbers, seeds: new Set(read.seeds), colours: read.derived };
    const defaults = Object.fromEntries(read.seeds.map((name) => [name, seedOf(compileColour(parseOne(read.plain.get(name)!), literal)({}))]));
    for (const name of roles) {
      const plain = compileColour(parseOne(read.plain.get(name)!), literal)({});
      const derived = compileColour(parseOne(read.derived.get(name)!), derive)(defaults);
      // In linear light. The test's own round trip through OKLab leaves a grey seed a chroma near 4e-8, which the slide
      // (c / 0.08) carries to at most about 4e-7 here; a step of 0.001 in a literal's lightness moves the darkest, 0.14,
      // by 6e-5. 1e-6 sits between.
      assert.ok(
        plain.every((channel, i) => Math.abs(channel - derived[i]!) < 1e-6),
        `${scheme} ${name}: the plain theme's ${asOklch(plain)}, derived ${asOklch(derived)}`,
      );
    }
  }
  const tidy = (text: string | undefined) => text?.replace(/\s+/g, " ").trim();
  const pinned = read.blocks.pinned.values;
  for (const name of read.seeds) assert.equal(tidy(pinned.get(name)), tidy(read.plain.get(name)), `${name} where roles can't be derived`);
  assert.equal(read.conditions.fallback, `not ${read.conditions.derive}`, "the seeds are pinned exactly where the roles aren't derived");
});

test("`!important` stands on the seeds where the package's must beat a site's own, and nowhere else", () => {
  const read = readSheet();
  // Where roles can't be derived, a site's seed would meet on-colours and text chosen for the package's; under forced
  // colours, an on-colour paired with a system colour.
  const pinning = new Set(["pinned", "forced"]);
  for (const [name, block] of Object.entries(read.blocks)) {
    assert.deepEqual([...block.important].sort(), pinning.has(name) ? [...read.seeds].sort() : [], `!important in the ${name} block`);
  }
  assert.equal(read.importantCount, 2 * read.seeds.length, "no !important anywhere else in the sheet");
});

/** CSS Color 4's system colours, and the text colour paired with each background among them. */
const SYSTEM_COLOURS = [
  "AccentColor", "AccentColorText", "ActiveText", "ButtonBorder", "ButtonFace", "ButtonText", "Canvas", "CanvasText", "Field",
  "FieldText", "GrayText", "Highlight", "HighlightText", "LinkText", "Mark", "MarkText", "SelectedItem", "SelectedItemText",
  "VisitedText",
];
const SYSTEM_TEXT: Readonly<Record<string, string>> = {
  AccentColor: "AccentColorText",
  ButtonFace: "ButtonText",
  Canvas: "CanvasText",
  Field: "FieldText",
  Highlight: "HighlightText",
  Mark: "MarkText",
  SelectedItem: "SelectedItemText",
};

test("under forced colours every seed and role is a system colour, each on-colour its fill's own text, in a block that wins a tie with each block above it", () => {
  const read = readSheet();
  const { forced } = read.blocks;
  assert.equal(read.conditions.forced.replace(/\s+/g, " ").trim(), "(forced-colors: active)", "the forced block applies exactly under forced colours");
  const system = (value: string | undefined) => SYSTEM_COLOURS.find((name) => name.toLowerCase() === value?.trim().toLowerCase());
  assert.deepEqual([...forced.values.keys()].sort(), [...read.seeds, ...read.derived.keys()].sort(), "forced colours set every seed and role");
  for (const [name, value] of forced.values) assert.ok(system(value), `${name}: ${value} is a system colour`);
  for (const pair of promisedPairs(read).filter((p) => p.text.startsWith("--on-"))) {
    const fill = system(forced.values.get(pair.on));
    assert.equal(system(forced.values.get(pair.text)), fill && SYSTEM_TEXT[fill], `${pair.text} on ${pair.on} is ${fill}'s own text colour`);
  }
  for (const above of ["plain", "derived", "pinned"] as const) {
    assert.ok(forced.line > read.blocks[above].line, `forced colours come after the ${above} block, so they win a tie with it`);
  }
});

test("a value is read as CSS reads it: math only inside calc(), min(), max() and clamp(), and a slash before an alpha", () => {
  for (const text of ["oklch(from var(--brand) 0.985 - 0.1 c h)", "oklch(from var(--brand) l c * 2 h)", "oklch(from var(--brand) (l) c h)"]) {
    assert.throws(() => parse(text), /outside calc\(\), min\(\), max\(\) and clamp\(\)/, text);
  }
  const colour = parseOne("oklch(from var(--brand) calc(0.985 - 0.1) min(c * 2, 0.4) h / 1)");
  if (colour.kind !== "call") throw new Error("oklch() reads as a function");
  assert.deepEqual(colourParts(colour).alpha, { kind: "number", value: 1 });
});

test("every derived role is opaque, from a translucent seed too", () => {
  const read = readSheet();
  const numbers = numbersFor(read, {});
  for (const scheme of SCHEMES) {
    const at: Context = { scheme, numbers, seeds: new Set(read.seeds), colours: read.derived };
    for (const [name, text] of read.derived) assert.equal(alphaOf(parseOne(text), at, 0.5), 1, `${scheme} ${name} from seeds at alpha 0.5`);
  }
});
