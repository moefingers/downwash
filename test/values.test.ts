import assert from "node:assert/strict";
import { test } from "node:test";
import { comparable, mapVars, reduceCalc, splitTopLevel } from "../src/css/values.ts";
import { compress, expand } from "../src/css/longhands.ts";
import { implied, exclusive, readSelector, specificity, escapeClass } from "../src/css/selector.ts";
import { contrast, over, parseColor } from "../src/css/color.ts";

test("splits at the top level only", () => {
  assert.deepEqual(splitTopLevel("a, rgb(0, 0, 0), b", ","), ["a", "rgb(0, 0, 0)", "b"]);
  assert.deepEqual(splitTopLevel("0 calc(1px + 2px) 3px", " "), ["0", "calc(1px + 2px)", "3px"]);
});

test("an escaped comma or parenthesis is part of a name: never a separator, never a nesting", () => {
  assert.deepEqual(splitTopLevel(".x\\,#y", ","), [".x\\,#y"]);
  assert.deepEqual(splitTopLevel(".x\\(, #y", ","), [".x\\(", "#y"]);
  // A class named `x,` beside an id weighs as both; one named `x(` hides no selector after it.
  assert.equal(specificity(".x\\,#y"), specificity(".x#y"));
  assert.equal(specificity(".x\\(, #y"), specificity("#y"));
});

test("mapVars substitutes, reads replacements again, and keeps what it's told to", () => {
  const table: Record<string, string> = { "--a": "var(--b)", "--b": "1px" };
  const lookup = (name: string, fallback: string | undefined) => table[name] ?? fallback ?? null;
  assert.equal(mapVars("calc(var(--a) * 2)", lookup), "calc(1px * 2)");
  assert.equal(mapVars("var(--none, 3px)", lookup), "3px");
  assert.equal(mapVars("var(--none)", lookup), "var(--none)");
  assert.equal(mapVars("var(--none, ) x", lookup).trim(), "x");
  // An escaped comma is part of the name: the fallback starts at the first comma after it.
  assert.equal(mapVars("var(--a\\,b, red)", (_name, fallback) => fallback ?? null), "red");
});

test("calc reduces as far as its terms allow", () => {
  assert.equal(reduceCalc("calc(0.25rem * 2)"), "0.5rem");
  assert.equal(reduceCalc("calc(calc(0.25rem * 2) * 0)"), "0rem");
  assert.equal(reduceCalc("calc(calc(0.25rem * 2) * calc(1 - 0))"), "0.5rem");
  assert.equal(reduceCalc("calc(calc(1 / 2 * 100%) * -1)"), "-50%");
  assert.equal(reduceCalc("calc(2px + 0px)"), "2px");
  assert.equal(reduceCalc("calc(var(--x) * 2)"), "calc(var(--x) * 2)");
  assert.equal(reduceCalc("calc(var(--x) * 1)"), "var(--x)");
  assert.equal(reduceCalc("calc(1rem + 2px)"), "calc(1rem + 2px)");
  assert.equal(reduceCalc("calc(1 / 0.75)"), "1.333333");
});

test("comparing treats the same value in other spellings as the same", () => {
  assert.equal(comparable("0.5rem"), comparable("8px"));
  assert.equal(comparable("calc(0.25rem * 2)"), comparable("8px"));
  assert.equal(comparable("0px"), comparable("0"));
  assert.equal(comparable("0rem"), comparable("0"));
  assert.equal(comparable("#fff"), comparable("white"));
  assert.notEqual(comparable("1rem"), comparable("15px"));
});

test("shorthands expand to physical longhands and come back logical", () => {
  assert.deepEqual(expand("padding-inline", "1px 2px"), [
    ["padding-left", "1px"],
    ["padding-right", "2px"],
  ]);
  assert.deepEqual(expand("margin-block-start", "1px"), [["margin-top", "1px"]]);
  assert.deepEqual(expand("inset", "0"), [
    ["top", "0"],
    ["right", "0"],
    ["bottom", "0"],
    ["left", "0"],
  ]);
  assert.deepEqual(expand("inline-size", "1px"), [["width", "1px"]]);
  const props = new Map([
    ["padding-top", "a"],
    ["padding-bottom", "a"],
    ["padding-left", "b"],
    ["padding-right", "b"],
    ["width", "c"],
    ["border-top-width", "d"],
    ["row-gap", "e"],
    ["column-gap", "e"],
  ]);
  assert.deepEqual(compress(props), [
    ["padding", "a b"],
    ["inline-size", "c"],
    ["border-block-start-width", "d"],
    ["gap", "e"],
  ]);
  assert.deepEqual(compress(new Map([["top", "1"], ["bottom", "1"]])), [["inset-block", "1"]]);
  assert.deepEqual(compress(new Map([["left", "1"]])), [["inset-inline-start", "1"]]);
});

