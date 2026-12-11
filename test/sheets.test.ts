// What the proof reads in a sheet, and what it says it can't: a rule nested in another that names another
// element, an at-rule the reader doesn't read, `@starting-style`, an `@apply` in the project's stylesheet,
// the names a sheet already uses, a kept class no sheet defines, an attribute the conversion adds. Each is
// caught, or read as a browser reads it, beside a control that proves.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { globalsUnwrapped, localClasses, readModule, readTokens, emptyTables } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate } from "../src/migrate/translate.ts";
import { verify, type VerifyReport } from "../src/migrate/verify.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-sheets-"));
// Its own name: the other test files run at the same time and write theirs.
const themeFile = join(root, "test", ".sheets.tmp.css");

const THEME = `
@layer theme, base, components, utilities;
@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
.copy :where(p):not(:where([class~="not-copy"] *)) { margin: 0; }
.ringed { @apply ring-2; }
.prose :global .lead { color: red; }
@layer base {
  :root { --foreground: hsl(0 0% 10%); }
}
.tag { color: red; }
[data-dense] { padding: 9rem; }
@layer components {
  .shell { @apply px-6 sm:px-8; }
}
.loud { @apply p-8!; }
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  writeFileSync(join(scratch, "tokens.css"), ":root { --foreground: hsl(0 0% 10%); }\n");
  const config: MigrateConfig = {
    root,
    stylesheet: "test/.sheets.tmp.css",
    tokens: ["css/tokens.css", join(scratch, "tokens.css")],
    scales: false,
    iconModules: [],
    ledger: [],
  };
  context = {
    config,
    oracle: await loadOracle({ root, stylesheet: config.stylesheet }),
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

function layered(match: RegExp, layer: string) {
  return { ...context, config: { ...context.config, layers: [{ match, layer }] } };
}

/** translate, then verify the draft as migrate does: against the file's own Module as it was. */
function convert(source: string, name: string, using = context) {
  const draft = translate(using, file(name), source);
  return {
    draft,
    check: (moduleCss = draft.moduleCss, newSource = draft.output) =>
      verify(using, { file: file(name), oldSource: source, newSource, moduleCss: [moduleCss], oldModuleCss: draft.moduleBefore }),
  };
}

function provedClean(report: VerifyReport) {
  assert.deepEqual(report.structure, [], JSON.stringify(report.structure));
  assert.deepEqual(report.differences, [], JSON.stringify(report.differences));
  assert.deepEqual(report.unproved, [], JSON.stringify(report.unproved));
  assert.ok(report.proved > 0, "nothing proved");
}

const unprovedBy = (report: VerifyReport, pattern: RegExp) => report.unproved.some((row) => pattern.test(row.reason));

// Nested rules, `@scope`, `@starting-style` and other at-rules.

test("readModule reads a nested rule that names another box as that selector, keeps one on the element its own, and keeps an at-rule it doesn't read", () => {
  const rules = readModule(`.list {
  color: red;
  & .item { padding: 2rem; }
  .other & { margin: 0; }
  &:hover { color: blue; }
}
@scope (.card) { .title { color: red; } }
@starting-style { .pop { opacity: 0; } }
.box { @apply p-4; }
.wrap :is(.inner) { margin: 0; }
@keyframes spin { to { rotate: 1turn; } }
`);
  assert.deepEqual(
    rules.otherRules.map((rule) => [rule.selector, rule.classes, rule.subjectClasses, rule.unread ?? null]),
    [
      [".list .item", ["list", "item"], ["item"], null],
      ["@scope (.card)", ["card", "title"], ["card", "title"], "@scope (.card)"],
      [".box { @apply p-4 }", ["box"], ["box"], "@apply p-4"],
      [".wrap :is(.inner)", ["wrap", "inner"], ["inner"], null],
    ],
  );
  // What styles the element itself stays its own: under an ancestor (`.other &`) too, which the proof reads as
  // a state of the element. `@starting-style` is a condition, as `@media` is.
  assert.deepEqual(rules.byClass.get("list")!.map((entry) => [entry.states, entry.subject]), [[[], ""], [[], ".other &"], [[":hover"], ""]]);
  assert.deepEqual(rules.byClass.get("pop")!.map((entry) => entry.at), [["@starting-style "]]);
  for (const name of ["list", "item", "other", "card", "title", "pop", "box", "wrap", "inner"]) assert.ok(rules.mentioned!.has(name), name);
});

test("a nested rule that styles a compared class is unproved, as its top-level form is", () => {
  const source = `import { cn } from "./cn";
