// Each check catches its planted problems, and the framework fails a stale exemption or a blind check.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { formatOutcome, runCheck, type Check } from "../src/check/framework.ts";
import { tokensCheck } from "../src/check/tokens.ts";
import { classesCheck, classProbes } from "../src/check/classes.ts";
import { layersCheck } from "../src/check/layers.ts";
import { breakpointsCheck, problemsIn } from "../src/check/breakpoints.ts";
import { scopesCheck, scopeProbes } from "../src/check/scopes.ts";
import { contrastCheck } from "../src/check/contrast.ts";
import { supportCheck } from "../src/check/support.ts";
import { parseColor } from "../src/css/color.ts";
import { expand } from "../src/css/longhands.ts";
import { exclusive, implied } from "../src/css/selector.ts";
import { comparable, lengthInRem, reduceCalc } from "../src/css/values.ts";
import { expandTransition } from "../src/migrate/verify.ts";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "downwash-check-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

for (const check of [tokensCheck, classesCheck, layersCheck, breakpointsCheck, scopesCheck, contrastCheck, supportCheck] as Check<never>[]) {
  test(`${check.name}: every probe is caught`, () => {
    for (const probe of check.probes()) assert.ok(probe.findings.length > 0, `${check.name}: ${probe.label}`);
  });
}

test("the source-reading probes are caught", () => {
  for (const probe of [...classProbes(ts), ...scopeProbes(ts)]) assert.ok(probe.findings.length > 0, probe.label);
});

test("a stale exemption fails, and a used one holds", async () => {
  const root = project({ "a.module.css": ".a { padding: 1rem; }\n" });
  const options = { root, directories: ["."] };
  const open = await runCheck(tokensCheck, options);
  assert.equal(open.ok, false);
  const key = open.findings[0]!.key!;
  const allowed = await runCheck(tokensCheck, options, [{ key, reason: "a reason" }]);
  assert.equal(allowed.ok, true);
  const stale = await runCheck(tokensCheck, options, [{ key, reason: "a reason" }, { key: "nothing", reason: "gone" }]);
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.stale, ["nothing"]);
});

test("tokens: a property one Module sets and another reads is judged by what it's set to", async () => {
  const reader = ".row { padding: var(--row-padding, var(--pad-2)) var(--pad-3); }\n";
  const onTokens = await runCheck(tokensCheck, { root: project({ "page.module.css": ".page { --row-padding: var(--pad-4); }\n", "row.module.css": reader }), directories: ["."] });
  assert.equal(onTokens.ok, true, JSON.stringify(onTokens.findings));
  const literal = await runCheck(tokensCheck, { root: project({ "page.module.css": ".page { --row-padding: 7px; }\n", "row.module.css": reader }), directories: ["."] });
  assert.equal(literal.ok, false);
  assert.match(literal.findings[0]!.message, /7px/);
  // A global sheet's declaration counts too, though only Modules are judged.
  const global = await runCheck(tokensCheck, { root: project({ "globals.css": ":root { --row-padding: 7px; }\n", "row.module.css": reader }), directories: ["."] });
  assert.equal(global.ok, false);
});

test("a check that read nothing is blind, and fails", async () => {
  const root = project({ "a.css": ".a { color: red; }\n" });
  const outcome = await runCheck(tokensCheck, { root, directories: ["."] });
  assert.equal(outcome.ok, false);
  assert.deepEqual(outcome.blind, ["it read nothing"]);
});

