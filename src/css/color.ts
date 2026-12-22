// Enough colour to read a contrast ratio and to compare what two colours paint: hex, rgb(), hsl(),
// lab(), lch(), oklab(), oklch(), color-mix() in oklab, composited over what's under them, by WCAG's
// formula. A browser computes a colour in the space it was written in, and a build may rewrite one
// space into another for older browsers, so the same paint can arrive as lab() once and oklch() next.

import { splitTopLevel } from "./values.ts";

/** Gamma-encoded sRGB, 0 to 1, with alpha. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

type Vec3 = [number, number, number];

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clampTo = (c: number, top: number) => Math.min(top, Math.max(0, c));
const clamp = (c: number) => clampTo(c, 1);

/** Linear sRGB from OKLab, unclipped. */
function oklabToLinear(L: number, a: number, b: number): Vec3 {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function linearToOklab([R, G, B]: Vec3): Vec3 {
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** CIE Lab (D50) to linear sRGB, unclipped, by CSS Color 4's conversions: Lab to XYZ D50, Bradford to D65, then sRGB. */
function labToLinear(L: number, a: number, b: number): Vec3 {
  const κ = 24389 / 27;
  const ε = 216 / 24389;
  const fy = (L + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const x = (fx ** 3 > ε ? fx ** 3 : (116 * fx - 16) / κ) * (0.3457 / 0.3585);
  const y = L > κ * ε ? fy ** 3 : L / κ;
  const z = (fz ** 3 > ε ? fz ** 3 : (116 * fz - 16) / κ) * ((1 - 0.3457 - 0.3585) / 0.3585);
  const X = 0.955473421488075 * x - 0.02309845494876471 * y + 0.06325924320057072 * z;
  const Y = -0.0283697093338637 * x + 1.0099953980813041 * y + 0.021041441191917323 * z;
  const Z = 0.012314014864481998 * x - 0.020507649298898964 * y + 1.330365926242124 * z;
  return [
    3.2409699419045226 * X - 1.537383177570094 * Y - 0.4986107602930034 * Z,
    -0.9692436362808796 * X + 1.8759675015077202 * Y + 0.04155505740717559 * Z,
    0.05563007969699366 * X - 0.20397695888897652 * Y + 1.0569715142428786 * Z,
  ];
}

/** Gamma-encoded sRGB, clipped to what sRGB paints. */
function fromLinear([R, G, B]: Vec3, alpha: number): Rgba {
  return { r: clamp(toGamma(R)), g: clamp(toGamma(G)), b: clamp(toGamma(B)), a: alpha };
}

function fromHsl(h: number, s: number, l: number, a: number): Rgba {
  const k = (n: number) => (n + h / 30) % 12;
  const t = s * Math.min(l, 1 - l);
  const f = (n: number) => l - t * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return { r: f(0), g: f(8), b: f(4), a };
}

/**
 * The components a colour leaves `none` that color-mix() in OKLab takes from the other colour, as browsers carry them: L
 * from lab(), lch(), oklab(), oklch() and hsl()'s lightness; a and b from lab() and oklab(); alpha from any.
 */
interface Missing {
  L: boolean;
  a: boolean;
  b: boolean;
  alpha: boolean;
}

/** A colour as read: what it paints, where it sits in OKLab before clipping, and what it leaves missing. */
interface Read {
  color: Rgba;
  lab: Vec3;
  missing: Missing;
}

const PRESENT: Missing = { L: false, a: false, b: false, alpha: false };

/** A colour written in sRGB, whose channels clip to sRGB's range before it's placed in OKLab. */
function inSrgb(color: Rgba, missing = PRESENT): Read {
  const linear = [color.r, color.g, color.b].map((c) => toLinear(clamp(c))) as Vec3;
  return { color, lab: linearToOklab(linear), missing };
}

function inOklab(lab: Vec3, alpha: number, missing: Missing): Read {
  return { color: fromLinear(oklabToLinear(...lab), alpha), lab, missing };
}

function inLab(L: number, a: number, b: number, alpha: number, missing: Missing): Read {
  const linear = labToLinear(L, a, b);
  return { color: fromLinear(linear, alpha), lab: linearToOklab(linear), missing };
}

const PLAIN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?$/;

/** The largest number a browser keeps, a 32-bit float's; one past it is clamped to it. */
const LARGEST = 3.4028234663852886e38;

/**
 * A channel: a number, a percentage of `percentOf`, or `none`, which is 0 (CSS Color 4, "missing components"). One past
 * the largest a browser keeps is that one. NaN for anything else.
 */
function number(text: string, percentOf = 1): number {
  if (text === "none") return 0;
  if (!PLAIN.test(text)) return Number.NaN;
  const n = text.endsWith("%") ? (Number(text.slice(0, -1)) / 100) * percentOf : Number(text);
  return Math.min(LARGEST, Math.max(-LARGEST, n));
}

/** Degrees in one of each angle unit. */
const ANGLE: Record<string, number> = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };

/** A hue in degrees from 0 to 360: a number of degrees, an angle, or `none`. NaN for a percentage, which a hue never takes. */
function hue(text: string): number {
  if (text === "none") return 0;
  const [, value = "", unit = "deg"] = /^(.*?)(deg|grad|rad|turn)?$/.exec(text) ?? [];
  if (value.endsWith("%")) return Number.NaN;
  const degrees = number(value) * ANGLE[unit]!;
  return ((degrees % 360) + 360) % 360;
}

/** The functions that also take the legacy form, channels and alpha between commas. */
const LEGACY = new Set(["rgb", "rgba", "hsl", "hsla"]);

/**
 * The three channels and alpha of `name(a b c / d)`, or of `name(a, b, c, d)` where the function takes that form; null for
 * any other shape, as a relative colour's: commas with a slash, `none` between commas, or a second slash.
 */
function channels(
  name: string,
  inner: string,
): { parts: [string, string, string]; alpha: number; alphaNone: boolean; legacy: boolean } | null {
  const slashes = splitTopLevel(inner, "/");
  if (slashes.length > 2) return null;
  const [main = "", slash] = slashes;
  const listed = splitTopLevel(main, ",").map((part) => part.trim());
  if (listed.length > 1) {
    const [a, b, c, d] = listed;
    if (!LEGACY.has(name) || slash !== undefined || a === undefined || b === undefined || c === undefined || listed.length > 4) return null;
    if (listed.includes("none")) return null;
    return { parts: [a, b, c], alpha: number(d ?? "1"), alphaNone: false, legacy: true };
  }
  const [a, b, c, ...rest] = splitTopLevel(main, " ");
  if (a === undefined || b === undefined || c === undefined || rest.length > 0) return null;
  return { parts: [a, b, c], alpha: number(slash ?? "1"), alphaNone: slash === "none", legacy: false };
}

/**
 * The longest colour read, and the most color-mix() calls read inside one another. Browsers read longer and deeper; past
 * either, a colour is left unread, so reading one never takes long.
 */
const LONGEST_COLOUR = 2 ** 16;
const DEEPEST_MIX = 64;

/**
 * The widest OKLab a, b or chroma read in oklab() and oklch(), and the widest of any OKLab coordinate of a colour entering
 * a mix. Past about 1e13 there, browsers' arithmetic overflows and paints white.
 */
const WIDEST = 1e12;

/**
 * A colour in any of the supported forms. Null for any other form, for one with a channel that isn't a plain value, such
 * as a `calc()` or a relative colour's, and for one past LONGEST_COLOUR, DEEPEST_MIX or WIDEST. Custom properties must be
 * resolved first.
 */
export function parseColor(text: string): Rgba | null {
  if (text.length > LONGEST_COLOUR) return null;
  return settled(readColor(text, 0))?.color ?? null;
}

/** A colour read with every channel a finite number, each clamped to its range; null where one isn't. */
function settled(read: Read | null): Read | null {
  if (!read) return null;
  const { r, g, b, a } = read.color;
  if (![r, g, b, a, ...read.lab].every((channel) => Number.isFinite(channel))) return null;
  return { ...read, color: { r: clamp(r), g: clamp(g), b: clamp(b), a: clamp(a) } };
}

/** As parseColor, inside `depth` mixes, but a channel it can't read is NaN, which compares false with every ratio. */
function readColor(text: string, depth: number): Read | null {
  const value = text.trim().toLowerCase();
  if (value === "transparent") return inSrgb({ r: 0, g: 0, b: 0, a: 0 });
  if (value === "white") return inSrgb({ r: 1, g: 1, b: 1, a: 1 });
  if (value === "black") return inSrgb({ r: 0, g: 0, b: 0, a: 1 });
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value);
  if (hex) {
    const h = hex[1]!;
    const wide = h.length <= 4 ? [...h].map((c) => c + c).join("") : h;
    const at = (i: number) => parseInt(wide.slice(i, i + 2), 16) / 255;
    return inSrgb({ r: at(0), g: at(2), b: at(4), a: wide.length === 8 ? at(6) : 1 });
  }
  const call = /^([a-z-]+)\((.*)\)$/s.exec(value);
  if (!call) return null;
  const [, name, inner] = call as unknown as [string, string, string];
  if (name === "color-mix") return readMix(inner, depth);
  const read = channels(name, inner);
  if (!read) return null;
  const { parts, alpha, alphaNone, legacy } = read;
  const none = (i: number) => parts[i] === "none";
  const missing = (L: boolean, a = false, b = false): Missing => ({ L, a, b, alpha: alphaNone });
  if (name === "rgb" || name === "rgba") {
    // Between commas, the three are all numbers or all percentages.
    if (legacy && new Set(parts.map((part) => part.endsWith("%"))).size > 1) return null;
    const [r, g, b] = parts.map((part) => number(part, 255) / 255) as [number, number, number];
    return inSrgb({ r, g, b, a: alpha }, missing(false));
  }
  // Saturation and lightness run to 100, with or without the percent sign; between commas, only with it.
  if (name === "hsl" || name === "hsla") {
    if (legacy && !(parts[1].endsWith("%") && parts[2].endsWith("%"))) return null;
    const color = fromHsl(hue(parts[0]), clamp(number(parts[1], 100) / 100), clamp(number(parts[2], 100) / 100), alpha);
    return inSrgb(color, missing(none(2)));
  }
  // Lightness is clamped to its range and a negative chroma to 0 when the colour is read, as browsers do.
  if (name === "oklch") {
    const C = Math.max(0, number(parts[1], 0.4));
    if (C > WIDEST) return null;
    const h = (hue(parts[2]) * Math.PI) / 180;
    return inOklab([clamp(number(parts[0])), C * Math.cos(h), C * Math.sin(h)], alpha, missing(none(0)));
  }
  // Lab's lightness runs to 100, so 100% is 100; a and b take 100% as 125, and lch's chroma 100% as 150.
  if (name === "lab") {
    return inLab(clampTo(number(parts[0], 100), 100), number(parts[1], 125), number(parts[2], 125), alpha, missing(none(0), none(1), none(2)));
  }
  if (name === "lch") {
    const C = Math.max(0, number(parts[1], 150));
    const h = (hue(parts[2]) * Math.PI) / 180;
    return inLab(clampTo(number(parts[0], 100), 100), C * Math.cos(h), C * Math.sin(h), alpha, missing(none(0)));
  }
  if (name === "oklab") {
    const [a, b] = [number(parts[1], 0.4), number(parts[2], 0.4)];
    if (Math.abs(a) > WIDEST || Math.abs(b) > WIDEST) return null;
    return inOklab([clamp(number(parts[0])), a, b], alpha, missing(none(0), none(1), none(2)));
  }
  return null;
}

/**
 * `color-mix(in oklab, a p%, b q%)`, the method left out meaning OKLab, or null where either colour can't be read or a
 * share is outside 0% to 100%, as browsers drop both. Shares that come to 0% mix half and half at alpha 0.
 */
function readMix(inner: string, depth: number): Read | null {
  if (depth >= DEEPEST_MIX) return null;
  const pieces = splitTopLevel(inner, ",");
  const colours = pieces.length === 3 && pieces[0] === "in oklab" ? pieces.slice(1) : pieces.length === 2 ? pieces : null;
  if (!colours) return null;
  const a = mixPart(colours[0]!, depth);
  const b = mixPart(colours[1]!, depth);
  if (!a || !b) return null;
  const p = a.share ?? (b.share === undefined ? 0.5 : 1 - b.share);
  const q = b.share ?? 1 - p;
  if (p + q === 0) {
    const half = mixOklab(a.read, b.read, 0.5, 0.5);
    return { ...half, color: { ...half.color, a: 0 } };
  }
  return mixOklab(a.read, b.read, p, q);
}

/** One colour of a mix, and its share where one is written, before the colour or after it. The share is read first. */
function mixPart(piece: string, depth: number): { read: Read; share: number | undefined } | null {
  const parts = splitTopLevel(piece, " ");
  const at = parts[0]?.endsWith("%") ? 0 : parts.at(-1)?.endsWith("%") ? parts.length - 1 : -1;
  const share = at === -1 ? undefined : number(parts[at]!);
  if (share !== undefined && !(share >= 0 && share <= 1)) return null;
  const rest = parts.filter((_, i) => i !== at);
  const read = rest.length > 0 ? settled(readColor(rest.join(" "), depth + 1)) : null;
  if (!read || read.lab.some((coordinate) => Math.abs(coordinate) > WIDEST)) return null;
  return { read, share };
}

const AXES = ["L", "a", "b"] as const;

/**
 * color-mix() in OKLab, per CSS Color 5: a component one colour leaves missing takes the other's, and one both leave
 * missing is 0 and stays missing; then premultiplied and interpolated, before clipping. Where both leave alpha missing,
 * nothing is premultiplied (CSS Color 4: a missing alpha's premultiplied value is the value itself), and the mix has alpha 0.
 */
function mixOklab(x: Read, y: Read, p: number, q: number): Read {
  const total = p + q;
  const pn = p / total;
  const qn = q / total;
  const xLab: Vec3 = [...x.lab];
  const yLab: Vec3 = [...y.lab];
  const missing: Missing = { ...PRESENT, alpha: x.missing.alpha && y.missing.alpha };
  AXES.forEach((axis, i) => {
    if (x.missing[axis] && y.missing[axis]) {
      missing[axis] = true;
      xLab[i] = 0;
      yLab[i] = 0;
    } else if (x.missing[axis]) xLab[i] = yLab[i]!;
    else if (y.missing[axis]) yLab[i] = xLab[i]!;
  });
  if (missing.alpha) return inOklab([0, 1, 2].map((i) => xLab[i]! * pn + yLab[i]! * qn) as Vec3, 0, missing);
  const xAlpha = x.missing.alpha ? y.color.a : x.color.a;
  const yAlpha = y.missing.alpha ? x.color.a : y.color.a;
  const alpha = xAlpha * pn + yAlpha * qn;
  if (alpha === 0) return { color: { r: 0, g: 0, b: 0, a: 0 }, lab: [0, 0, 0], missing };
  const premul = (i: number) => (xLab[i]! * xAlpha * pn + yLab[i]! * yAlpha * qn) / alpha;
  return inOklab([premul(0), premul(1), premul(2)], alpha * Math.min(1, total), missing);
}

/** One colour painted over another. */
export function over(top: Rgba, under: Rgba): Rgba {
  const a = top.a + under.a * (1 - top.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (t: number, u: number) => (t * top.a + u * under.a * (1 - top.a)) / a;
  return { r: mix(top.r, under.r), g: mix(top.g, under.g), b: mix(top.b, under.b), a };
}

function luminance({ r, g, b }: Rgba): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG's contrast ratio between two opaque colours. */
export function contrast(a: Rgba, b: Rgba): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