import styles from "./Layered.module.css";
export const a = (
  <ul className={styles.list}>
    <li className={cn(styles.item, "p-4")}>x</li>
  </ul>
);
`;
  const run = (css: string) => {
    writeFileSync(file("Layered.module.css"), css);
    return convert(source, "Layered.tsx", layered(/Layered\.tsx$/, "components")).check();
  };
  // Before, the utility beat the components layer (16px); after, the new rule shares the layer and loses (32px).
  const nested = run("@layer components {\n  .item {\n    color: blue;\n  }\n  .list {\n    & .item {\n      padding: 2rem;\n    }\n  }\n}\n");
  assert.ok(unprovedBy(nested, /^\.list \.item styles the element with \.item/), JSON.stringify(nested));
  const implicit = run("@layer components {\n  .item {\n    color: blue;\n  }\n  .list {\n    .item {\n      padding: 2rem;\n    }\n  }\n}\n");
  assert.ok(unprovedBy(implicit, /^\.list \.item styles the element with \.item/), JSON.stringify(implicit));
  const top = run("@layer components {\n  .item {\n    color: blue;\n  }\n  .list .item {\n    padding: 2rem;\n  }\n}\n");
  assert.ok(unprovedBy(top, /^\.list \.item styles the element with \.item/), JSON.stringify(top));
  // Control: a nested rule on the element itself is compared, and proves.
  provedClean(run("@layer components {\n  .item {\n    color: blue;\n    &:hover {\n      color: red;\n    }\n  }\n}\n"));
});

test("@scope, and an at-rule the reader doesn't know, are unproved; @starting-style is compared", () => {
  const { draft, check } = convert(`export const a = <div className="p-4" />;\n`, "Other.tsx");
  const scoped = check(`${draft.moduleCss}\n@scope (:root) {\n  .c0 {\n    padding: 9rem;\n  }\n}\n`);
  assert.ok(unprovedBy(scoped, /^@scope \(:root\): @scope isn't read here, so what it gives \.c0 can't be compared/), JSON.stringify(scoped));
  const applied = check(`${draft.moduleCss}\n.c0 {\n  @apply p-8;\n}\n`);
  assert.ok(unprovedBy(applied, /^\.c0 \{ @apply p-8 \}: @apply isn't read here/), JSON.stringify(applied));
  const nested = check(`${draft.moduleCss}\n.wrap {\n  & .c0 {\n    padding: 9rem;\n  }\n}\n`);
  assert.ok(unprovedBy(nested, /^\.wrap \.c0 styles the element with \.c0/), JSON.stringify(nested));
  // A starting style the element didn't have before is a difference under that condition.
  const starting = check(`${draft.moduleCss}\n@starting-style {\n  .c0 {\n    opacity: 0;\n  }\n}\n`);
  assert.ok(starting.differences.some((row) => row.prop === "opacity" && row.condition === "@starting-style " && row.after === "0"), JSON.stringify(starting));
  provedClean(check());
});

test("Tailwind's starting: variant converts, and its nested @starting-style is read back", () => {
  const { draft, check } = convert(`export const a = <div className="opacity-100 starting:opacity-0" />;\n`, "Start.tsx");
  assert.match(draft.moduleCss, /@starting-style/);
  provedClean(check());
});

test("a class named only inside a nested or @scope rule isn't taken as a new rule's name", () => {
  const source = (sheet: string) => `import styles from "./${sheet}.module.css";