test("classes: a read that's missing, a rule nothing reads, and a plain class", async () => {
  const root = project({
    "a.module.css": ".used { color: red; }\n.dead { color: red; }\n",
    "A.tsx": 'import s from "./a.module.css";\nexport const a = <p className={s.used} id={s.gone} />;\nexport const b = <p className="flex" />;\n',
  });
  const outcome = await runCheck(classesCheck, { root, directories: ["."], typescript: ts });
  const messages = outcome.findings.map((finding) => finding.message).join("\n");
  assert.match(messages, /\.gone isn't in a\.module\.css/);
  assert.match(messages, /\.dead is defined and nothing reads it/);
  assert.match(messages, /plain class "flex"/);
  assert.doesNotMatch(messages, /\.used/);
});

test("classes: a Module imported from the root is found as the migration finds it, in the root, then the public folder; one neither holds is named", async () => {
  const root = project({
    "src/ui/a.module.css": ".used { color: red; }\n.dead { color: red; }\n",
    "static/shared/b.module.css": ".base { color: red; }\n",
    "src/A.tsx":
      'import s from "/src/ui/a.module.css";\nimport t from "/shared/b.module.css";\nimport u from "/gone.module.css";\nexport const a = <p className={s.used} id={t.base} title={u.lost} />;\n',
  });
  const outcome = await runCheck(classesCheck, { root, directories: ["src", "static"], typescript: ts, publicFolder: "static" });
  const messages = outcome.findings.map((finding) => finding.message).join("\n");
  // Read through a path from the root, `.used` is read and `.dead` isn't; the public folder's `.base` is read.
  assert.match(messages, /\.dead is defined and nothing reads it/);
  assert.doesNotMatch(messages, /\.used|\.base|nothing imports this Module/);
  assert.match(messages, /reads gone\.module\.css, which isn't there/);
});

test("classes: a key the code builds counts by its prefix, and the list of globals is checked", async () => {
  const root = project({
    "a.module.css": ".size_sm { color: red; }\n.size_lg { color: red; }\n",
    "A.tsx": 'import s from "./a.module.css";\nexport const a = (z: string) => <p className={`${s[`size_${z}`]} house`} />;\n',
  });
  const clean = await runCheck(classesCheck, { root, directories: ["."], typescript: ts, globalClasses: { house: "the site's frame" } });
  assert.deepEqual(clean.findings, []);
  const unused = await runCheck(classesCheck, { root, directories: ["."], typescript: ts, globalClasses: { house: "the site's frame", gone: "no longer" } });
  assert.ok(unused.findings.some((finding) => finding.message.includes('"gone"')));
});

test("layers: a Module out of its layer, and a built order that drifted", async () => {
  const root = project({
    "app/globals.css": "@layer reset, ui, page;\n",
    "ui/a.module.css": ".a { color: red; }\n",
    "ui/b.module.css": "@layer ui { .a { color: red; } }\n",
    "page/c.module.css": ".a { color: red; }\n",
    ".build/x.css": "@layer ui { .a { color: red; } } @layer reset { b { color: red; } } @layer page { i { color: red; } }\n",
  });
  const options = {
    root,
    entry: "app/globals.css",
    directories: ["ui", "page"],
    layers: [{ match: /^ui\//, layer: "ui" }],
    built: ".build",
  };
  const outcome = await runCheck(layersCheck, options);
  const messages = outcome.findings.map((finding) => `${finding.file} ${finding.message}`).join("\n");
  assert.match(messages, /ui\/a\.module\.css outside @layer ui/);
  assert.doesNotMatch(messages, /ui\/b/);
  assert.doesNotMatch(messages, /page\/c/);
  assert.match(messages, /layers built in the order ui, reset, page/);
});

test("scopes: inline levers need the mark", async () => {
  const root = project({
    "A.tsx": 'export const a = <p style={{ "--scope-pad": 2 }} />;\nexport const b = <p data-scope style={{ "--scope-pad": 2 }} />;\n',
  });
  const outcome = await runCheck(scopesCheck, { root, directories: ["."], typescript: ts });
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.findings[0]!.line, 1);
});

test("contrast: reads a real sheet per theme, tints included", async () => {
  const root = project({
    "t.css": `
      :root { --bg: #fff; --ink: hsl(0 0% 10%); --faint: hsl(0 0% 70%); --tint: color-mix(in oklab, hsl(0 0% 10%) 10%, transparent); }
      .dark { --bg: hsl(0 0% 10%); --ink: hsl(0 0% 90%); --faint: hsl(0 0% 30%); }
    `,
  });
  const passing = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--ink"], on: ["--bg", "--tint over --bg"], min: 4.5 }] });
  assert.equal(passing.ok, true, JSON.stringify(passing.findings));
  const failing = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--faint"], on: ["--bg"], min: 4.5 }] });
  assert.equal(failing.findings.length, 2);
  // A translucent surface and one it can't read are exempted apart.
  const keys = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--ink"], on: ["--tint", "--nope"], min: 4.5 }] });
  assert.deepEqual(keys.findings.map((finding) => finding.key).sort(), [
    "dark --ink on --nope unread",
    "dark --ink on --tint translucent",
    "light --ink on --nope unread",
    "light --ink on --tint translucent",
  ]);
});

/** `#f00` mixed half and half with `#00f`, `depth` times over, each mix inside the next. */
const nestedMix = (depth: number) => {
  let text = "#f00";
  for (let i = 0; i < depth; i++) text = `color-mix(in oklab, ${text} 50%, #00f)`;
  return text;
};

test("colours: read as browsers read them; what browsers drop, and what downwash doesn't follow, is unread", () => {
  const dropped = [
    "color-mix(in oklab, #000, )",
    "color-mix(in oklab, , #000)",
    "color-mix(in oklab, #000 120%, #fff)",
    "color-mix(in oklab, #000 -10%, #fff)",
    "color-mix(in oklab, #000 50.%, #fff)",
    "rgb(1. 2 3)",
    "rgb(1.e2 2 3)",
    "hsl(1.deg 50% 50%)",
    "hsl(210, 50%, 10% / 0.9)",
    "hsl(210, 50, 10)",
    "oklch(0.2, 0.1, 20)",
    "rgb(255, 50%, 0)",
    "rgb(0, 0, none)",
    "rgb(0 0 0 / 0.5 / 0.2)",
    "hsl(10% 50% 50%)",
    "oklch(0.5 0.1 10%)",
    "lab(50, 20, 30)",
    "lch(50, 20, 30)",
    "oklab(0.5, 0.1, 0.1)",
    "rgba(0, 0, 0, none)",
    "color-mix(in oklab, 50% #000 50%, #fff)",
    // One colour, or three: Chrome 159 drops both, though CSS Color 5's draft allows them.
    "color-mix(in oklab, #000)",
    "color-mix(#000, #fff, #f00)",
    "color-mix(in oklab, #000, #fff, #f00)",
  ];
  // Browsers paint these; downwash reads a mix only in OKLab, only so many inside one another, a colour only so long, and an
  // OKLab a, b or chroma only so wide (from about 1e13, Chrome's arithmetic overflows and paints white).
  const unfollowed = [
    "color-mix(in srgb, #000, #fff)",
    nestedMix(65),
    nestedMix(2_000),
    nestedMix(10_000),
    `rgb(0 0 0${" ".repeat(70_000)})`,
    "oklab(0.5 1e200 0)",
    "oklch(0.5 1e400 30)",
    "color-mix(in oklab, lab(50 1e16 0), #fff)",
  ];
  // Nor what browsers drop, however deep: a share no number, before a colour nested two thousand times.
  let escaped = "#f00";
  for (let i = 0; i < 2_000; i++) escaped = `color-mix(\\)% ${escaped}, #00f)`;
  unfollowed.push(escaped);
  for (const text of [...dropped, ...unfollowed]) assert.equal(parseColor(text), null, text);
  const read = (text: string) => {
    const color = parseColor(text);
    assert.ok(color, text);
    return [color.r, color.g, color.b, color.a].map((channel) => channel.toFixed(6));
  };
  const same: [string, string][] = [
    ["hsl(210, 50%, 10%)", "hsl(210 50% 10%)"],
    ["hsla(210, 50%, 10%, 0.5)", "hsl(210 50% 10% / 0.5)"],
    ["hsl(210 50 10)", "hsl(210 50% 10%)"],
    ["rgb(10%, 20%, 30%)", "rgb(10% 20% 30%)"],
    ["rgba(1, 2, 3, 50%)", "rgb(1 2 3 / 0.5)"],
    ["oklch(0.6 -0.1 40)", "oklch(0.6 0 40)"],
    ["lch(50 -10 40)", "lch(50 0 40)"],
    ["oklch(1.4 0.1 40)", "oklch(1 0.1 40)"],
    ["lab(120 10 10)", "lab(100 10 10)"],
    ["hsl(0.5turn 50% 50%)", "hsl(180 50% 50%)"],
    ["hsl(200grad 50% 50%)", "hsl(180deg 50% 50%)"],
    [`hsl(${Math.PI}rad 50% 50%)`, "hsl(180 50% 50%)"],
    ["color-mix(in oklab, 30% #000, #fff)", "color-mix(in oklab, #000 30%, #fff)"],
    ["oklab(1.5 0 0)", "oklab(1 0 0)"],
    ["oklab(-0.5 0.1 0.1)", "oklab(0 0.1 0.1)"],
    ["oklch(-0.2 0.1 30)", "oklch(0 0.1 30)"],
    ["lch(-10 0 0)", "lch(0 0 0)"],
    ["hsl(0 150% 30%)", "hsl(0 100% 30%)"],
    ["rgb(1e400 0 0)", "rgb(255 0 0)"],
    ["rgb(0 0 0 / 1e400)", "rgb(0 0 0)"],
    // A number past a 32-bit float's largest is that largest, and a hue goes round before it's turned into a colour.
    ["hsl(1e400 100% 50%)", "hsl(0 100% 50%)"],
    ["hsl(1e400turn 100% 50%)", "hsl(0 100% 50%)"],
    ["hsl(1e400rad 100% 50%)", "hsl(240 100% 50%)"],
    ["oklch(0.7 0.1 1e400)", "oklch(0.7 0.1 0)"],
    ["hsl(-90 50% 50%)", "hsl(270 50% 50%)"],
    ["color-mix(#000, #fff)", "color-mix(in oklab, #000, #fff)"],
    // A component one colour leaves `none` takes the other's where OKLab has one like it: L, a, b and alpha.
    ["color-mix(in oklab, oklch(none 0 0), oklch(0.5 0 0))", "oklab(0.5 0 0)"],
    ["color-mix(in oklab, lab(none 0 0), oklab(0.6 0 0))", "oklab(0.6 0 0)"],
    ["color-mix(in oklab, hsl(0 0% none), oklab(0.6 0 0))", "oklab(0.6 0 0)"],
    ["color-mix(in oklab, oklab(0.6 none 0), oklab(0.6 0.1 0))", "oklab(0.6 0.1 0)"],
    ["color-mix(in oklab, rgb(255 0 0 / none), rgb(0 0 255 / 0.5))", "color-mix(in oklab, rgb(255 0 0 / 0.5), rgb(0 0 255 / 0.5))"],
    ["color-mix(in oklab, color-mix(in oklab, oklab(none 0 0), oklab(none 0 0)), oklab(0.6 0 0))", "oklab(0.6 0 0)"],
    // And nothing where it has none: rgb()'s channels, and oklch()'s chroma and hue.
    ["color-mix(in oklab, rgb(none 255 255), rgb(255 0 0))", "color-mix(in oklab, rgb(0 255 255), rgb(255 0 0))"],
    ["color-mix(in oklab, oklch(0.5 none 30), oklab(0.5 0.1 0.1))", "oklab(0.5 0.05 0.05)"],
    ["color-mix(in oklab, oklab(none 0 0), oklab(none 0 0))", "oklab(0 0 0)"],
  ];
  for (const [a, b] of same) assert.deepEqual(read(a), read(b), `${a} reads as ${b}`);
  // Shares that come to 0% mix half and half at alpha 0, by CSS Color 5.
  assert.deepEqual(read("color-mix(in oklab, #000 0%, #fff 0%)"), [...read("color-mix(in oklab, #000, #fff)").slice(0, 3), "0.000000"]);
  // What Chrome 159 paints, channel by channel.
  const painted: [string, number[]][] = [
    // Colours mix before they're clipped to sRGB.
    ["color-mix(in oklab, oklch(0.7 0.3 30), white)", [255, 166, 146]],
    // A component both colours leave missing is 0; where both leave alpha missing, nothing is premultiplied.
    ["color-mix(in oklab, lab(none 50 0), lab(none 50 0))", [27, 0, 0]],
    ["color-mix(in oklab, lab(50 none 30), lab(50 none 30))", [135, 117, 67]],
    ["color-mix(in oklab, color-mix(in oklab, rgb(255 0 0 / none), rgb(255 0 0 / none)), rgb(0 0 255))", [140, 83, 162]],
    [nestedMix(64), [0, 0, 255]],
  ];
  for (const [text, rgb] of painted) {
    const color = parseColor(text);
    assert.ok(color, text);
    assert.deepEqual([color.r, color.g, color.b].map((channel) => Math.round(channel * 255)), rgb, text);
  }
});

test("contrast: a var() cycle leaves its own tokens unread, and one outside it takes its fallback", async () => {
  const root = project({
    "t.css": ":root { --bg: #fff; --a: var(--b); --b: var(--a, #000); --self: var(--self, #000); --via: var(--a); --out: var(--a, #000); --far: var(--near, #000); --near: var(--missing); }\n",
  });
  const outcome = await runCheck(contrastCheck, {
    root,
    tokens: ["t.css"],
    pairs: [{ text: ["--a", "--self", "--via", "--out", "--far"], on: ["--bg"], min: 4.5 }],
  });
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), [
    "dark --a on --bg unread",
    "dark --self on --bg unread",
    "dark --via on --bg unread",
    "light --a on --bg unread",
    "light --self on --bg unread",
    "light --via on --bg unread",
  ]);
});

test("contrast: a token whose fallback leads back into a cycle is in it, as CSS Variables words it", async () => {
  // Chrome 159 reads --q and --o through a fallback; by the spec's text both are in a cycle, so they're unread here,
  // never a ratio that a browser following the text wouldn't paint.
  const root = project({
    "t.css": ":root { --bg: #fff; --a: var(--b, var(--q)); --b: var(--a); --q: var(--a, #000); --x: var(--y); --y: var(--x, var(--o)); --o: var(--y, #000); }\n",
  });
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--q", "--o"], on: ["--bg"], min: 4.5 }] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), [
    "dark --o on --bg unread",
    "dark --q on --bg unread",
    "light --o on --bg unread",
    "light --q on --bg unread",
  ]);
});

