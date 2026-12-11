// The property model: a shorthand sets every longhand it names, an alias is the property it names, and a
// class composed from the same sheet keeps its place in it. Each test is a conversion a browser renders
// differently, which must be caught or written in the order that keeps it, beside a control that proves.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { cascade, cascadeLonghands, type Entry } from "../src/css/cascade.ts";
import { canonical, compress, longhandChanges, longhandsOf } from "../src/css/longhands.ts";
import { PROPERTIES_FROM, SHORTHANDS } from "../src/css/properties.ts";
import { emptyTables, readTokens } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { replay } from "../src/migrate/replay.ts";
import { translate } from "../src/migrate/translate.ts";
import { verify, type VerifyReport } from "../src/migrate/verify.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-properties-"));
// Its own name: the other test files run at the same time and write theirs.
const themeFile = join(root, "test", ".properties.tmp.css");

const THEME = `
@layer theme, base, components, utilities;
@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
@theme inline {
  --color-primary: var(--primary);
}
@layer base {
  :root { --primary: hsl(200 80% 40%); }
  .dark { --primary: hsl(200 80% 60%); }
}
.hero { background: red; }
.reset { all: unset; }
.placed { place-items: end; }
.picky { -webkit-user-select: text; }
.twins { -webkit-background-clip: text; background-clip: text; }
`;

const NEW_TOKENS = `
:root { --primary: hsl(200 80% 40%); }
.dark { --primary: hsl(200 80% 60%); }
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0] & Parameters<typeof replay>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  writeFileSync(join(scratch, "tokens.css"), NEW_TOKENS);
  const config: MigrateConfig = {
    root: scratch,
    stylesheet: themeFile,
    tokens: [join(root, "css/tokens.css"), join(scratch, "tokens.css")],
    scales: false,
    iconModules: [],
    ledger: [],
    mergeFunctions: ["cn"],
    joinFunctions: ["clsx"],
  };
  context = {
    config,
    oracle: await loadOracle({ root, stylesheet: themeFile }),
    typescript: ts,
    tables: readTokens(config.tokens, root),
    oldTables: readTokens([config.stylesheet], root, emptyTables()),
  };
});

after(() => {
  rmSync(themeFile, { force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const file = (name: string) => join(scratch, name);

function convert(source: string, name: string, options: { oneClass?: boolean } = {}) {
  const draft = translate(context, file(name), source, options);
  return {
    draft,
    check: (moduleCss = draft.moduleCss, newSource = draft.output) =>
      verify(context, { file: file(name), oldSource: source, newSource, moduleCss: [moduleCss], oldModuleCss: draft.moduleBefore }),
  };
}

function provedClean(report: VerifyReport) {
  assert.deepEqual(report.structure, [], JSON.stringify(report.structure));
  assert.deepEqual(report.differences, [], JSON.stringify(report.differences));
  assert.deepEqual(report.unproved, [], JSON.stringify(report.unproved));
  assert.ok(report.proved > 0, "nothing proved");
}

function differs(report: VerifyReport, prop: string) {
  assert.ok(report.differences.some((row) => row.prop === prop), JSON.stringify(report.differences));
}

const when = { at: [], states: [] };
const rule = (order: number, prop: string, value: string): Entry => ({ at: [], states: [], subject: "", order, decls: [{ prop, value }] });

// The table, and the cascade per longhand.

test("which longhands a property sets comes from a browser's own table, aliases and `all` included", () => {
  assert.match(PROPERTIES_FROM, /Chrome\/\d+/);
  assert.ok(Object.keys(SHORTHANDS).length > 100);
  assert.deepEqual(longhandsOf("flex"), ["flex-grow", "flex-shrink", "flex-basis"]);
  assert.deepEqual(longhandsOf("grid-column"), ["grid-column-start", "grid-column-end"]);
  assert.deepEqual(longhandsOf("place-items"), ["align-items", "justify-items"]);
  assert.ok(longhandsOf("background").includes("background-color"));
  assert.ok(longhandsOf("font").includes("line-height"));
  assert.deepEqual(longhandsOf("white-space"), ["white-space-collapse", "text-wrap-mode"]);
  // Logical members are the physical longhands they are on a left-to-right page.
  assert.deepEqual(longhandsOf("border-inline-start"), ["border-left-width", "border-left-style", "border-left-color"]);
  // An alias the browser's table lists is the property it names; a prefix it doesn't list is a name of its own.
  assert.equal(canonical("word-wrap"), "overflow-wrap");
  assert.equal(canonical("-webkit-user-select"), "user-select");
  assert.equal(canonical("-webkit-backdrop-filter"), "-webkit-backdrop-filter");
  // `all` resets every longhand but direction and unicode-bidi, and no custom property.
  const all = longhandsOf("all");
  assert.ok(all.includes("padding-top") && all.includes("color"));
  assert.ok(!all.includes("direction") && !all.includes("unicode-bidi") && !all.includes("all"));
  assert.deepEqual(longhandsOf("--tw-ring-color"), ["--tw-ring-color"]);
});

test("a shorthand takes the longhands before it; a longhand after its shorthand keeps its own", () => {
  // Applied in the cascade's order, each declaration stays while it still sets something.
  assert.deepEqual([...cascade([rule(0, "flex-shrink", "0"), rule(1, "flex", "1")], when)], [["flex", "1"]]);
  assert.deepEqual([...cascade([rule(0, "flex", "1"), rule(1, "flex-shrink", "0")], when)], [["flex", "1"], ["flex-shrink", "0"]]);
  // Compared per longhand, the two orders differ where they should.
  const shrinkLast = cascadeLonghands([rule(0, "flex", "1"), rule(1, "flex-shrink", "0")], when);
  const flexLast = cascadeLonghands([rule(0, "flex-shrink", "0"), rule(1, "flex", "1")], when);
  assert.equal(shrinkLast.get("flex-shrink"), "0");
  assert.equal(flexLast.get("flex-shrink"), "flex: 1");
  assert.equal(shrinkLast.get("flex-grow"), flexLast.get("flex-grow"));
  // `all` takes padding from a rule before it.
  assert.equal(cascadeLonghands([rule(0, "padding", "1rem"), rule(1, "all", "unset")], when).get("padding-top"), "all: unset");
  // An alias and its property are one property: the later wins.
  assert.deepEqual([...cascade([rule(0, "user-select", "none"), rule(1, "-webkit-user-select", "text")], when)], [["user-select", "text"]]);
  // Overlapping shorthands: which wins the shared longhand depends on their order, not on the set.
  const swapped = longhandChanges([["border-color", "red"], ["border-top", "1px solid blue"]], [["border-top", "1px solid blue"], ["border-color", "red"]]);
  assert.ok(swapped.length > 0, "the order of two overlapping shorthands went unseen");
});

test("a longhand isn't moved ahead of a shorthand that sets it when a rule is printed", () => {
  assert.deepEqual(
    compress(new Map([["border-top-color", "red"], ["border-left", "1px solid blue"], ["border-left-color", "green"]])),
    [["border-block-start-color", "red"], ["border-left", "1px solid blue"], ["border-inline-start-color", "green"]],
  );
  // Nothing between: the family still prints as one.
  assert.deepEqual(compress(new Map([["padding-top", "1px"], ["padding-bottom", "1px"]])), [["padding-block", "1px"]]);
});

// Rule order, the proof, factoring and the replay.

test("a shorthand and its longhand from two pieces of one element are printed in the order that keeps the element", () => {
  for (const [shorthand, longhand, wide, part] of [
    ["flex-1", "shrink-0", "flex: 1", "flex-shrink: 0"],
    ["col-span-2", "col-start-2", "grid-column: span 2 / span 2", "grid-column-start: 2"],
  ] as const) {
    const source = `import clsx from "clsx";
