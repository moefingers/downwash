// Rules that name no class (an element type, an attribute, `*`, a descendant of one): each case renders differently in a
// browser once converted, and the proof must catch it or say what it can't see; beside each, a control that proves.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { emptyTables, readModule, readTokens } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate } from "../src/migrate/translate.ts";
import { verify, type VerifyReport } from "../src/migrate/verify.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-element-rules-"));
// Its own name: the other test files run at the same time and write theirs.
const themeFile = join(root, "test", ".element-rules.tmp.css");

// The project's stylesheet: rules that name no class, each on a tag or an attribute of its own here.
const THEME = `
@layer theme, base, components, utilities;
@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
@theme inline {
  --color-foreground: var(--foreground);
}
@layer base {
  :root { --foreground: hsl(0 0% 10%); }
  h2 { font-size: 2rem; }
}
h1 { font-size: 2rem; }
[data-tone="loud"] { font-weight: 900; }
:where(h3) { font-size: 2rem; }
:is(h4, h5) { font-size: 2rem; }
article p { line-height: 2; }
body h6 { letter-spacing: 1px; }
table td { padding: 2rem; }
:where(li) { margin-bottom: 2rem; }
:is(dt, dd) { margin-bottom: 2rem; }
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  writeFileSync(join(scratch, "tokens.css"), ":root { --foreground: hsl(0 0% 10%); }\n");
  const config: MigrateConfig = {
    root,
    stylesheet: "test/.element-rules.tmp.css",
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

test("readModule keeps a rule that names no class, nested and under a condition, as its own selector", () => {
  const rules = readModule(`@layer base {
  h1 {
    font-size: 2rem;
    &:hover { color: red; }
  }
}
article {
  p { margin: 0; }
  .lead { margin: 1rem; }
}
@media (width >= 40rem) {
  :where([data-open]) { padding: 0; }
}
.card { color: blue; }
h2 { @apply text-lg; }
`);
  assert.deepEqual(
    rules.elementRules!.map((rule) => [rule.selector, rule.at, rule.layer ?? null, rule.decls.map((decl) => decl.prop), rule.unread ?? null]),
    [
      ["h1", [], "base", ["font-size"], null],
      ["h1:hover", [], "base", ["color"], null],
      ["article p", [], null, ["margin"], null],
      [":where([data-open])", ["@media (width >= 40rem)"], null, ["padding"], null],
      ["h2", [], null, [], "@apply text-lg"],
    ],
  );
  // The classes are read as they were: a nested rule that names one is no element's.
  assert.deepEqual([...rules.byClass.keys()], ["card"]);
});

test("an unlayered rule on an element type beat the utility and loses to the Module: a difference; in a layer, it loses to both and proves", () => {
  const report = convert(`export const a = <h1 className="text-sm">Title</h1>;\n`, "Heading.tsx").check();
  assert.ok(
    report.differences.some((row) => row.line === 1 && row.prop === "font-size" && row.before === "32px" && row.after === "14px" && row.condition === "(always)"),
    JSON.stringify(report),
  );
  assert.equal(report.proved, 0);
  // Control: in the base layer, the rule lost to the utility before and loses to the Module after alike.
  provedClean(convert(`export const a = <h2 className="text-sm">Title</h2>;\n`, "Subheading.tsx").check());
});

test("a rule on an attribute ranks where the element has it, and under that condition where an expression sets it", () => {
  const loud = convert(`export const a = <p data-tone="loud" className="font-bold">x</p>;\n`, "Loud.tsx").check();
  assert.ok(loud.differences.some((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700" && row.condition === "(always)"), JSON.stringify(loud));
  const toned = convert(`export const a = (tone: string) => <p data-tone={tone} className="font-bold">x</p>;\n`, "Toned.tsx").check();
  assert.ok(toned.differences.some((row) => row.prop === "font-weight" && row.before === "900" && /\[data-tone="loud"\]/.test(row.condition)), JSON.stringify(toned));
  // Control: an element whose attribute says otherwise.
  provedClean(convert(`export const a = <p data-tone="calm" className="font-bold">x</p>;\n`, "Calm.tsx").check());
});

test(":where() ranks with no weight and :is() with its argument's", () => {
  // Unlayered, either beat the utility before; the Module's rule outweighs both after.
  for (const [tag, name] of [["h3", "Where.tsx"], ["h4", "Is.tsx"]] as const) {
    const report = convert(`export const a = <${tag} className="text-sm">Title</${tag}>;\n`, name).check();
    assert.ok(report.differences.some((row) => row.prop === "font-size" && row.before === "32px" && row.after === "14px"), `${tag}: ${JSON.stringify(report)}`);
  }
  // A parent's space-y stays :where() in its Module, no weight, after the stylesheet: it now beats :where(li), which
  // beat the utility before.
  const list = convert(
    `export const a = (
  <ul className="space-y-4">
    <li>A</li>
    <li>B</li>
  </ul>
);
`,
    "Steps.tsx",
  ).check();
  assert.ok(list.differences.some((row) => row.line === 3 && row.prop === "margin-bottom" && row.before === "32px" && row.after === "16px"), JSON.stringify(list));
  // Control: :is(dt, dd) weighs as dt does, so it still beats the parent's :where() after, as it beat the utility before.
  provedClean(
    convert(
      `export const a = (
  <dl className="space-y-4">
    <dt>A</dt>
    <dd>B</dd>
  </dl>
);
`,
      "Terms.tsx",
    ).check(),
  );
});

test("a descendant rule ranks where the file shows the ancestor; past the file, html and body hold, and anything else is unproved", () => {
  const inside = convert(
    `export const a = (
  <article>
    <p className="leading-tight">x</p>
  </article>
);
`,
    "Story.tsx",
  ).check();
  assert.ok(inside.differences.some((row) => row.line === 3 && row.prop === "line-height" && row.before === "2" && row.condition === "(always)"), JSON.stringify(inside));
  // Every element is inside the page's body.
  const body = convert(`export const a = <h6 className="tracking-wide">x</h6>;\n`, "Small.tsx").check();
  assert.ok(body.differences.some((row) => row.prop === "letter-spacing" && row.before === "1px" && row.condition === "(always)"), JSON.stringify(body));
  // Whether an article is around it is the page's to say: the site is unproved, naming the rule and what it changes.
  const top = convert(`export const a = <p className="leading-tight">x</p>;\n`, "Lead.tsx").check();
  assert.deepEqual(top.differences, [], JSON.stringify(top.differences));
  assert.deepEqual(
    top.unproved.map((row) => [row.line, row.kind, row.site, row.reason]),
    [[1, "unread", `<p> className="leading-tight"`, "`article p` may style the element, and what's around it is outside this file: where it does, what wins there changes (line-height)"]],
  );
  assert.equal(top.proved, 0);
});

test("where the file doesn't show the element a component's classes land on, a rule on a tag is compared on its own and said where it changes what wins", () => {
  const report = convert(`import { Title } from "@example/kit";\nexport const a = <Title className="text-sm" />;\n`, "Titled.tsx").check();
  assert.deepEqual(report.differences, [], JSON.stringify(report.differences));
  const reasons = report.unproved.map((row) => row.reason);
  assert.ok(reasons.includes("`h1` may style the element, and this file doesn't show what element that is: where it does, what wins there changes (font-size)"), JSON.stringify(reasons));
  // The one in the base layer loses alike on both sides: it changes nothing, and isn't said.
  assert.ok(!reasons.some((reason) => reason.startsWith("`h2`")), JSON.stringify(reasons));
});

test("where one side's rules set what a rule that names no class sets and outrank it, and the other's leave it unset, it isn't ranked: the row says what the classes give", () => {
  // The reset's `* { margin: 0 }` lands on the p on both sides; the old classes leave margin unset, the new Module sets it.
  const oldSource = `export const a = <p className="font-bold">x</p>;\n`;
  const newSource = `import styles from "./Filled.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`;
  const report = verify(context, { file: file("Filled.tsx"), oldSource, newSource, moduleCss: [".c0 {\n  font-weight: 700;\n  margin: 1rem;\n}\n"], oldModuleCss: "" });
  assert.ok(report.differences.some((row) => row.prop === "margin-top" && row.before === undefined && row.after === "16px"), JSON.stringify(report.differences));
  // The reset's `border: 0 solid` reads by value: a Module that leaves the style to it, as the utility said it, proves.
  provedClean(convert(`export const a = <p className="border p-2">x</p>;\n`, "Framed.tsx").check());
});

test("a rule that matches no element of the file changes nothing", () => {
  // `table td` and `:where(li)` set what these classes set, on elements the file doesn't have.
  provedClean(convert(`export const a = <div className="p-4"><p className="mb-2">x</p></div>;\n`, "Cells.tsx").check());
});