test("contrast: a token read through many others is read once, and one longer than browsers keep is unread", async () => {
  // Each token mixes the one before it twice, so its text doubles: --c17 is 4,063,205 characters, past the 2,097,152 Chrome
  // keeps. Read again at every mention, --c24 would take 2^24 reads.
  const chain = Array.from({ length: 24 }, (_, i) => `--c${i + 1}: color-mix(in oklab, var(--c${i}) 60%, var(--c${i}));`).join(" ");
  const root = project({ "t.css": `:root { --bg: #fff; --c0: #000; ${chain} }\n` });
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--c3", "--c17", "--c24"], on: ["--bg"], min: 4.5 }] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), [
    "dark --c17 on --bg unread",
    "dark --c24 on --bg unread",
    "light --c17 on --bg unread",
    "light --c24 on --bg unread",
  ]);
});

test("contrast: a cycle below a token doesn't make it read again, and past what browsers keep a fallback is taken", async () => {
  // --c0 is a cycle of one under every token; each takes --c0's fallback, then doubles. --c17 is past 2,097,152 characters,
  // so --c18 takes its fallback and starts small again. Read again at every mention, --c24 would take 2^24 reads.
  const chain = Array.from({ length: 24 }, (_, i) => `--c${i + 1}: color-mix(in oklab, var(--c${i}, #000) 60%, var(--c${i}, #000));`).join(" ");
  const root = project({ "t.css": `:root { --bg: #fff; --c0: var(--c0); ${chain} }\n` });
  const started = performance.now();
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--c1", "--c18", "--c24"], on: ["--bg"], min: 4.5 }] });
  assert.deepEqual(outcome.findings, []);
  assert.ok(performance.now() - started < 10_000, "read in well under the minutes 2^24 reads take");
});