export const Plain = () => <div className="${longhand}" />;
export const Row = ({ on }: { on: boolean }) => <div className={clsx("${shorthand}", on && "${longhand}")} />;
`;
    const { draft, check } = convert(source, `Order-${longhand}.tsx`);
    const at = draft.moduleCss.indexOf(wide);
    assert.ok(at >= 0 && draft.moduleCss.indexOf(part) > at, draft.moduleCss);
    provedClean(check());
    // The other order is caught: the shorthand, later, would take the longhand back.
    const swapped = draft.moduleCss.trim().split(/\n\n/).reverse().join("\n\n") + "\n";
    const report = check(swapped);
    assert.ok(report.differences.length > 0, swapped);
  }
});

test("a kept class's shorthand against a converted longhand of it is compared", () => {
  differs(convert(`export const a = <div className="hero bg-primary" />;\n`, "Hero.tsx").check(), "background");
  differs(convert(`export const a = <div className="reset p-4" />;\n`, "Reset.tsx").check(), "all");
  differs(convert(`export const a = <div className="placed items-center" />;\n`, "Placed.tsx").check(), "place-items");
  // The file's own Module, plain and joined into the class.
  writeFileSync(file("Card.module.css"), ".box {\n  background: red;\n}\n");
  const card = `import { cn } from "./cn";\nimport styles from "./Card.module.css";\nexport const a = <div className={cn(styles.box, "bg-primary")} />;\n`;
  differs(convert(card, "Card.tsx").check(), "background");
  differs(convert(card, "Card.tsx", { oneClass: true }).check(), "background");
  // Control: a kept shorthand beside a property it doesn't set.
  provedClean(convert(`export const a = <div className="hero p-4" />;\n`, "HeroPad.tsx").check());
});

test("factoring doesn't carry a longhand ahead of a shorthand on the same element", () => {
  const source = `import clsx from "clsx";
