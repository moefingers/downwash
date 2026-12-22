// Shorthands and logical properties, to physical longhands and back. A horizontal, left-to-right
// page is assumed for comparing; the stylesheet written back is logical, so it needn't be.
//
// Two declarations compete wherever they set a longhand in common: a shorthand sets every longhand it
// names (CSS Cascade 4, section 3), and the cascade then runs per longhand. Which longhands each property
// sets comes from a browser (properties.ts). A few families are also read by value (`padding: 1rem 2rem`
// as its four sides), so a value written either way compares equal; every other shorthand is read by what
// it sets, and compares equal only to the same declaration.

import { ALIASES, LONGHANDS, SHORTHANDS } from "./properties.ts";
import { splitTopLevel } from "./values.ts";

const SIDES = ["top", "right", "bottom", "left"] as const;

/** `a b c d`, in CSS's one-to-four-value order, as top, right, bottom, left. */
function fourValues(value: string): [string, string, string, string] | null {
  const parts = splitTopLevel(value, " ");
  const [a, b, c, d] = parts;
  if (a === undefined) return null;
  if (b === undefined) return [a, a, a, a];
  if (c === undefined) return [a, b, a, b];
  if (d === undefined) return [a, b, c, b];
  return parts.length === 4 ? [a, b, c, d] : null;
}

function pair(value: string): [string, string] | null {
  const parts = splitTopLevel(value, " ");
  if (parts.length === 1) return [parts[0]!, parts[0]!];
  return parts.length === 2 ? [parts[0]!, parts[1]!] : null;
}

/** How a side-based family writes each side: `padding-top`, `border-top-width`, `top`. */
interface Family {
  all: string;
  side: (side: (typeof SIDES)[number]) => string;
  logical: (axis: "block" | "inline", edge?: "start" | "end") => string;
}

const FAMILIES: Family[] = [
  {
    all: "padding",
    side: (s) => `padding-${s}`,
    logical: (a, e) => `padding-${a}${e ? `-${e}` : ""}`,
  },
  {
    all: "margin",
    side: (s) => `margin-${s}`,
    logical: (a, e) => `margin-${a}${e ? `-${e}` : ""}`,
  },
  {
    all: "inset",
    side: (s) => s,
    logical: (a, e) => `inset-${a}${e ? `-${e}` : ""}`,
  },
  {
    all: "border-width",
    side: (s) => `border-${s}-width`,
    logical: (a, e) => `border-${a}${e ? `-${e}` : ""}-width`,
  },
  {
    all: "border-style",
    side: (s) => `border-${s}-style`,
    logical: (a, e) => `border-${a}${e ? `-${e}` : ""}-style`,
  },
  {
    all: "border-color",
    side: (s) => `border-${s}-color`,
    logical: (a, e) => `border-${a}${e ? `-${e}` : ""}-color`,
  },
];

const SIZES: Record<string, string> = {
  "inline-size": "width",
  "block-size": "height",
  "min-inline-size": "min-width",
  "min-block-size": "min-height",
  "max-inline-size": "max-width",
  "max-block-size": "max-height",
};

const CORNERS: Record<string, string> = {
  "border-start-start-radius": "border-top-left-radius",
  "border-start-end-radius": "border-top-right-radius",
  "border-end-end-radius": "border-bottom-right-radius",
  "border-end-start-radius": "border-bottom-left-radius",
};

const EXPAND = new Map<string, (value: string) => [string, string][] | null>();

for (const family of FAMILIES) {
  const [top, right, bottom, left] = SIDES.map(family.side) as [string, string, string, string];
  EXPAND.set(family.all, (value) => {
    const four = fourValues(value);
    return four && [[top, four[0]], [right, four[1]], [bottom, four[2]], [left, four[3]]];
  });
  EXPAND.set(family.logical("block"), (value) => {
    const two = pair(value);
    return two && [[top, two[0]], [bottom, two[1]]];
  });
  EXPAND.set(family.logical("inline"), (value) => {
    const two = pair(value);
    return two && [[left, two[0]], [right, two[1]]];
  });
  EXPAND.set(family.logical("block", "start"), (value) => [[top, value]]);
  EXPAND.set(family.logical("block", "end"), (value) => [[bottom, value]]);
  EXPAND.set(family.logical("inline", "start"), (value) => [[left, value]]);
  EXPAND.set(family.logical("inline", "end"), (value) => [[right, value]]);
}
for (const [logical, physical] of Object.entries(SIZES)) {
  EXPAND.set(logical, (value) => [[physical, value]]);
}
for (const [logical, physical] of Object.entries(CORNERS)) {
  EXPAND.set(logical, (value) => [[physical, value]]);
}
EXPAND.set("border-radius", (value) => {
  if (value.includes("/")) return null;
  const four = fourValues(value);
  return (
    four && [
      ["border-top-left-radius", four[0]],
      ["border-top-right-radius", four[1]],
      ["border-bottom-right-radius", four[2]],
      ["border-bottom-left-radius", four[3]],
    ]
  );
});
EXPAND.set("gap", (value) => {
  const two = pair(value);
  return two && [["row-gap", two[0]], ["column-gap", two[1]]];
});
EXPAND.set("overflow", (value) => {
  const two = pair(value);
  return two && [["overflow-x", two[0]], ["overflow-y", two[1]]];
});