/** A cycle through a whole chain: `--<name>0` names the last, with `extra` after it, and each mixes the one before twice. */
const cycleChain = (name: string, length: number, extra = "") =>
  [`--${name}0: var(--${name}${length}) ${extra};`]
    .concat(Array.from({ length }, (_, i) => `--${name}${i + 1}: color-mix(in oklab, var(--${name}${i}, #000) 60%, var(--${name}${i}, #000));`))
    .join(" ");

test("contrast: a cycle through a whole chain leaves a token past the budget unread, and a short one reads", async () => {
  // Every token is in the cycle, so no reading is kept, and reading --t would take 2^25 reads; Chrome reads #000, the
  // fallback. --u is the same over three tokens, within the budget.
  const root = project({ "t.css": `:root { --bg: #fff; ${cycleChain("c", 24)} --t: var(--c24, #000); ${cycleChain("w", 3)} --u: var(--w3, #000); }\n` });
  const started = performance.now();
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--t", "--u"], on: ["--bg"], min: 4.5 }] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), ["dark --t on --bg unread", "light --t on --bg unread"]);
  assert.ok(performance.now() - started < 10_000, "stopped at the budget, not after 2^25 reads");
});

test("contrast: a cycle member's long or nested fallbacks count toward the budget, so reading it again stops soon", { timeout: 20_000 }, async () => {
  // Read again tens of thousands of times, a fallback of 30,000 characters would take about 20 seconds, and 300 nested ones
  // minutes; the budget stops each in well under a second.
  for (const extra of [`var(--bg, ${"x".repeat(30_000)})`, `${"var(--m, ".repeat(300)}#000${")".repeat(300)}`]) {
    const root = project({ "t.css": `:root { --bg: #fff; ${cycleChain("c", 24, extra)} --t: var(--c24, #000); }\n` });
    const started = performance.now();
    const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--t"], on: ["--bg"], min: 4.5 }] });
    assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), ["dark --t on --bg unread", "light --t on --bg unread"]);
    assert.ok(performance.now() - started < 10_000, "stopped at the budget");
  }
});