test("a compressed block expands back to the same longhands", () => {
  const props = new Map([
    ["margin-top", "1px"],
    ["margin-right", "2px"],
    ["margin-bottom", "3px"],
    ["margin-left", "4px"],
    ["border-top-left-radius", "5px"],
  ]);
  const back = new Map(compress(props).flatMap(([prop, value]) => expand(prop, value)));
  assert.deepEqual([...back].sort(), [...props].sort());
});

test("selectors split into the element's states and the box they land on", () => {
  assert.deepEqual(readSelector("&:hover"), { states: [":hover"], subject: "" });
  assert.deepEqual(readSelector("&:where(.dark, .dark *):hover"), { states: [":where(.dark, .dark *)", ":hover"], subject: "" });
  assert.deepEqual(readSelector('&[data-state="open"]'), { states: ['[data-state="open"]'], subject: "" });
  assert.deepEqual(readSelector("&::before"), { states: [], subject: "::before" });
  assert.deepEqual(readSelector("&:hover::before"), { states: [":hover"], subject: "::before" });
  assert.deepEqual(readSelector("& > svg"), { states: [], subject: " > svg" });
  assert.deepEqual(readSelector("& svg"), { states: [], subject: " svg" });
  assert.deepEqual(readSelector(":is(& > *)"), { states: [], subject: " > *" });
  assert.deepEqual(readSelector(":where(& > :not(:last-child))"), { states: [], subject: ":where(& > :not(:last-child))" });
  // An attribute selector ends at its own closing bracket, not at one inside its quoted value.
  assert.deepEqual(readSelector('&[class~="w-[10px]"]'), { states: ['[class~="w-[10px]"]'], subject: "" });
  assert.deepEqual(readSelector("&[data-x=a\\]b]:hover"), { states: ["[data-x=a\\]b]", ":hover"], subject: "" });
  assert.equal(specificity('[title="]"] #x'), specificity("[title] #x"));
});

test("specificity counts as the browser does", () => {
  assert.equal(specificity("&"), specificity(".a"));
  assert.ok(specificity("&:hover") > specificity("&"));
  assert.equal(specificity("&:where(.dark, .dark *)"), specificity("&"));
  assert.equal(specificity(":where(& > :not(:last-child))"), 0);
  assert.equal(specificity("&:not(.a, .b.c)"), specificity(".x.b.c"));
  assert.ok(specificity("&::before") > specificity("&"));
  assert.ok(specificity("&::before") < specificity("&:hover"));
});

test("a wider breakpoint implies a narrower one", () => {
  assert.ok(implied("@media (width >= 40rem)", "@media (width >= 48rem)"));
  assert.ok(!implied("@media (width >= 48rem)", "@media (width >= 40rem)"));
  assert.ok(implied("@media (width < 48rem)", "@media (width < 40rem)"));
  assert.ok(exclusive("@media (width >= 48rem)", "@media (width < 40rem)"));
  assert.ok(!exclusive("@media (width >= 40rem)", "@media (width < 48rem)"));
});

test("class names escape as in a stylesheet", () => {
  assert.equal(escapeClass("hover:bg-muted/50"), "hover\\:bg-muted\\/50");
  assert.equal(escapeClass("data-[state=open]:p-1"), "data-\\[state\\=open\\]\\:p-1");
  assert.equal(escapeClass("gap-1.5"), "gap-1\\.5");
  assert.equal(escapeClass("!p-2"), "\\!p-2");
  assert.equal(escapeClass("-mt-1"), "-mt-1");
});

test("contrast matches known values", () => {
  const white = parseColor("#fff")!;
  const black = parseColor("hsl(0 0% 0%)")!;
  assert.equal(contrast(white, black), 21);
  const gray = parseColor("rgb(118 118 118)")!;
  assert.ok(Math.abs(contrast(gray, white) - 4.54) < 0.01);
});