const LINE_STYLE = /^(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i;
const LINE_WIDTH = /^(?:thin|medium|thick|-?(?:\d+(?:\.\d+)?|\.\d+)[a-z]*|(?:calc|min|max|clamp)\(.*\))$/is;
const WIDE = /^(?:inherit|initial|unset|revert|revert-layer)$/i;

/**
 * A `border` value's width, style and colour, each part it leaves out at its initial value. A `var()` is the one part
 * the other two don't say; null where the parts can't be told apart.
 */
function borderParts(value: string): { width: string; style: string; color: string } | null {
  const parts = splitTopLevel(value, " ");
  if (parts.length === 1 && WIDE.test(parts[0]!)) return { width: parts[0]!, style: parts[0]!, color: parts[0]! };
  if (parts.length === 0 || parts.length > 3) return null;
  const read: { width?: string; style?: string; color?: string } = {};
  const vars: string[] = [];
  for (const part of parts) {
    if (WIDE.test(part)) return null;
    if (/var\(/i.test(part)) vars.push(part);
    else if (read.style === undefined && LINE_STYLE.test(part)) read.style = part;
    else if (read.width === undefined && LINE_WIDTH.test(part)) read.width = part;
    else if (read.color === undefined) read.color = part;
    else return null;
  }
  if (vars.length > 0) {
    const missing = (["width", "style", "color"] as const).filter((part) => read[part] === undefined);
    if (vars.length !== 1 || parts.length !== 3 || missing.length !== 1) return null;
    read[missing[0]!] = vars[0]!;
  }
  return { width: read.width ?? "medium", style: read.style ?? "none", color: read.color ?? "currentcolor" };
}

/** The sides a border shorthand sets, on a left-to-right page. */
const BORDER_SIDES: Record<string, (typeof SIDES)[number][]> = {
  border: [...SIDES],
  "border-top": ["top"],
  "border-right": ["right"],
  "border-bottom": ["bottom"],
  "border-left": ["left"],
  "border-block": ["top", "bottom"],
  "border-inline": ["left", "right"],
  "border-block-start": ["top"],
  "border-block-end": ["bottom"],
  "border-inline-start": ["left"],
  "border-inline-end": ["right"],
};
for (const [name, sides] of Object.entries(BORDER_SIDES)) {
  EXPAND.set(name, (value) => {
    const read = borderParts(value);
    if (!read) return null;
    const out = sides.flatMap((side): [string, string][] => [
      [`border-${side}-width`, read.width],
      [`border-${side}-style`, read.style],
      [`border-${side}-color`, read.color],
    ]);
    // `border` resets the border image too, to its initial value or the keyword it says.
    if (name === "border") out.push(["border-image", WIDE.test(value.trim()) ? value.trim() : "none"]);
    return out;
  });
}

/** A declaration as the physical longhands it sets, where its value can be read that way; else as it is. */
export function expand(prop: string, value: string): [string, string][] {
  return EXPAND.get(prop)?.(value) ?? [[prop, value]];
}

/** Prefixes the build adds itself, at any floor that needs them: written beside their twin. */
export const BUILD_PREFIXED = /^-webkit-(?:backdrop-filter|user-select|hyphens|box-decoration-break|background-clip|mask-[a-z-]+)$/;

/**
 * The name the cascade knows a property by: an alias is the property it names, as the browser's table says
 * (`word-wrap` is `overflow-wrap`, `-webkit-user-select` is `user-select`). Any other name is its own.
 */
export function canonical(prop: string): string {
  if (prop.startsWith("--")) return prop;
  const name = prop.toLowerCase();
  return ALIASES[name] ?? name;
}

/**
 * A rule's declarations without each prefix the build adds (BUILD_PREFIXED) that the browser's table doesn't
 * alias where the same rule says its plain twin with the same value: the build writes it again from the twin.
 * A lone prefixed declaration, or one whose twin says something else, is its own property, compared and
 * written as it is.
 */
export function withoutBuildTwins<T extends { prop: string; value: string; important?: boolean }>(decls: T[]): T[] {
  return decls.filter((decl) => {
    const name = decl.prop.toLowerCase();
    if (!BUILD_PREFIXED.test(name) || ALIASES[name]) return true;
    const twin = name.slice("-webkit-".length);
    return !decls.some((other) => other.prop.toLowerCase() === twin && other.value.trim() === decl.value.trim() && Boolean(other.important) === Boolean(decl.important));
  });
}

/** A logical longhand as the physical one it is on a horizontal, left-to-right page. */
const PHYSICAL = new Map<string, string>();
for (const [name, read] of EXPAND) {
  const one = read("0");
  if (one?.length === 1 && one[0]![0] !== name) PHYSICAL.set(name, one[0]![0]);
}
const EDGES: Record<string, string> = { "block-start": "top", "block-end": "bottom", "inline-start": "left", "inline-end": "right" };
for (const base of ["scroll-margin", "scroll-padding"]) {
  for (const [logical, side] of Object.entries(EDGES)) PHYSICAL.set(`${base}-${logical}`, `${base}-${side}`);
}
for (const base of ["overflow", "overscroll-behavior"]) {
  PHYSICAL.set(`${base}-block`, `${base}-y`);
  PHYSICAL.set(`${base}-inline`, `${base}-x`);
}
PHYSICAL.set("contain-intrinsic-block-size", "contain-intrinsic-height");
PHYSICAL.set("contain-intrinsic-inline-size", "contain-intrinsic-width");
const CORNER_SHAPES: Record<string, string> = { "start-start": "top-left", "start-end": "top-right", "end-start": "bottom-left", "end-end": "bottom-right" };
for (const [logical, physical] of Object.entries(CORNER_SHAPES)) PHYSICAL.set(`corner-${logical}-shape`, `corner-${physical}-shape`);

/** What `all` leaves alone, custom properties aside. */
const NOT_ALL = new Set(["all", "direction", "unicode-bidi"]);
const MEMBERS = new Map<string, readonly string[]>();

/**
 * The physical longhands a property sets, as the browser lists them: a shorthand's members; for `all`, every
 * longhand but `direction` and `unicode-bidi`; for an alias, its property's; for a longhand, a custom
 * property or a name the browser doesn't know, itself.
 */
export function longhandsOf(prop: string): readonly string[] {
  let members = MEMBERS.get(prop);
  if (!members) {
    const name = canonical(prop);
    const listed = name === "all" ? LONGHANDS.filter((longhand) => !NOT_ALL.has(longhand)) : (SHORTHANDS[name] ?? [name]);
    members = [...new Set(listed.map((longhand) => PHYSICAL.get(longhand) ?? longhand))];
    MEMBERS.set(prop, members);
  }
  return members;
}

/** The declaration that sets a longhand: written as the longhand where it sets only that one, else as the property it is. */
export interface Setter {
  prop: string;
  value: string;
}

/** How a setter compares: its value, or `prop: value` for a declaration that sets more than this longhand. */
export function setterText(setter: Setter, longhand: string): string {
  return setter.prop === longhand ? setter.value : `${setter.prop}: ${setter.value}`;
}

/** Which declaration sets each longhand when these apply in order: a later one takes every longhand it sets. */
export function byLonghand(decls: Iterable<readonly [string, string]>): Map<string, Setter> {
  const out = new Map<string, Setter>();
  for (const [prop, value] of decls) {
    const members = longhandsOf(prop);
    const setter = members.length === 1 ? { prop: members[0]!, value } : { prop: canonical(prop), value };
    for (const longhand of members) out.set(longhand, setter);
  }
  return out;
}

/** One change between two sides, per pair of declarations rather than per longhand. */
export interface LonghandChange {
  /** The property the old side's declaration is written as; the new side's where the old side has none. */
  prop: string;
  /** Each side's value as compared, `other-prop: value` where the declaration is another property's. Absent where nothing sets it. */
  before: string | undefined;
  after: string | undefined;
  /** Both sides one property's declaration, the fallback counting as one: the property and its two values. */
  values?: { prop: string; before: string; after: string };
}

/**
 * The longhands two lists of declarations set differently, each list applied in order. `fallback` is what a
 * longhand is where nothing sets it, where that's known. Longhands that changed alike, from one declaration
 * to another, are one change.
 */
export function longhandChanges(
  x: Iterable<readonly [string, string]>,
  y: Iterable<readonly [string, string]>,
  fallback: (longhand: string) => string | undefined = () => undefined,
): LonghandChange[] {
  const left = byLonghand(x);
  const right = byLonghand(y);
  const out = new Map<string, LonghandChange>();
  const or = (setter: Setter | undefined, longhand: string): Setter | undefined => {
    if (setter) return setter;
    const value = fallback(longhand);
    return value === undefined ? undefined : { prop: longhand, value };
  };
  for (const longhand of new Set([...left.keys(), ...right.keys()])) {
    const was = or(left.get(longhand), longhand);
    const now = or(right.get(longhand), longhand);
    if (!was && !now) continue;
    if (was && now && setterText(was, longhand) === setterText(now, longhand)) continue;
    const key = JSON.stringify([was?.prop, was?.value, now?.prop, now?.value]);
    if (out.has(key)) continue;
    const prop = (was ?? now)!.prop;
    const shown = (setter: Setter | undefined) => setter && (setter.prop === prop ? setter.value : `${setter.prop}: ${setter.value}`);
    out.set(key, {
      prop,
      before: shown(left.get(longhand)),
      after: shown(right.get(longhand)),
      ...(was && now && was.prop === now.prop ? { values: { prop, before: was.value, after: now.value } } : {}),
    });
  }
  return [...out.values()];
}

/**
 * The shortest logical declarations for one rule's longhands, each group where it first appears. A longhand
 * joins its group only if nothing between sets it too: moved ahead of a shorthand that does, it would lose.
 */
export function compress(props: Map<string, string>): [string, string][] {
  const list = [...props];
  const done = new Set<number>();
  const out: [string, string][] = [];
  /** The group's members from `index` on that can move up to it. */
  const gather = (index: number, members: readonly string[]): Map<string, string> => {
    const found = new Map<string, string>();
    list.forEach(([prop, value], at) => {
      if (at < index || done.has(at) || !members.includes(prop)) return;
      if (list.slice(index + 1, at).some(([between]) => between !== prop && longhandsOf(between).includes(prop))) return;
      found.set(prop, value);
      done.add(at);
    });
    return found;
  };
  list.forEach(([prop, value], index) => {
    if (done.has(index)) return;
    const family = FAMILIES.find((f) => SIDES.some((s) => f.side(s) === prop));
    if (family) {
      out.push(...compressSides(family, gather(index, SIDES.map(family.side))));
      return;
    }
    if (prop === "row-gap" || prop === "column-gap") {
      const found = gather(index, ["row-gap", "column-gap"]);
      const row = found.get("row-gap");
      const column = found.get("column-gap");
      if (row !== undefined && column !== undefined) {
        out.push(["gap", row === column ? row : `${row} ${column}`]);
      } else if (row !== undefined) out.push(["row-gap", row]);
      else out.push(["column-gap", column!]);
      return;
    }
    if (prop === "overflow-x" || prop === "overflow-y") {
      const found = gather(index, ["overflow-x", "overflow-y"]);
      const x = found.get("overflow-x");
      const y = found.get("overflow-y");
      if (x !== undefined && y !== undefined) out.push(["overflow", x === y ? x : `${x} ${y}`]);
      else if (x !== undefined) out.push(["overflow-x", x]);
      else out.push(["overflow-y", y!]);
      return;
    }
    if (prop.endsWith("-radius") && Object.values(CORNERS).includes(prop)) {
      const corners = Object.values(CORNERS);
      const found = gather(index, corners);
      const values = corners.map((corner) => found.get(corner));
      if (values.every((v) => v !== undefined && v === values[0])) out.push(["border-radius", values[0]!]);
      else {
        for (const [logical, physical] of Object.entries(CORNERS)) {
          const v = found.get(physical);
          if (v !== undefined) out.push([logical, v]);
        }
      }
      return;
    }
    const logicalSize = Object.entries(SIZES).find(([, physical]) => physical === prop)?.[0];
    done.add(index);
    out.push([logicalSize ?? prop, value]);
  });
  return out;
}

function compressSides(family: Family, props: Map<string, string>): [string, string][] {
  const [t, r, b, l] = SIDES.map((side) => props.get(family.side(side)));
  if (t !== undefined && r !== undefined && b !== undefined && l !== undefined) {
    if (t === b && l === r) return [[family.all, t === l ? t : `${t} ${l}`]];
    if (l === r) return [[family.all, `${t} ${l} ${b}`]];
    return [[family.all, `${t} ${r} ${b} ${l}`]];
  }
  const out: [string, string][] = [];
  if (t !== undefined && b !== undefined) {
    out.push([family.logical("block"), t === b ? t : `${t} ${b}`]);
  } else if (t !== undefined) out.push([family.logical("block", "start"), t]);
  else if (b !== undefined) out.push([family.logical("block", "end"), b]);
  if (l !== undefined && r !== undefined) {
    out.push([family.logical("inline"), l === r ? l : `${l} ${r}`]);
  } else if (l !== undefined) out.push([family.logical("inline", "start"), l]);
  else if (r !== undefined) out.push([family.logical("inline", "end"), r]);
  return out;
}