test("contrast: references inside nested fallbacks count toward DEEPEST, so the token is unread whatever the stack holds", async () => {
  // 500 references, each inside 24 fallbacks naming nothing: 26 toward DEEPEST at each, so --r500 is past it. So is --r40,
  // whose --r1 is 40 x 26 = 1,040 deep; --r39 reaches --r0 at 39 x 26 + 1 = 1,015, within it.
  const wrapped = (inner: string) => `${"var(--x, ".repeat(24)}${inner}${")".repeat(24)}`;
  const run = Array.from({ length: 500 }, (_, i) => `--r${i + 1}: ${wrapped(`var(--r${i})`)};`).join(" ");
  const root = project({ "t.css": `:root { --bg: #fff; --ink: #000; --r0: #000; ${run} }\n` });
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--r500", "--r40", "--r39", "--r2", "--ink"], on: ["--bg"], min: 4.5 }] });
  assert.deepEqual(outcome.blind, []);
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), [
    "dark --r40 on --bg unread",
    "dark --r500 on --bg unread",
    "light --r40 on --bg unread",
    "light --r500 on --bg unread",
  ]);
});

test("contrast: a var() naming a property longer than 1,024 characters leaves the token unread, at once", async () => {
  // Names past 16,383 characters hash alike in V8, so each lookup of one is slow: such a name is never looked up.
  const long = `--${"a".repeat(20_000)}`;
  const root = project({ "t.css": `:root { --bg: #fff; ${long}: #000; --ink: var(${long}); --kept: var(${long}, #000); --short: #000; }\n` });
  const started = performance.now();
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--ink", "--kept", "--short"], on: ["--bg"], min: 4.5 }] });
  assert.ok(performance.now() - started < 1_000, "unread without a lookup of the name");
  assert.deepEqual(outcome.blind, []);
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), [
    "dark --ink on --bg unread",
    "dark --kept on --bg unread",
    "light --ink on --bg unread",
    "light --kept on --bg unread",
  ]);
});