export const a = (
  <ul className={styles.list}>
    <li className="p-4">x</li>
  </ul>
);
`;
  writeFileSync(file("Coll.module.css"), ".list {\n  & .c0 {\n    color: red;\n    padding: 9rem;\n  }\n}\n");
  const nested = convert(source("Coll"), "Coll.tsx");
  assert.deepEqual(nested.draft.rules.map((rule) => rule.id), ["c1"]);
  provedClean(nested.check());
  writeFileSync(file("Coll2.module.css"), "@scope (.list) {\n  .c0 {\n    padding: 9rem;\n  }\n}\n\n.list {\n  margin: 0;\n}\n");
  const scoped = convert(source("Coll2"), "Coll2.tsx");
  assert.deepEqual(scoped.draft.rules.map((rule) => rule.id), ["c1"]);
  provedClean(scoped.check());
});

// A class no sheet the proof reads defines.

test("a kept class neither the stylesheet nor Tailwind defines is unproved, by name", () => {
  const report = convert(`export const a = <button className="vendor-day p-4" />;\n`, "Day.tsx").check();
  assert.ok(unprovedBy(report, /^\.vendor-day is kept, and neither the stylesheet nor Tailwind defines it/), JSON.stringify(report));
  assert.equal(report.proved, 0);
  // Controls: one the stylesheet defines is compared; Tailwind's own markers style nothing on their element.
  provedClean(convert(`export const a = <button className="tag p-4" />;\n`, "Tag.tsx").check());
  provedClean(convert(`export const a = <button className="group p-4" />;\n`, "Group.tsx").check());
  // A site the conversion didn't touch has nothing to prove.
  provedClean(convert(`export const a = <><b className="vendor-day" /><i className="p-4" /></>;\n`, "Untouched.tsx").check());
});

test("a marker the stylesheet names in a variant or as [class~=…], or the config lists, is no class nothing defines", () => {
  provedClean(convert(`export const a = <div className="dark p-4" />;\n`, "Dark.tsx").check());
  provedClean(convert(`export const a = <div className="not-copy p-4" />;\n`, "NotCopy.tsx").check());
  const marked = `export const a = <div className="fancy-marker p-4" />;\n`;
  assert.ok(unprovedBy(convert(marked, "Marker.tsx").check(), /^\.fancy-marker is kept, and neither/));
  provedClean(convert(marked, "Marker.tsx", { ...context, config: { ...context.config, markers: ["fancy-marker"] } }).check());
});

test("a stray local class isn't let off by a global one of its name in the Module as it was", () => {
  const oldSource = `import styles from "./Stray.module.css";\nexport const a = <div className={styles.box} />;\nexport const b = <p className="p-4" />;\n`;
  const newSource = `import styles from "./Stray.module.css";\nexport const a = <div className={styles.box} />;\nexport const b = <p className={styles.c0} />;\n`;
  const oldModuleCss = ".box {\n  color: red;\n}\n\n:global(.prose) {\n  margin: 0;\n}\n";
  const moduleCss = ".box {\n  color: red;\n}\n\n.c0 {\n  padding: 1rem;\n  & .prose {\n    margin: 0;\n  }\n}\n";
  const report = verify(context, { file: file("Stray.tsx"), oldSource, newSource, moduleCss: [moduleCss], oldModuleCss });
  assert.ok(report.structure.some((row) => /\.prose is local and the Module defines no \.prose/.test(row)), JSON.stringify(report.structure));
  // Control: a local .prose the Module named before is the project's.
  const local = verify(context, { file: file("Stray.tsx"), oldSource, newSource, moduleCss: [moduleCss], oldModuleCss: `${oldModuleCss}\n.box .prose {\n  margin: 0;\n}\n` });
  assert.deepEqual(local.structure, [], JSON.stringify(local.structure));
});

test("a selector's :global(…) with parentheses inside, and a bare :global, are read as global", () => {
  assert.deepEqual(localClasses(":global(.chart:not(.on)) .c0"), ["c0"]);
  assert.deepEqual(localClasses(".c0 :global .prose .lead"), ["c0"]);
  assert.deepEqual(localClasses(".c0 :global .prose :local .item"), ["c0", "item"]);
});

test("in the project's stylesheet, a class after a bare :global, or inside :global(…), is still a class it names", () => {
  assert.equal(globalsUnwrapped(".prose :global .lead"), ".prose .lead");
  assert.equal(globalsUnwrapped(":global(.chart:not(.on)) .note"), ".chart:not(.on) .note");
  // So a converted site with .lead hears of the rule it can't be pinned to.
  const report = convert(`export const a = <p className="lead p-4" />;\n`, "Lead.tsx").check();
  assert.ok(unprovedBy(report, /^\.prose :global \.lead styles the element with \.lead/), JSON.stringify(report.unproved));
});

test("a read no compared site reaches is placed on the old file's line and names no site", () => {
  const oldSource = `export const a = (x: string) => <p className="m-2" title={x} />;\n`;
  const newSource = `import styles from "./Title.module.css";\nexport const a = (x: string) => <p className="m-2" title={styles.c0} />;\n`;
  const report = verify(context, { file: file("Title.tsx"), oldSource, newSource, moduleCss: [".c0 {\n  padding: 1rem;\n}\n"], oldModuleCss: "" });
  const row = report.unproved.find((each) => /\.c0 is read here, and no compared site reaches it/.test(each.reason));
  assert.ok(row && row.line === 1 && row.site === undefined, JSON.stringify(report.unproved));
});

test("a --tw-* composition a kept class reads is worked out on the new side as on the old", () => {
  provedClean(convert(`export const a = <div className="ringed p-4" />;\n`, "Ringed.tsx").check());
});

// `@apply` in the project's stylesheet.

test("a kept class's @apply in the stylesheet is read as Tailwind writes it; one it can't expand is unproved", () => {
  const source = `export const a = <section className="shell px-4" />;\n`;
  // The utility beat .shell's applied padding (components) before; an unlayered Module still does.
  provedClean(convert(source, "Shell.tsx").check());
  // A Module in base loses to it, at every width: the applied rules are compared, so that's caught.
  const low = convert(source, "Shell.tsx", layered(/Shell\.tsx$/, "base")).check();
  assert.ok(low.differences.some((row) => /^padding/.test(row.prop) && row.before === "16px" && row.after === "24px"), JSON.stringify(low));
  assert.ok(low.differences.some((row) => /^padding/.test(row.prop) && row.after === "32px" && /@media/.test(row.condition)), JSON.stringify(low));
  // An important utility isn't read: what it gives .loud is reported, not compared.
  const loud = convert(`export const a = <section className="loud m-4" />;\n`, "Loud.tsx").check();
  assert.ok(unprovedBy(loud, /^\.loud \{ @apply p-8! \}: @apply isn't read here/), JSON.stringify(loud));
});

// An attribute the conversion adds.

test("a data attribute the conversion adds is unproved, naming the selectors that read it", () => {
  const oldSource = `export const a = <div className="p-4" />;\n`;
  const newSource = (attribute: string) => `import styles from "./Dense.module.css";\nexport const a = <div ${attribute}className={styles.c0} />;\n`;
  const check = (attribute: string) =>
    verify(context, { file: file("Dense.tsx"), oldSource, newSource: newSource(attribute), moduleCss: [".c0 {\n  padding: 1rem;\n}\n"], oldModuleCss: "" });
  const dense = check("data-dense ");
  assert.ok(unprovedBy(dense, /^data-dense is added: \[data-dense\] selects on it/), JSON.stringify(dense));
  const other = check(`data-tone="calm" `);
  assert.ok(unprovedBy(other, /^data-tone="calm" is added: no sheet this proof reads selects on it/), JSON.stringify(other));
  provedClean(check(""));
});