test("colours read in each form, and a tint composites over its surface", () => {
  const red = parseColor("oklch(62.8% 0.2577 29.23)")!;
  assert.ok(red.r > 0.98 && red.g < 0.05 && red.b < 0.05);
  const tint = parseColor("color-mix(in oklab, #000 50%, transparent)")!;
  assert.ok(Math.abs(tint.a - 0.5) < 1e-9);
  const painted = over(tint, parseColor("#fff")!);
  assert.ok(Math.abs(painted.r - 0.5) < 1e-6);
  assert.equal(parseColor("var(--unresolved)"), null);
});

test("a colour with a channel that isn't a plain value is null, in every form and inside a mix", () => {
  for (const text of [
    "oklch(from #0b5fff 0.97 0.01 h)",
    "oklch(0.97 calc(0.01 * 2) 80)",
    "oklab(from red l a b)",
    "lab(from red l a b)",
    "lch(from red l c h)",
    "rgb(from red r g b)",
    "rgb(calc(1 + 2) 0 0)",
    "hsl(from red h s l)",
    "rgb(0 0 0 / calc(1 / 2))",
    "color-mix(in oklab, oklch(from red l c h) 50%, white)",
    "light-dark(#fff, #000)",
    "oklch(from light-dark(#0b5fff, #6ea8ff) 0.97 0.01 h)",
    "oklch(clamp(0, 0.5, 1) 0.1 20)",
    "rgb(min(10, 20), 0, 0)",
    "oklch(0.5 0.1)",
    "rgb(1 2 3 4)",
    "rgb(1, 2, 3, 4, 5)",
    "rgb(1,,3)",
    "#fffff",
    "#fffffff",
  ]) {
    assert.equal(parseColor(text), null, text);
  }
  assert.ok(parseColor("oklch(0.5 none none / none)"), "`none` is a plain value, 0");
});

test("each way of writing one colour reads alike, and a channel past its range is held to it", () => {
  const same = (x: string, y: string) => {
    const p = parseColor(x);
    const q = parseColor(y);
    assert.ok(p && q, `${x} and ${y} are read`);
    for (const channel of ["r", "g", "b", "a"] as const) assert.ok(Math.abs(p[channel] - q[channel]) < 1e-9, `${x} / ${y}: ${channel} ${p[channel]} / ${q[channel]}`);
  };
  same("hsl(210 50 90)", "hsl(210 50% 90%)");
  same("hsl(210deg, 50%, 90%, 0.5)", "hsl(210 50% 90% / 50%)");
  same("rgb(10, 20, 30, .5)", "rgba(10 20 30 / 50%)");
  same("#abc", "#aabbcc");
  same("#abcd", "#aabbccdd");
  same("rgb(999 -5 0 / 2)", "rgb(255 0 0)");
});

test("lab() and lch() paint what the oklch() they were rewritten from paints", () => {
  const same = (x: string, y: string) => {
    const p = parseColor(x)!;
    const q = parseColor(y)!;
    for (const channel of ["r", "g", "b", "a"] as const) assert.ok(Math.abs(p[channel] - q[channel]) <= 1 / 255, `${x} / ${y}: ${channel} ${p[channel]} / ${q[channel]}`);
  };
  // Tailwind's palette as Chrome computes it, before and after Lightning CSS rewrote oklch() into lab().
  same("lab(90.6853% .399202 -1.45452)", "oklch(92% .004 286.32)");
  same("lab(56.9303% 76.8162 -8.07021)", "oklch(65.6% .241 354.308)");
  same("lab(57.1026% 64.2584 89.8886)", "oklch(64.6% .222 41.116)");
  same("lab(37.1566% 46.6433 50.5562)", "oklch(47% .157 37.304)");
  // A missing hue is 0, and an achromatic colour has none.
  same("lab(34.924% 0 0)", "oklch(43.9% 0 none)");
  same("lab(84.92% 0 0)", "oklch(87% 0 none)");
  // lch() is lab() in polar form.
  same("lch(56.9303% 77.2389 -5.9975)", "lab(56.9303% 76.8162 -8.07021)");
  same("lab(100% 0 0)", "#fff");
  same("lab(0% 0 0)", "#000");
  same("lab(56.9303% 76.8162 -8.07021 / 0.5)", "oklch(65.6% .241 354.308 / 0.5)");
});