test("contrast: a value is unread once it's past what browsers keep, however many references would make it", async () => {
  // Built whole, --wide would be 300 copies of a value just under 2,097,152 characters: more than a string holds.
  const big = `rgb(0 0 0.${"0".repeat(2 ** 21 - 20)})`;
  const wide = Array.from({ length: 300 }, () => "var(--big)").join(" ");
  const root = project({ "t.css": `:root { --bg: #fff; --ink: #000; --big: ${big}; --wide: ${wide}; }\n` });
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--wide", "--ink"], on: ["--bg"], min: 4.5 }] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), ["dark --wide on --bg unread", "light --wide on --bg unread"]);
});

test("contrast: a run of references deeper than DEEPEST leaves its end unread", async () => {
  // Chrome reads --t3000 as #000; each reference counts 2 toward DEEPEST, so the run stops at 512.
  const run = Array.from({ length: 3_000 }, (_, i) => `--t${i + 1}: var(--t${i});`).join(" ");
  const root = project({ "t.css": `:root { --bg: #fff; --t0: #000; ${run} }\n` });
  const outcome = await runCheck(contrastCheck, { root, tokens: ["t.css"], pairs: [{ text: ["--t5", "--t3000"], on: ["--bg"], min: 4.5 }] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key).sort(), ["dark --t3000 on --bg unread", "light --t3000 on --bg unread"]);
});