export const A = () => <div className="shrink-0 p-4 m-2 text-sm font-bold rounded" />;
export const E = ({ on }: { on: boolean }) => <div className={clsx("flex-1", on && "shrink-0 p-4 m-2 text-sm font-bold rounded underline")} />;
`;
  const { draft, check } = convert(source, "Factor.tsx");
  assert.equal(draft.unfactored.length, 1, JSON.stringify(draft.unfactored));
  provedClean(check());
});

test("the replay sees a caller's longhand against a component's shorthand", () => {
  const dir = join(scratch, "replay-shorthand");
  const files = {
    "ui/item.tsx": `import { cn } from "../lib";\nexport function Item({ className }: { className?: string }) {\n  return <div className={cn("flex-1", className)} />;\n}\n`,
    "app/Page.tsx": `import { Item } from "../ui/item";\nexport function Page() {\n  return <Item className="shrink-0" />;\n}\n`,
  };
  const paths = Object.entries(files).map(([path, source]) => {
    const at = join(dir, path);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, source);
    return at;
  });
  const report = replay(context, { files: paths });
  const changes = report.findings.flatMap((finding) => finding.changes);
  assert.ok(changes.some((change) => change.prop === "flex-shrink"), JSON.stringify(report.findings));
});

// Prefixes the build adds.

test("a prefixed alias is compared as the property it names: beside it with a value of its own, alone, or in a kept class", () => {
  // A value of its own, beside the twin.
  const select = convert(`export const a = <div className="select-none" />;\n`, "Select.tsx");
  assert.doesNotMatch(select.draft.moduleCss, /-webkit-/);
  provedClean(select.check());
  differs(select.check(".c0 {\n  user-select: none;\n  -webkit-user-select: text;\n}\n"), "user-select");
  // Alone, added to a rule.
  const pad = convert(`export const a = <div className="p-4" />;\n`, "Pad.tsx");
  differs(pad.check(".c0 {\n  padding: 1rem;\n  -webkit-mask-image: linear-gradient(black, transparent);\n}\n"), "mask-image");
  // Alone, in a kept unlayered class: it beat the utility, and the new unlayered rule beats it.
  differs(convert(`export const a = <div className="picky select-none" />;\n`, "Picky.tsx").check(), "user-select");
  // Control: a kept class saying both twins alike, unchanged on both sides.
  provedClean(convert(`export const a = <div className="twins p-4" />;\n`, "Twins.tsx").check());
});

test("a prefix the build adds is dropped only beside its twin with the same value; alone or apart it's compared and written as it is", () => {
  const blur = convert(`export const a = <div className="backdrop-blur-sm" />;\n`, "Blur.tsx");
  assert.doesNotMatch(blur.draft.moduleCss, /-webkit-/);
  provedClean(blur.check());
  // Alone: a browser whose table has no such alias applies no backdrop filter.
  const alone = blur.draft.moduleCss.replace(/(\n\s*)backdrop-filter:/, "$1-webkit-backdrop-filter:");
  assert.notEqual(alone, blur.draft.moduleCss);
  differs(blur.check(alone), "-webkit-backdrop-filter");
  // Beside its twin with a value of its own: compared as written.
  const apart = blur.draft.moduleCss.replace(/(\n\s*)(backdrop-filter:[^;]+;)/, "$1-webkit-backdrop-filter: blur(1px);$1$2");
  assert.notEqual(apart, blur.draft.moduleCss);
  differs(blur.check(apart), "-webkit-backdrop-filter");
  // Said alone in the source, it's written alone, as itself, and proves.
  const raw = convert(`export const a = <div className="[-webkit-backdrop-filter:blur(2px)]" />;\n`, "Raw.tsx");
  assert.match(raw.draft.moduleCss, /-webkit-backdrop-filter: blur\(2px\)/);
  assert.doesNotMatch(raw.draft.moduleCss, /[^-]backdrop-filter/);
  provedClean(raw.check());
});

// Importance, CSS-wide keywords, revert-layer and the ledger's names.

test("!important on one longhand holds it against a later shorthand, and is compared on that longhand alone", () => {
  const strong = (order: number, prop: string, value: string): Entry => ({ at: [], states: [], subject: "", order, decls: [{ prop, value, important: true }] });
  const held = cascadeLonghands([strong(0, "flex-shrink", "0"), rule(1, "flex", "1")], when);
  assert.equal(held.get("flex-shrink"), "0");
  assert.equal(held.get("flex-grow"), "flex: 1");
  const { check } = convert(`export const a = <div className="p-4" />;\n`, "Strong.tsx");
  const report = check(".c0 {\n  padding: 1rem;\n  padding-top: 1rem !important;\n}\n");
  assert.deepEqual([...new Set(report.differences.map((row) => `${row.prop} ${row.after}`))], ["padding-top 16px !important"], JSON.stringify(report.differences));
});

test("a CSS-wide keyword on a shorthand sets each longhand it names, by value where the family reads so", () => {
  const shorthand = cascadeLonghands([rule(0, "padding", "inherit")], when);
  const written = cascadeLonghands([rule(0, "padding-top", "inherit"), rule(1, "padding-right", "inherit"), rule(2, "padding-bottom", "inherit"), rule(3, "padding-left", "inherit")], when);
  assert.deepEqual([...shorthand].sort(), [...written].sort());
  const reset = cascadeLonghands([rule(0, "flex-shrink", "0"), rule(1, "flex", "initial")], when);
  assert.equal(reset.get("flex-shrink"), "flex: initial");
  assert.equal(reset.get("flex-basis"), "flex: initial");
  // `all` takes every longhand but direction and unicode-bidi, whatever keyword it says.
  assert.equal(cascadeLonghands([rule(0, "color", "red"), rule(1, "all", "revert")], when).get("color"), "all: revert");
});

test("a border shorthand is read by value, each part it leaves out at its initial value, so it matches its longhands written out", () => {
  const shorthand = cascadeLonghands([rule(0, "border", "0 solid")], when);
  assert.equal(shorthand.get("border-left-style"), "solid");
  assert.equal(shorthand.get("border-top-width"), "0");
  assert.equal(shorthand.get("border-right-color"), "currentcolor");
  const written = cascadeLonghands([rule(0, "border-width", "0"), rule(1, "border-style", "solid"), rule(2, "border-color", "currentcolor"), rule(3, "border-image", "none")], when);
  assert.deepEqual([...shorthand].sort(), [...written].sort());
  // One side's, logical or not, and a var() as the one part the others don't say.
  const side = cascadeLonghands([rule(0, "border-inline-start", "1px solid var(--line)")], when);
  assert.deepEqual([side.get("border-left-width"), side.get("border-left-style"), side.get("border-left-color")], ["1px", "solid", "var(--line)"]);
  assert.equal(side.get("border-right-style"), undefined);
  // Where its parts can't be told apart, it's the declaration it is.
  assert.equal(cascadeLonghands([rule(0, "border", "var(--edge)")], when).get("border-top-style"), "border: var(--edge)");
});

test("revert-layer is said, never compared as text", () => {
  const { check } = convert(`export const a = <div className="p-4" />;\n`, "Revert.tsx");
  const report = check(".c0 {\n  padding: revert-layer;\n}\n");
  assert.ok(report.unproved.some((row) => /^padding-top: revert-layer on the element rolls back to what the layers below give/.test(row.reason)), JSON.stringify(report.unproved));
});

test("a ledger row that names an alias matches the property it names", () => {
  const ledger = [{ id: "wrap", note: "Long words break anywhere", prop: "word-wrap", from: ["break-word"], to: "anywhere" }];
  const using = { ...context, config: { ...context.config, ledger } };
  const source = `export const a = <p className="wrap-break-word" />;\n`;
  const draft = translate(using, file("Wrap.tsx"), source);
  assert.match(draft.moduleCss, /overflow-wrap: anywhere/, draft.moduleCss);
  const report = verify(using, { file: file("Wrap.tsx"), oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss], oldModuleCss: draft.moduleBefore });
  assert.deepEqual(report.differences, [], JSON.stringify(report.differences));
  assert.ok((report.ledger.get("wrap") ?? 0) > 0, JSON.stringify([...report.ledger]));
});

// Composes.

test("a class composed from the same sheet keeps its place there", () => {
  const { check } = convert(`export const a = <div className="p-4" />;\n`, "Composed.tsx");
  // .later comes after .c0, so its padding wins on the element that has both names.
  differs(check(".c0 {\n  composes: later;\n  padding: 1rem;\n}\n\n.later {\n  padding: 9rem;\n}\n"), "padding-top");
  // Control: .later first, so .c0's own padding wins.
  provedClean(check(".later {\n  padding: 9rem;\n}\n\n.c0 {\n  composes: later;\n  padding: 1rem;\n}\n"));
});