test("a check that throws fails as blind, says why, and leaves the next check to run", async () => {
  const throws: Check<undefined> = {
    name: "throws",
    promise: "nothing",
    run() {
      throw new RangeError("Maximum call stack size exceeded");
    },
    probes: () => [],
  };
  const outcome = await runCheck(throws, undefined);
  assert.equal(outcome.ok, false);
  assert.deepEqual(outcome.blind, ["it stopped: RangeError: Maximum call stack size exceeded"]);
  assert.match(formatOutcome(outcome), /\n {5}blind: it stopped: RangeError: Maximum call stack size exceeded$/);
});

test("a failure prints the key that exempts it, on one line", async () => {
  const root = project({ "a.module.css": ".a,\n  .b {\n    padding: 1rem;\n  }\n" });
  const outcome = await runCheck(tokensCheck, { root, directories: ["."] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key), ["a.module.css .a, .b padding"]);
  assert.match(formatOutcome(outcome), /\n {7}exemption key: a\.module\.css \.a, \.b padding(\n|$)/);
});

test("tokens: a key collapses CSS whitespace only, so a non-breaking space in a name stays", async () => {
  const root = project({ "a.module.css": ".a\u00a0b,\f.c {\n  padding: 1rem;\n}\n" });
  const outcome = await runCheck(tokensCheck, { root, directories: ["."] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key), ["a.module.css .a\u00a0b, .c padding"]);
});

test("tokens: a number that ends in a dot is no length", async () => {
  const root = project({
    "a.module.css": ".a { padding: 5.%; }\n.b { padding: var(--pad-2, 1.rem); }\n.c { padding: calc(1.rem * var(--pad-scale)); }\n.d { padding: 5% var(--pad-2, 0.5rem); }\n",
  });
  const outcome = await runCheck(tokensCheck, { root, directories: ["."] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key), ["a.module.css .a padding", "a.module.css .b padding", "a.module.css .c padding"]);
  // Nor where the migration reads and compares values.
  assert.equal(reduceCalc("calc(1. * 2px)"), "calc(1. * 2px)");
  assert.equal(lengthInRem("1.rem"), null);
  assert.deepEqual(lengthInRem("1.5rem"), { rem: 1.5, unit: "rem" });
  assert.notEqual(comparable("1.rem"), comparable("16px"));
});

test("a number that ends in a dot is no number in a breakpoint, a media condition or a border's width", () => {
  // In Chrome 159, `(width >= 40.rem)` never matches, and `border-top: 1.px solid red` is dropped.
  assert.deepEqual(problemsIn("(width >= 40.rem)", [40], []), ["(width >= 40.rem)"]);
  assert.deepEqual(problemsIn("(width >= 40rem) and (width < .5rem)", [40, 0.5], []), []);
  assert.equal(implied("@media (width >= 40.rem)", "@media (width >= 50rem)"), false);
  assert.equal(implied("@media (width >= .5rem)", "@media (width >= 50rem)"), true);
  assert.equal(exclusive("@media (width >= 50rem)", "@media (width < 40.rem)"), false);
  assert.equal(exclusive("@media (width >= 50rem)", "@media (width < 40rem)"), true);
  assert.deepEqual(expand("border-top", "1.px solid red"), [["border-top", "1.px solid red"]]);
  // Nor a transition's time: Chrome drops `transition: opacity 1.s ease` whole, and downwash reads no duration in it.
  assert.equal(new Map(expandTransition("opacity 1.s ease")).get("transition-duration"), "0s");
  assert.equal(new Map(expandTransition("opacity .5s ease")).get("transition-duration"), ".5s");
  assert.deepEqual(expand("border-top", ".5px solid red"), [
    ["border-top-width", ".5px"],
    ["border-top-style", "solid"],
    ["border-top-color", "red"],
  ]);
});

test("tokens: a declaration in an @media nested in a rule is keyed by that rule's selector", async () => {
  const root = project({ "a.module.css": ".a {\n  @media (min-width: 40rem) {\n    padding: 1rem;\n  }\n}\n" });
  const outcome = await runCheck(tokensCheck, { root, directories: ["."] });
  assert.deepEqual(outcome.findings.map((finding) => finding.key), ["a.module.css .a padding"]);
});
