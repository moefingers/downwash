// Rules that name no class (an element type, an attribute, `*`, a descendant of one): each case renders differently in a
// browser once converted, and the proof must catch it or say what it can't see; beside each, a control that proves.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { nthOf, specificity } from "../src/css/selector.ts";
import { emptyTables, localClasses, matchedIn, readModule, readStylesheet, readTokens } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { ampersands, aroundWords, classAttributeWords, landOn, ownClasses, selectorOf, testsClassAttribute } from "../src/migrate/reach.ts";
import { translate } from "../src/migrate/translate.ts";
import { projectUnproved, verify, type VerifyReport } from "../src/migrate/verify.ts";
import { settleProject, type AcceptRequest, type MigrateConfig } from "../src/migrate/config.ts";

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
  h6 { margin-top: 0 !important; }
}
h1 { font-size: 2rem; }
[data-tone="loud"] { font-weight: 900; }
:where(h3) { font-size: 2rem; }
:is(h4, h5) { font-size: 2rem; }
article p { line-height: 2; }
body h6 { letter-spacing: 1px; }
h6 { margin-top: 2rem; }
table td { padding: 2rem; }
:where(li) { margin-bottom: 2rem; }
:is(dt, dd) { margin-bottom: 2rem; }
svg:not([class*="size-"]) { width: 1rem; height: 1rem; }
small[class^="text-"] { letter-spacing: 2px; }
blockquote[class^="text-"] { margin-bottom: 0; }
[readonly] { background-color: #eee; }
:is(figcaption, .note) { font-size: 2rem; }
:where(p:first-child) { margin-top: 1rem; }
a:not([class]) { text-decoration: none; }
[value="draft"] { background-color: #ddd; }
[tabindex] { fill: #123456; }
:where(kbd):not(.key) { font-weight: 900; }
:where(ins):has(.mark) { font-weight: 900; }
`;

// Other stylesheets of the project, and sheets they import, beside the theme.
const SHEETS: Record<string, string> = {
  // A base layer that gives every element margin 0 (config.baseline) and a p its own margin below: with weight, and with
  // none, after the `*` rule the baseline stands for.
  ".element-rules-base.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss";\n@layer base {\n  p { margin-bottom: 1rem; }\n}\n`,
  ".element-rules-where.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss";\n@layer base {\n  :where(p) { margin-bottom: 1rem; }\n}\n`,
  // The baseline's `*` rule in a sheet of its own after the reset, and a base rule of no weight in a sheet after that.
  ".element-rules-imports.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss";\n@import "./.element-rules-star.tmp.css";\n@import "./.element-rules-type.tmp.css";\n`,
  ".element-rules-star.tmp.css": "@layer base {\n  * { margin: 0; }\n}\n",
  ".element-rules-type.tmp.css": "@layer base {\n  :where(p) { margin-bottom: 1rem; }\n}\n",
  // Tailwind's reset brought by a sheet the stylesheet imports, with a base rule of no weight of its own after it.
  ".element-rules-nested.tmp.css": `@layer theme, base, components, utilities;\n@import "./.element-rules-tw.tmp.css";\n`,
  ".element-rules-tw.tmp.css": `@import "tailwindcss";\n@layer base {\n  :where(p) { margin-bottom: 1rem; }\n}\n`,
  // Tailwind's theme and utilities without its reset, and a base rule of no weight.
  ".element-rules-bare.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css" layer(utilities);\n@layer base {\n  :where(p) { margin-bottom: 1rem; }\n}\n`,
  // The same, with a second base rule of no weight after the first, on a p without text-sm.
  ".element-rules-bare2.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css" layer(utilities);\n@layer base {\n  :where(p) { margin-bottom: 1rem; }\n  :where(p:not(.text-sm)) { margin-bottom: 1rem; }\n}\n`,
  // Rules that test the class attribute of an element around the one they style: a parent's, a child's.
  ".element-rules-above.tmp.css": [
    `@layer theme, base, components, utilities;`,
    `@import "tailwindcss";`,
    `[class^="text-"] > p { letter-spacing: 1px; }`,
    `div:has(> [class^="text-"]) { word-spacing: 1px; }`,
    `:where([class^="text-"] > a:not([class])) { letter-spacing: 2px; }`,
    `p[class^="text-"] { word-spacing: 2px; }`,
    `[class^="text-"] > b + a { text-indent: 1px; }`,
    `div:not(:has(> [class^="text-"])) { text-indent: 2px; }`,
    `body:has([class^="text-"]) p { text-indent: 3px; }`,
    `[class^="text-"] .card-title { letter-spacing: 3px; }`,
    `:where(p):not(:where([class~="not-prose"] *)) { margin-top: 1rem; }`,
    `p[cl\\61ss^="text-"] { word-spacing: 3px; }`,
    `p[*|class$="-sm"] { word-spacing: 4px; }`,
    `p[class~="\\31 0"][class^="text-"] { word-spacing: 5px; }`,
    `p:is([class^="text-"] ~ *) { text-indent: 4px; }`,
    ``,
  ].join("\n"),
  // An unlayered rule on every a, which a spread's className could leave to the parent's rules alone.
  ".element-rules-spread.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss";\na { color: green; }\n`,
  // A plugin, whose base styles no sheet here holds.
  ".element-rules-plugin.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss";\n@plugin "@example/forms";\n`,
  // A utility whose nested rule writes no `&`, as a typography plugin's `prose` does: a descendant's.
  ".element-rules-prose.tmp.css": `@layer theme, base, components, utilities;\n@import "tailwindcss";\n@utility prose {\n  color: red;\n  :where(p):not(:where([class~="not-prose"], [class~="not-prose"] *)) {\n    margin-top: 1rem;\n  }\n}\n`,
  // A sheet imported ahead of Tailwind, with a rule in the utilities layer: Tailwind's utilities come after it.
  ".element-rules-legacy.tmp.css": `@layer theme, base, components, utilities;\n@import "./.element-rules-legacy-part.tmp.css";\n@import "tailwindcss";\n`,
  ".element-rules-legacy-part.tmp.css": "@layer utilities {\n  [data-tone] { margin-bottom: 1rem; }\n}\n",
};

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  for (const [name, text] of Object.entries(SHEETS)) writeFileSync(join(root, "test", name), text);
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
  for (const name of Object.keys(SHEETS)) rmSync(join(root, "test", name), { force: true });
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

/** The rows that say a rule testing the class attribute isn't compared, at a line: one per site and rule. */
const attributeRows = (report: VerifyReport, selector: string, line = 1) =>
  report.unproved.filter((row) => row.line === line && row.reason.startsWith(`\`${selector}\` tests the class attribute`) && row.site !== undefined);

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
  // The ul's own rule proves where it is, but what it does to the li doesn't: the site isn't counted proved.
  assert.equal(list.proved, 0);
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

test("where one side's rules set what a rule that names no class sets and outrank it, and the other's leave it unset, it ranks unless it gives what the proof reads unset", () => {
  // The reset's `* { margin: 0 }` lands on the p on both sides; the old classes leave margin unset, the new Module sets
  // it. The proof reads an unset margin as nothing, so the reset ranks: the row says what the page shows.
  const oldSource = `export const a = <p className="font-bold">x</p>;\n`;
  const newSource = `import styles from "./Filled.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`;
  const report = verify(context, { file: file("Filled.tsx"), oldSource, newSource, moduleCss: [".c0 {\n  font-weight: 700;\n  margin: 1rem;\n}\n"], oldModuleCss: "" });
  assert.ok(report.differences.some((row) => row.prop === "margin-top" && row.before === "0" && row.after === "16px"), JSON.stringify(report.differences));
  // The reset's `border: 0 solid` reads by value: a Module that leaves the style to it, as the utility said it, proves.
  provedClean(convert(`export const a = <p className="border p-2">x</p>;\n`, "Framed.tsx").check());
});

/** The proof under another of the project's stylesheets (SHEETS), with more of the config. */
async function contextOn(stylesheet: string, more: Partial<MigrateConfig> = {}): Promise<typeof context> {
  const config: MigrateConfig = { ...context.config, ...more, stylesheet };
  return { ...context, config, oracle: await loadOracle({ root, stylesheet }), oldTables: readTokens([stylesheet], root, emptyTables()) };
}

/** The proof under a config whose baseline gives margin 0, with a stylesheet of the project's base rules. */
async function basedOn(stylesheet: string) {
  const based = await contextOn(stylesheet, { baseline: { margin: "0" } });
  // A Module that leaves the margin to the baseline, as the config says one may.
  return (source: string, name: string) => {
    const draft = translate(based, file(name), source);
    const moduleCss = draft.moduleCss.replace(/^[ \t]*margin-(?:bottom|block-end):[^;\n]*;\r?\n/gm, "");
    return verify(based, { file: file(name), oldSource: source, newSource: draft.output, moduleCss: [moduleCss], oldModuleCss: draft.moduleBefore });
  };
}

test("the proof reads an unset property as the config's baseline gives it, and a base rule that outweighs the baseline ranks", async () => {
  const leaning = await basedOn("test/.element-rules-base.tmp.css");
  // `p { margin-bottom: 1rem }` in the base layer outweighs the baseline's `*`: mb-0 said 0 before, and the p says 16px after.
  const own = leaning(`export const a = <p className="mb-0 text-sm">x</p>;\n`, "Based.tsx");
  assert.ok(own.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(own));
  assert.equal(own.proved, 0);
  // The same on a p a parent's rule reaches.
  const reached = leaning(`export const a = <div className="text-sm [&_p]:mb-0"><p>x</p></div>;\n`, "BasedReach.tsx");
  assert.ok(reached.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(reached));
  assert.equal(reached.proved, 0);
  // Control: no base rule names a div, so the baseline gives it what mb-0 did.
  provedClean(leaning(`export const a = <div className="mb-0 text-sm">x</div>;\n`, "BasedDiv.tsx"));
});

test("the baseline stands right after the import that brings the reset: a base rule of no weight in a sheet imported after it beats it", async () => {
  // The project's own `*` rule says margin 0 in a sheet after the reset; `:where(p)` in the sheet after that says 1rem.
  const leaning = await basedOn("test/.element-rules-imports.tmp.css");
  const own = leaning(`export const a = <p className="mb-0 text-sm">x</p>;\n`, "Imported.tsx");
  assert.ok(own.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(own));
  assert.equal(own.proved, 0);
  // The reset's place is read: the package's stylesheet writes it.
  assert.ok(!own.unproved.some((row) => /brings no Tailwind reset/.test(row.reason)), JSON.stringify(own.unproved));
  const reached = leaning(`export const a = <div className="text-sm [&_p]:mb-0"><p>x</p></div>;\n`, "ImportedReach.tsx");
  assert.ok(reached.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(reached));
  // Control: no base rule but the `*` names a div, and it and the baseline give what mb-0 did.
  provedClean(leaning(`export const a = <div className="mb-0 text-sm">x</div>;\n`, "ImportedDiv.tsx"));
});

test("the baseline stands right after the reset however deep the sheet that imports it: a base rule after the reset there beats it", async () => {
  // The stylesheet imports a sheet that imports Tailwind, then says `:where(p)` itself.
  const leaning = await basedOn("test/.element-rules-nested.tmp.css");
  const own = leaning(`export const a = <p className="mb-0 text-sm">x</p>;\n`, "Nested.tsx");
  assert.ok(own.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(own));
  assert.equal(own.proved, 0);
  assert.ok(!own.unproved.some((row) => /brings no Tailwind reset/.test(row.reason)), JSON.stringify(own.unproved));
  const reached = leaning(`export const a = <div className="text-sm [&_p]:mb-0"><p>x</p></div>;\n`, "NestedReach.tsx");
  assert.ok(reached.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(reached));
});

test("where the stylesheet brings no reset, a site whose comparison turns on where the baseline stands is unproved", async () => {
  // At the stylesheet's start, `:where(p)` beats the baseline; at its end, the baseline beats it.
  const leaning = await basedOn("test/.element-rules-bare.tmp.css");
  const own = leaning(`export const a = <p className="mb-0 text-sm">x</p>;\n`, "Unreset.tsx");
  assert.ok(own.unproved.some((row) => row.line === 1 && /brings no Tailwind reset/.test(row.reason)), JSON.stringify(own.unproved));
  // Control: where no rule of no weight competes with it, both places say the same.
  const div = leaning(`export const a = <div className="mb-0 text-sm">x</div>;\n`, "UnresetDiv.tsx");
  assert.ok(!div.unproved.some((row) => /brings no Tailwind reset/.test(row.reason)), JSON.stringify(div.unproved));
});

test("where the stylesheet brings no reset, the baseline is compared right after each base rule of no weight too, not only at the ends", async () => {
  // Without text-sm, the new p gets `:where(p:not(.text-sm))`; the old one doesn't. At either end both sides agree; with
  // the baseline between the two rules, the old p reads it (0) and the new one the second rule (16px).
  const bare = await contextOn("test/.element-rules-bare2.tmp.css", { baseline: { margin: "0" } });
  const report = verify(bare, {
    file: file("Between.tsx"),
    oldSource: `export const a = <p className="text-sm">x</p>;\n`,
    newSource: `import styles from "./Between.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`,
    moduleCss: [".c0 {\n  font-size: var(--text-sm);\n  line-height: var(--tw-leading, var(--text-sm--line-height));\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(report.unproved.some((row) => /brings no Tailwind reset/.test(row.reason)), JSON.stringify(report.unproved));
});

test("Tailwind's utilities stand where the stylesheet imports Tailwind: a sheet imported ahead of it comes before them", async () => {
  // Modules go in the components layer, below the utilities layer that `[data-tone]` and the utilities share.
  const legacy = await contextOn("test/.element-rules-legacy.tmp.css", { layers: [{ match: /Legacy/, layer: "components" }] });
  const report = convert(`export const a = <p data-tone="x" className="mb-0">x</p>;\n`, "Legacy.tsx", legacy).check();
  // Before, mb-0 came after `[data-tone]` and beat it; after, `[data-tone]` beats the Module's rule, a layer down.
  assert.ok(report.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(report));
});

test("a base rule of no weight in the stylesheet's own rules, after the reset, beats the baseline", async () => {
  const leaning = await basedOn("test/.element-rules-where.tmp.css");
  // `:where(p)` weighs what the baseline's `*` does, and comes after it in the stylesheet: the p says 16px after.
  const own = leaning(`export const a = <p className="mb-0 text-sm">x</p>;\n`, "Wherever.tsx");
  assert.ok(own.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(own));
  assert.equal(own.proved, 0);
  const reached = leaning(`export const a = <div className="text-sm [&_p]:mb-0"><p>x</p></div>;\n`, "WhereverReach.tsx");
  assert.ok(reached.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(reached));
  // Control: no base rule names a div, so the baseline gives it what mb-0 did.
  provedClean(leaning(`export const a = <div className="mb-0 text-sm">x</div>;\n`, "WhereverDiv.tsx"));
});

test("a spread after the className that passes one in its place leaves the element to the rules reaching it: compared too", async () => {
  // Its own `text-blue-500!` wins on both sides; where the spread passes a className, `a { color: green }` beat the
  // parent's utility before and loses to the parent's unlayered `.c0 > a` after.
  const spread = await contextOn("test/.element-rules-spread.tmp.css");
  const report = convert(`export const a = (rest: object) => <div className="[&>a]:text-red-500"><a href="#" className="text-blue-500!" {...rest}>x</a></div>;\n`, "Passes.tsx", spread).check();
  assert.ok(report.differences.some((row) => row.prop === "color" && /where a spread passes its className/.test(row.subject)), JSON.stringify(report));
});

test("the class attribute, there or not, is never read: a rule that tests it is said at each converted site near where it may land", () => {
  const said = (source: string, name: string, selector: string, line = 1) => attributeRows(convert(source, name).check(), selector, line).length > 0;
  // `a:not([class])` on an a with no class site under a converted div, one a spread may give one, one with its own.
  assert.ok(said(`export const a = <div className="[&_a]:underline"><a href="#">x</a></div>;\n`, "Bare.tsx", "a:not([class])"));
  assert.ok(said(`export const a = (props: object) => <div className="[&_a]:underline"><a {...props}>x</a></div>;\n`, "Spread.tsx", "a:not([class])"));
  assert.ok(said(`export const a = <div className="[&_a]:underline"><a href="#" className="font-bold">x</a></div>;\n`, "Classed.tsx", "a:not([class])"));
  // Whatever the a's own site writes, or doesn't: a condition, `&&`, a prop, a spread after it, a function's end.
  const writes: [string, string][] = [
    [`{on ? "font-bold" : undefined}`, "Toggled"],
    [`{!on && "font-bold"}`, "Negated"],
    [`{on ? "font-bold" : ""}`, "Emptied"],
    [`"font-bold" {...rest}`, "Over"],
  ];
  for (const [value, label] of writes) {
    assert.ok(said(`export const a = (on: boolean, rest: object) => <div className="[&_a]:underline"><a href="#" className=${value}>x</a></div>;\n`, `${label}.tsx`, "a:not([class])"), label);
  }
  assert.ok(said(`function tone(on: boolean) {\n  if (on) return "font-bold";\n}\nexport const a = (on: boolean) => <a href="#" className={tone(on)}>x</a>;\n`, "Ending.tsx", "a:not([class])", 4));
  // A rule on the class attribute's value, on the element itself or one a converted rule reaches.
  assert.ok(said(`export const a = (props: object) => <svg className="size-6" {...props} />;\n`, "Sized.tsx", `svg:not([class*="size-"])`));
  assert.ok(said(`export const a = <svg className="size-5" />;\n`, "Glyph.tsx", `svg:not([class*="size-"])`));
  assert.ok(said(`export const a = <small className="text-sm tracking-wide">x</small>;\n`, "Note.tsx", `small[class^="text-"]`));
  const quote = `export const a = (\n  <div className="space-y-4">\n    <blockquote className="text-sm">A</blockquote>\n    <p>B</p>\n  </div>\n);\n`;
  assert.ok(said(quote, "Quote.tsx", `blockquote[class^="text-"]`, 3));
  assert.ok(said(quote, "Quote2.tsx", `blockquote[class^="text-"]`, 2));
});

test("a rule that matches no element of the file changes nothing", () => {
  // `table td` and `:where(li)` set what these classes set, on elements the file doesn't have.
  provedClean(convert(`export const a = <div className="p-4"><p className="mb-2">x</p></div>;\n`, "Cells.tsx").check());
});

// Each rule landed first on each side, then counted.

test("a rule kept out, that outranks one ranked, ranks beside it", () => {
  // `h6 { margin-top: 0 !important }` in base wins on both sides alike, over the unlayered `h6` rule too: nothing changes.
  provedClean(convert(`export const a = <h6 className="mt-4">x</h6>;\n`, "Pinned.tsx").check());
});

test("a JSX prop is read as the DOM attribute it writes", () => {
  const report = convert(`export const a = <input readOnly className="bg-white" />;\n`, "Field.tsx").check();
  assert.ok(report.differences.some((row) => row.prop === "background-color" && row.before === "#eee"), JSON.stringify(report));
  // Control: one without it.
  provedClean(convert(`export const a = <input className="bg-white" />;\n`, "Plain.tsx").check());
});

test("a JSX prop is read as the attribute React writes: defaultValue as value, and tabIndex as tabindex on SVG too", () => {
  const draft = convert(`export const a = <input defaultValue="draft" className="bg-white" />;\n`, "Draft.tsx").check();
  assert.ok(draft.differences.some((row) => row.prop === "background-color" && row.before === "#ddd"), JSON.stringify(draft));
  // Only SVG's presentation attributes are written hyphenated (`strokeWidth`, `stroke-width`): tabIndex is tabindex.
  const focus = convert(`export const a = <circle tabIndex="0" className="fill-white" />;\n`, "Focus.tsx").check();
  assert.ok(focus.differences.some((row) => row.prop === "fill" && row.before === "#123456"), JSON.stringify(focus));
  // Control: one without it.
  provedClean(convert(`export const a = <circle className="fill-white" />;\n`, "Dot.tsx").check());
  // defaultValue writes `value` on an <input> alone; a <textarea>'s is its text, and a <select> writes no value at all.
  provedClean(convert(`export const a = <textarea defaultValue="draft" className="bg-white" />;\n`, "Memo.tsx").check());
  provedClean(convert(`export const a = <select value="draft" className="bg-white" />;\n`, "Picker.tsx").check());
});

test("a rule naming a class only as one alternative of :is() ranks on an element without that class", () => {
  const report = convert(`export const a = <figcaption className="text-sm">x</figcaption>;\n`, "Caption.tsx").check();
  assert.ok(report.differences.some((row) => row.prop === "font-size" && row.before === "32px" && row.after === "14px"), JSON.stringify(report));
});

test("a rule in the stylesheet naming a class inside :not() or :has() ranks on an element without that class", () => {
  // `:where(kbd):not(.key)` (0,1,0) beat font-bold before, and loses to the Module's later rule of its weight after.
  const key = convert(`export const a = <kbd className="font-bold">x</kbd>;\n`, "Key.tsx").check();
  assert.ok(key.differences.some((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700"), JSON.stringify(key));
  // What `:has(.mark)` asks of the elements inside is the page's to say: a condition, compared both ways.
  const mark = convert(`export const a = <ins className="font-bold">x</ins>;\n`, "Marked.tsx").check();
  assert.ok(mark.differences.some((row) => row.prop === "font-weight" && /has\(\.mark\)/.test(row.condition)), JSON.stringify(mark));
});

test("a Module's rule naming its own class inside :not() ranks on an element that reads no such class from it", () => {
  writeFileSync(file("Lining.module.css"), "@layer components {\n  p:not(.lead) {\n    margin-bottom: 0;\n  }\n}\n.lead {\n  font-style: normal;\n}\n");
  const layered = { ...context, config: { ...context.config, layers: [{ match: /Linings/, layer: "components" }] } };
  // Before, mb-4 (utilities) beat `p:not(.lead)` (components); after, the Module's .c0, a layer down too, loses to its weight.
  const report = convert(`import lining from "./Lining.module.css";\nexport const a = <p className="mb-4">x</p>;\n`, "Linings.tsx", layered).check();
  assert.ok(report.differences.some((row) => row.prop === "margin-bottom" && row.before === "16px" && row.after === "0"), JSON.stringify(report));
  // Control: an element that reads .lead from that Module carries it, and the rule lands on neither side.
  const lead = verify(layered, {
    file: file("Linings2.tsx"),
    oldSource: `import { cn } from "./cn";\nimport lining from "./Lining.module.css";\nexport const a = <p className={cn(lining.lead, "mb-4")}>x</p>;\n`,
    newSource: `import { cn } from "./cn";\nimport lining from "./Lining.module.css";\nimport styles from "./Linings2.module.css";\nexport const a = <p className={cn(lining.lead, styles.c0)}>x</p>;\n`,
    moduleCss: ["@layer components {\n  .c0 {\n    margin-bottom: 1rem;\n  }\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(!lead.differences.some((row) => row.prop === "margin-bottom"), JSON.stringify(lead));
});

test("a sheet the file loads for its own sake, or a Module by a namespace, ranks where its import stands; one that can't be read is said", () => {
  writeFileSync(file("Plain.css"), "[data-kind] {\n  font-weight: 900;\n}\n");
  writeFileSync(file("Kit.module.css"), "[data-mode] {\n  font-weight: 900;\n}\n");
  const loaded = (head: string, attribute: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `${head}export const a = <p ${attribute}="x" className="font-bold">x</p>;\n`,
      newSource: `${head}import styles from "./${name}.module.css";\nexport const a = <p ${attribute}="x" className={styles.c0}>x</p>;\n`,
      moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
      oldModuleCss: "",
    });
  // Each rule beat font-bold before; the Module the file imports after it beats it after.
  for (const report of [loaded(`import "./Plain.css";\n`, "data-kind", "Plained"), loaded(`import * as kit from "./Kit.module.css";\n`, "data-mode", "Kitted")]) {
    assert.ok(report.differences.some((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700"), JSON.stringify(report));
  }
  const gone = loaded(`import "./Gone.css";\n`, "data-kind", "Goner");
  assert.ok(gone.unproved.some((row) => /^import "\.\/Gone\.css" isn't read/.test(row.reason)), JSON.stringify(gone.unproved));
  // A Module the file re-exports is on the page as well.
  const passed = loaded(`export { default as kit } from "./Kit.module.css";\n`, "data-mode", "Rexported");
  assert.ok(passed.differences.some((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700"), JSON.stringify(passed));
  // A preprocessor's sheet isn't read, and is said.
  const sassy = loaded(`import "./Theme.scss";\n`, "data-kind", "Sassed");
  assert.ok(sassy.unproved.some((row) => /^import "\.\/Theme\.scss" isn't read: this proof doesn't read a preprocessor's sheet/.test(row.reason)), JSON.stringify(sassy.unproved));
  // One read as text is on the page only where the file puts it there: not ranked, and said.
  const inlined = loaded(`import text from "./Plain.css?inline";\n`, "data-kind", "Inlined");
  assert.ok(!inlined.differences.some((row) => row.prop === "font-weight"), JSON.stringify(inlined));
  // Said at its import, so `accept` may take it.
  assert.ok(
    inlined.unproved.some((row) => row.line === 1 && row.site === `import "./Plain.css?inline"` && /^import "\.\/Plain\.css\?inline" isn't read: the file reads that sheet as text or a URL/.test(row.reason)),
    JSON.stringify(inlined.unproved),
  );
  // A plain sheet's own `@import` that can't be followed is said.
  writeFileSync(file("Remote.css"), '@import "https://cdn.example.com/x.css";\n[data-kind] {\n  font-weight: 900;\n}\n');
  const remote = loaded(`import "./Remote.css";\n`, "data-kind", "Remoted");
  assert.ok(remote.unproved.some((row) => /^@import "https:\/\/cdn\.example\.com\/x\.css" in .*isn't read/.test(row.reason)), JSON.stringify(remote.unproved));
  // A package's sheet by a path with no extension: Tailwind's preflight, unlayered here, outweighs font-bold on an h1
  // before (`font-weight: inherit`); after, the Module's .c0 outweighs it.
  const preflight = verify(context, {
    file: file("Preflighted.tsx"),
    oldSource: `import "tailwindcss/preflight";\nexport const a = <h1 className="font-bold">x</h1>;\n`,
    newSource: `import "tailwindcss/preflight";\nimport styles from "./Preflighted.module.css";\nexport const a = <h1 className={styles.c0}>x</h1>;\n`,
    moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(
    preflight.differences.some((row) => row.prop === "font-weight") || preflight.unproved.some((row) => /font-weight/.test(row.reason)),
    JSON.stringify(preflight),
  );
});

test("a plain sheet the file imports: its classes are the project's for that file, ranked where the import stands", () => {
  writeFileSync(file("Card.css"), ".font-bold {\n  font-weight: 600;\n}\n.card {\n  letter-spacing: 1px;\n}\n");
  const report = verify(context, {
    file: file("Carded.tsx"),
    oldSource: `import { cn } from "./cn";\nimport "./Card.css";\nexport const a = <p className={cn("card", "font-bold")}>x</p>;\n`,
    newSource: `import { cn } from "./cn";\nimport "./Card.css";\nimport styles from "./Carded.module.css";\nexport const a = <p className={cn("card", styles.c0)}>x</p>;\n`,
    moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
    oldModuleCss: "",
  });
  // Before, the sheet's .font-bold (no layer) beat Tailwind's; after, the element has no such class.
  assert.ok(report.differences.some((row) => row.prop === "font-weight" && row.before === "600" && row.after === "700"), JSON.stringify(report));
  // .card, which only that sheet defines, is read there, not said unknown.
  assert.ok(!report.unproved.some((row) => /\.card is kept/.test(row.reason)), JSON.stringify(report.unproved));
  // The migration reads it the same way: font-bold, which that sheet names, stays as written, and nothing differs.
  const kept = convert(`import "./Card.css";\nexport const a = <p className="font-bold underline">x</p>;\n`, "CardKept.tsx");
  assert.match(kept.draft.output, /font-bold/);
  assert.ok(!/font-weight/.test(kept.draft.moduleCss), kept.draft.moduleCss);
  assert.deepEqual(kept.check().differences, []);
});

test("a Module's rule naming a class past a bare :global, and a rule in a sheet a Module imports, match as the Module's sheet reads", () => {
  // `:global p.font-bold`: font-bold is global there. Before, it met the p's font-bold (0,1,1, no layer) past Tailwind's.
  writeFileSync(file("Glob.module.css"), ":global p.font-bold {\n  font-weight: 900;\n}\n");
  const globbed = verify(context, {
    file: file("Globbed.tsx"),
    oldSource: `import glob from "./Glob.module.css";\nexport const a = <p className="font-bold">x</p>;\n`,
    newSource: `import glob from "./Glob.module.css";\nimport styles from "./Globbed.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`,
    moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(globbed.differences.some((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700"), JSON.stringify(globbed));
  // A sheet the Module imports: its .lead is the Module's where a bundler inlines that sheet, and its own where one scopes
  // it on its own. Both are compared: under the second, `p:not(.lead)` lands on the p that reads host.lead, losing to
  // mb-4 before and beating the Module's .c0 (a layer down) after.
  writeFileSync(file("HostPart.css"), "@layer components {\n  p:not(.lead) {\n    margin-bottom: 0;\n  }\n}\n");
  writeFileSync(file("Host.module.css"), '@import "./HostPart.css";\n.lead {\n  font-style: normal;\n}\n');
  const layered = { ...context, config: { ...context.config, layers: [{ match: /Hosted/, layer: "components" }] } };
  const hosted = verify(layered, {
    file: file("Hosted.tsx"),
    oldSource: `import { cn } from "./cn";\nimport host from "./Host.module.css";\nexport const a = <p className={cn(host.lead, "mb-4")}>x</p>;\n`,
    newSource: `import { cn } from "./cn";\nimport host from "./Host.module.css";\nimport styles from "./Hosted.module.css";\nexport const a = <p className={cn(host.lead, styles.c0)}>x</p>;\n`,
    moduleCss: ["@layer components {\n  .c0 {\n    margin-bottom: 1rem;\n  }\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(hosted.differences.some((row) => row.prop === "margin-bottom" && row.before === "16px" && row.after === "0"), JSON.stringify(hosted));
  // A rule a Module's class reaches by, from the sheet it imports: `.wrap > p` wins on both sides inlined; scoped on its
  // own, the parent's rules for the p differ (2rem before, 3rem after). Said at the parent's site, which compares them.
  writeFileSync(file("HostReach.css"), ".wrap > p {\n  margin-bottom: 0;\n}\n");
  writeFileSync(file("HostReach.module.css"), '@import "./HostReach.css";\n.wrap {\n  display: block;\n}\n');
  const scoped = /^where a bundler scopes a sheet a Module imports on its own, .*\(margin-bottom/;
  const reached = verify(context, {
    file: file("Reached.tsx"),
    oldSource: `import { cn } from "./cn";\nimport host from "./HostReach.module.css";\nexport const a = <div className={cn(host.wrap, "[&>p]:mb-8")}><p>x</p></div>;\n`,
    newSource: `import { cn } from "./cn";\nimport host from "./HostReach.module.css";\nimport styles from "./Reached.module.css";\nexport const a = <div className={cn(host.wrap, styles.c0)}><p>x</p></div>;\n`,
    moduleCss: ["@layer components {\n  .c0 > p {\n    margin-bottom: 3rem;\n  }\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(reached.unproved.some((row) => row.line === 3 && scoped.test(row.reason)), JSON.stringify(reached.unproved));
  // Where the p has rules of its own too, they meet the parent's on it, and both readings are compared there as well.
  const met = verify(context, {
    file: file("Met.tsx"),
    oldSource: `import { cn } from "./cn";\nimport host from "./HostReach.module.css";\nexport const a = <div className={cn(host.wrap, "[&>p]:mb-8")}><p className="mb-2">x</p></div>;\n`,
    newSource: `import { cn } from "./cn";\nimport host from "./HostReach.module.css";\nimport styles from "./Met.module.css";\nexport const a = <div className={cn(host.wrap, styles.c0)}><p className={styles.c1}>x</p></div>;\n`,
    moduleCss: ["@layer components {\n  .c0 > p {\n    margin-bottom: 3rem;\n  }\n  .c1 {\n    margin-bottom: 0.5rem;\n  }\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(met.unproved.some((row) => /^<p L3>: where a bundler scopes a sheet a Module imports on its own/.test(row.reason)), JSON.stringify(met.unproved));
  // The rule as written stays the rule's selector; how the proof matches it is apart.
  const [globalRule] = readModule(":global p.font-bold {\n  font-weight: 900;\n}\n", { file: file("Glob.module.css"), root }).elementRules!;
  assert.deepEqual([globalRule!.selector, globalRule!.matched], [":global p.font-bold", "p.font-bold"]);
});

test("a rule that tests the class attribute is said at each converted site where it may land, on its element or one around it", async () => {
  const above = await contextOn("test/.element-rules-above.tmp.css");
  const said = (source: string, name: string, selector: string, line = 1) => attributeRows(convert(source, name, above).check(), selector, line).length > 0;
  // A spread after the className may pass one (`className: undefined` leaves none): the a may or may not have a class.
  assert.ok(said(`export const a = (rest: object) => <div className="text-sm"><a href="#" className="tracking-wide" {...rest}>x</a></div>;\n`, "Passing.tsx", `:where([class^="text-"] > a:not([class]))`));
  // On the element: a prop may join the class attribute on both sides.
  assert.ok(said(`import { cn } from "./cn";\nexport const a = ({ className }: { className?: string }) => <p className={cn("text-sm", className)}>x</p>;\n`, "Prefixed.tsx", `p[class^="text-"]`, 2));
  // On an element the conversion leaves alone, under one it converts.
  assert.ok(said(`export const a = <div className="text-sm"><p>x</p></div>;\n`, "Under.tsx", `[class^="text-"] > p`));
  assert.ok(said(`export const a = <div className="text-sm"><p>x</p></div>;\n`, "Bodied.tsx", `body:has([class^="text-"]) p`));
  // On an element above one it converts, through `:has()`, in a `:not()` too.
  assert.ok(said(`export const a = <div><p className="text-sm">x</p></div>;\n`, "Holding.tsx", `div:has(> [class^="text-"])`));
  assert.ok(said(`export const a = <div><p className="text-sm">x</p></div>;\n`, "Lacking.tsx", `div:not(:has(> [class^="text-"]))`));
  // Past a sibling.
  assert.ok(said(`export const a = <div className="text-sm"><b>x</b><a href="#">y</a></div>;\n`, "Beside.tsx", `[class^="text-"] > b + a`));
  // A rule a site's own classes reach by, testing the class attribute on the way: said at the converted site there.
  writeFileSync(file("Hop.module.css"), '.x > [class^="text-"] > a {\n  text-decoration-line: underline;\n}\n');
  const hop = verify(context, {
    file: file("Hopped.tsx"),
    oldSource: `import hop from "./Hop.module.css";\nexport const a = <div className={hop.x}><p className="text-sm"><a href="#">x</a></p></div>;\n`,
    newSource: `import hop from "./Hop.module.css";\nimport styles from "./Hopped.module.css";\nexport const a = <div className={hop.x}><p className={styles.c0}><a href="#">x</a></p></div>;\n`,
    moduleCss: [".c0 {\n  font-size: var(--text-sm);\n  line-height: var(--tw-leading, var(--text-sm--line-height));\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(hop.unproved.some((row) => row.line === 2 && /tests the class attribute/.test(row.reason)), JSON.stringify(hop.unproved));
  // A rule that names a class and tests the class attribute, on an element the conversion leaves alone.
  assert.ok(said(`export const a = <div className="text-sm"><h2 className="card-title">x</h2></div>;\n`, "Titled.tsx", `[class^="text-"] .card-title`));
  // The page around the file, for a rule with `:has()`: the caller's div, a p elsewhere.
  assert.ok(said(`export const a = <p className="text-sm">x</p>;\n`, "Encircled.tsx", `div:has(> [class^="text-"])`));
  assert.ok(said(`export const a = <span className="text-sm">x</span>;\n`, "Elsewhere.tsx", `body:has([class^="text-"]) p`));
  // Escaped, or with a namespace.
  assert.ok(said(`export const a = <p className="text-sm">x</p>;\n`, "Escaped.tsx", `p[cl\\61ss^="text-"]`));
  assert.ok(said(`export const a = <p className="text-sm">x</p>;\n`, "Spaced.tsx", `p[*|class$="-sm"]`));
  // `[class~="w"]` is the class `.w`: not said where the conversion leaves it alone.
  const prose = convert(`export const a = <div className="mt-2"><p>x</p></div>;\n`, "Prose.tsx", above).check();
  assert.ok(!prose.unproved.some((row) => /not-prose/.test(row.reason)), JSON.stringify(prose.unproved));
  // A rule that names no class but tests one on another element, which the conversion changes: said there.
  writeFileSync(file("Rounded.module.css"), "div:has(> :global(.rounded-lg)) {\n  padding: 1rem;\n}\n");
  const rounded = convert(`import r from "./Rounded.module.css";\nexport const a = <div><p className="rounded-lg">x</p></div>;\n`, "Cornered.tsx").check();
  assert.ok(rounded.unproved.some((row) => row.line === 2 && /^`div:has\(> :global\(\.rounded-lg\)\)` tests \.rounded-lg, which the conversion changes here/.test(row.reason)), JSON.stringify(rounded.unproved));
  // A `[class~="w"]` of the site's own, where the conversion changes `w`: said.
  writeFileSync(file("Flexed.module.css"), '.card[class~="flex"] {\n  gap: 1rem;\n}\n');
  const flexed = verify(context, {
    file: file("Flexing.tsx"),
    oldSource: `import { cn } from "./cn";\nimport s from "./Flexed.module.css";\nexport const a = <div className={cn(s.card, "flex")}>x</div>;\n`,
    newSource: `import { cn } from "./cn";\nimport s from "./Flexed.module.css";\nimport styles from "./Flexing.module.css";\nexport const a = <div className={cn(s.card, styles.c0)}>x</div>;\n`,
    moduleCss: [".c0 {\n  display: flex;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(flexed.unproved.some((row) => row.line === 3 && /tests the class attribute/.test(row.reason)), JSON.stringify(flexed.unproved));
  // A `[class~="w"]` of the site's own that tests another element (in `:has()`): said, whatever the site's own words.
  writeFileSync(file("Padded.module.css"), '.card:has(> [class~="font-bold"]) {\n  padding: 2rem;\n}\n');
  const padded = verify(context, {
    file: file("Padding.tsx"),
    oldSource: `import { cn } from "./cn";\nimport s from "./Padded.module.css";\nexport const a = <div className={cn(s.card, "mt-2")}><p className="font-bold">x</p></div>;\n`,
    newSource: `import { cn } from "./cn";\nimport s from "./Padded.module.css";\nimport styles from "./Padding.module.css";\nexport const a = <div className={cn(s.card, styles.c0)}><p className={styles.c1}>x</p></div>;\n`,
    moduleCss: [".c0 {\n  margin-top: calc(var(--spacing) * 2);\n}\n.c1 {\n  font-weight: var(--font-weight-bold);\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(padded.unproved.some((row) => row.line === 3 && /:has\(> \[class~="font-bold"\]\)` tests the class attribute/.test(row.reason)), JSON.stringify(padded.unproved));
  // Parentheses in a quoted value don't move a test in or out: a word with them, and a `)` before the test in `:has()`.
  writeFileSync(file("Sided.module.css"), '.card[class~="w-(--side)"] {\n  padding: 2rem;\n}\n.card:has(> [title=")"][class~="font-bold"]) {\n  margin: 1rem;\n}\n');
  const sided = verify(context, {
    file: file("Siding.tsx"),
    oldSource: `import { cn } from "./cn";\nimport s from "./Sided.module.css";\nexport const a = <div className={cn(s.card, "w-(--side)")}><p title=")" className="font-bold">x</p></div>;\n`,
    newSource: `import { cn } from "./cn";\nimport s from "./Sided.module.css";\nimport styles from "./Siding.module.css";\nexport const a = <div className={cn(s.card, styles.c0)}><p title=")" className={styles.c1}>x</p></div>;\n`,
    moduleCss: [".c0 {\n  width: var(--side);\n}\n.c1 {\n  font-weight: var(--font-weight-bold);\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(sided.unproved.some((row) => row.line === 3 && /w-\(--side\)"\]` tests the class attribute/.test(row.reason)), JSON.stringify(sided.unproved));
  assert.ok(sided.unproved.some((row) => row.line === 3 && /\[class~="font-bold"\]\)` tests the class attribute/.test(row.reason)), JSON.stringify(sided.unproved));
  // An escaped parenthesis in a class name doesn't end the `:has()` it stands in.
  writeFileSync(file("Escaping.module.css"), '.card:has(> .x\\)[class~="font-bold"]:is(.y\\()) {\n  margin: 1rem;\n}\n');
  const escaping = verify(context, {
    file: file("Escaped2.tsx"),
    oldSource: `import { cn } from "./cn";\nimport s from "./Escaping.module.css";\nexport const a = <div className={cn(s.card, "mt-2")}><p className="font-bold">x</p></div>;\n`,
    newSource: `import { cn } from "./cn";\nimport s from "./Escaping.module.css";\nimport styles from "./Escaped2.module.css";\nexport const a = <div className={cn(s.card, styles.c0)}><p className={styles.c1}>x</p></div>;\n`,
    moduleCss: [".c0 {\n  margin-top: calc(var(--spacing) * 2);\n}\n.c1 {\n  font-weight: var(--font-weight-bold);\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(escaping.unproved.some((row) => row.line === 3 && /font-bold"\]:is\(\.y\\\(\)\)` tests the class attribute/.test(row.reason)), JSON.stringify(escaping.unproved));
  // An escape past U+10FFFF is U+FFFD, as a browser reads it, not a crash.
  assert.equal(testsClassAttribute('p[class~="\\110000"]'), false);
  // An escaped word, read as a browser reads it (`\31 0` is `10`), on the element whose classes are known.
  assert.ok(said(`export const a = <p className="10 text-sm">x</p>;\n`, "Tenth.tsx", `p[class~="\\31 0"][class^="text-"]`));
  // A `~` inside `:is()`: an element outside the file.
  assert.ok(said(`export const a = <span className="text-sm">x</span>;\n`, "Followed.tsx", `p:is([class^="text-"] ~ *)`));
  // Control: a rule that can't land there with every class test taken to hold (another tag, nothing around it).
  assert.ok(!said(`export const a = <input className="bg-white" />;\n`, "Alone.tsx", `p[class^="text-"]`));
  // Control: a project with no rule that tests the class attribute gets no such row.
  const plain = await contextOn("test/.element-rules-where.tmp.css");
  const untested = convert(`export const a = (rest: object) => <div className="text-sm"><a href="#" className="font-bold" {...rest}>x</a><p>y</p></div>;\n`, "Untested.tsx", plain).check();
  assert.ok(!untested.unproved.some((row) => /tests the class attribute/.test(row.reason)), JSON.stringify(untested.unproved));
});

test("a rule on the class attribute that may land on a component's root counts there only where it sets what the reaching rule sets", () => {
  writeFileSync(file("links.tsx"), `export const Go = ({ className }: { className?: string }) => <a href="#" className={className} />;\n`);
  const reaches = (source: string, name: string) => convert(source, name).check().unproved.filter((row) => /^reaches <Go>/.test(row.reason));
  // `a:not([class])` sets text-decoration: not what font-bold sets.
  assert.deepEqual(reaches(`import { Go } from "./links";\nexport const a = <nav className="[&>a]:font-bold"><Go /></nav>;\n`, "Bolded.tsx"), []);
  // It sets what underline sets: it may outrank it there.
  assert.ok(reaches(`import { Go } from "./links";\nexport const a = <nav className="[&>a]:underline"><Go /></nav>;\n`, "Lined.tsx").length > 0);
});

test("an attribute selector is read to its own closing bracket, quotes and escapes respected", () => {
  // `[class~="w-[10px]"]` is one state of .card, the class `.w-[10px]`: said where the conversion changes that word.
  writeFileSync(file("Bracketed.module.css"), '.card[class~="w-[10px]"] {\n  padding: 2rem;\n}\n');
  const bracketed = verify(context, {
    file: file("Bracketing.tsx"),
    oldSource: `import { cn } from "./cn";\nimport s from "./Bracketed.module.css";\nexport const a = <div className={cn(s.card, "w-[10px]")}>x</div>;\n`,
    newSource: `import { cn } from "./cn";\nimport s from "./Bracketed.module.css";\nimport styles from "./Bracketing.module.css";\nexport const a = <div className={cn(s.card, styles.c0)}>x</div>;\n`,
    moduleCss: [".c0 {\n  width: 10px;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(bracketed.unproved.some((row) => row.line === 3 && /^`&\[class~="w-\[10px\]"\]` tests the class attribute/.test(row.reason)), JSON.stringify(bracketed.unproved));
  assert.equal(bracketed.proved, 0);
  // A word with an escaped bracket, written bare, is read whole, and so is what a sheet names that way.
  assert.deepEqual(classAttributeWords(".card[class~=w-\\[10px\\]]"), ["w-[10px]"]);
  assert.ok(readModule("[class~=w-\\[10px\\]] p {\n  margin: 0;\n}\n").mentioned!.has("w-\\[10px\\]"));
  // A quoted `]` doesn't end the brackets: what follows it in the value is no class to mark as the Module's.
  const [quoted] = readModule('[data-x="a].b"] p {\n  margin: 0;\n}\n', { file: file("Quoted.module.css"), root }).elementRules!;
  assert.equal(quoted!.matched, undefined);
  // Nor does an escaped one, in a bare value.
  assert.deepEqual(localClasses("[data-x=a\\].b] .c"), ["c"]);
  // An escaped parenthesis in a global class's name is part of it.
  assert.equal(selectorOf({ states: [":global(.w-\\(--side\\))"], subject: "" }), "&.w-\\(--side\\)");
  // An escaped comma in a class name splits no list: `:not(.a\,b)` holds for a p without that class, always.
  writeFileSync(file("Commas.css"), ":where(p):not(.a\\,b) {\n  font-weight: 900;\n}\n");
  const commas = verify(context, {
    file: file("Comma.tsx"),
    oldSource: `import "./Commas.css";\nexport const a = <p className="font-bold">x</p>;\n`,
    newSource: `import "./Commas.css";\nimport styles from "./Comma.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`,
    moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(commas.differences.some((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700" && row.condition === "(always)"), JSON.stringify(commas));
});

test("a site's own `[class~=…]` written under an ancestor (`.x &[class~=…]`) is its own state: said where the conversion changes the word", () => {
  writeFileSync(file("Nested.module.css"), '.card {\n  .x &[class~="w-(--side)"] {\n    padding: 2rem;\n  }\n}\n');
  const nested = (classes: string, rule: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `import { cn } from "./cn";\nimport s from "./Nested.module.css";\nexport const a = <div className={cn(s.card, "${classes}")}>x</div>;\n`,
      newSource: `import { cn } from "./cn";\nimport s from "./Nested.module.css";\nimport styles from "./${name}.module.css";\nexport const a = <div className={cn(s.card, styles.c0)}>x</div>;\n`,
      moduleCss: [`.c0 {\n  ${rule};\n}\n`],
      oldModuleCss: "",
    });
  const sided = nested("w-(--side)", "width: var(--side)", "Nesting");
  assert.ok(sided.unproved.some((row) => row.line === 3 && /^`\.x &\[class~="w-\(--side\)"\]` tests the class attribute/.test(row.reason)), JSON.stringify(sided.unproved));
  assert.equal(sided.proved, 0);
  // Control: where the conversion leaves the word alone, the state holds alike on both sides, and is compared.
  const padded = nested("p-4", "padding: calc(var(--spacing) * 4)", "Nesting2");
  assert.ok(!padded.unproved.some((row) => /w-\(--side\)/.test(row.reason)), JSON.stringify(padded.unproved));
});

test("a rule that names a class and tests one on another element is said where the conversion changes that one", () => {
  // An unchanged .title under a div whose `flex` converts: neither rule matches it after.
  const proof = (head: string, before: string, after: string, rule: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `${head}export const a = ${before};\n`,
      newSource: `${head}import styles from "./${name}.module.css";\nexport const a = ${after};\n`,
      moduleCss: [`.c0 {\n  ${rule};\n}\n`],
      oldModuleCss: "",
    });
  // An unchanged .title under a div whose `flex` converts: neither rule matches it after.
  writeFileSync(file("Titles.module.css"), '.title {\n  margin: 0;\n}\n[class~="flex"] .title {\n  gap: 1rem;\n}\n:global(.flex) .title {\n  row-gap: 1rem;\n}\n');
  const titled = (classes: string, rule: string, name: string) =>
    proof(`import s from "./Titles.module.css";\n`, `<div className="${classes}"><h2 className={s.title}>x</h2></div>`, `<div className={styles.c0}><h2 className={s.title}>x</h2></div>`, rule, name);
  const flexed = titled("flex", "display: flex", "Wrapping");
  for (const selector of ['[class~="flex"] .title', ":global(.flex) .title"]) {
    assert.ok(flexed.unproved.some((row) => row.line === 2 && row.reason.startsWith(`\`${selector}\` tests .flex, which the conversion changes here`)), `${selector}: ${JSON.stringify(flexed.unproved)}`);
  }
  // Control: where the div's conversion leaves `flex` alone, neither is said.
  const spaced = titled("mt-2", "margin-top: calc(var(--spacing) * 2)", "Wrapping2");
  assert.ok(!spaced.unproved.some((row) => /\.title` tests \.flex/.test(row.reason)), JSON.stringify(spaced.unproved));
  // A class rule's own `:has()` naming a class, said at the child whose conversion changes it.
  writeFileSync(file("Cards.module.css"), ".card {\n  margin: 0;\n}\n.card:has(> :global(.rounded-lg)) {\n  padding: 2rem;\n}\n");
  const carded = (classes: string, rule: string, name: string) =>
    proof(`import s from "./Cards.module.css";\n`, `<div className={s.card}><p className="${classes}">x</p></div>`, `<div className={s.card}><p className={styles.c0}>x</p></div>`, rule, name);
  const rounded = carded("rounded-lg", "border-radius: var(--radius-lg)", "Rimming");
  assert.ok(rounded.unproved.some((row) => row.line === 2 && row.reason.startsWith("`.card:has(> :global(.rounded-lg))` tests .rounded-lg, which the conversion changes here")), JSON.stringify(rounded.unproved));
  // Control: a child whose conversion leaves `rounded-lg` alone.
  const square = carded("mt-2", "margin-top: calc(var(--spacing) * 2)", "Rimming2");
  assert.ok(!square.unproved.some((row) => /tests \.rounded-lg/.test(row.reason)), JSON.stringify(square.unproved));
});

test("a component's root that merges its own words with the caller's keeps or drops one by what the caller passes: a rule testing it is said there", () => {
  // `cn("flex", className)`: tailwind-merge drops the root's flex beside the caller's `block`, and keeps it beside a
  // Module's class, so `:global(.flex) > p` styles the p after and not before, though the site's words show no flex.
  const props = "({ className, children }: { className?: string; children?: unknown })";
  writeFileSync(file("Stack.tsx"), `import { cn } from "./cn";\nexport const Stack = ${props} => <div className={cn("flex", className)}>{children}</div>;\n`);
  writeFileSync(file("Joined.tsx"), `import clsx from "clsx";\nexport const Joined = ${props} => <div className={clsx("flex", className)}>{children}</div>;\n`);
  writeFileSync(file("Stacks.module.css"), ":global(.flex) > p {\n  letter-spacing: 1px;\n}\n");
  const stacked = (component: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `import { ${component} } from "./${component}";\nimport s from "./Stacks.module.css";\nexport const a = <${component} className="block"><p>x</p></${component}>;\n`,
      newSource: `import { ${component} } from "./${component}";\nimport s from "./Stacks.module.css";\nimport styles from "./${name}.module.css";\nexport const a = <${component} className={styles.c0}><p>x</p></${component}>;\n`,
      moduleCss: [".c0 {\n  display: block;\n}\n"],
      oldModuleCss: "",
    });
  const merged = stacked("Stack", "Stacking");
  assert.ok(merged.unproved.some((row) => row.line === 3 && row.reason.startsWith("`:global(.flex) > p` tests .flex, which the conversion changes here")), JSON.stringify(merged.unproved));
  assert.equal(merged.proved, 0);
  // Control: a root that only joins them has flex on both sides.
  const joined = stacked("Joined", "Joining");
  assert.ok(!joined.unproved.some((row) => /tests \.flex/.test(row.reason)), JSON.stringify(joined.unproved));
});

test("a component's root merges the caller's className where it stands in its call: its own word after the caller's wins on both sides, and nothing is said", () => {
  const props = "({ className, children }: { className?: string; children?: unknown })";
  writeFileSync(file("Leading.tsx"), `import { cn } from "./cn";\nexport const Leading = ${props} => <div className={cn("flex", className)}>{children}</div>;\n`);
  writeFileSync(file("Trailing.tsx"), `import { cn } from "./cn";\nexport const Trailing = ${props} => <div className={cn(className, "flex")}>{children}</div>;\n`);
  // A rule on the root's own class in a state (verify's own comparison), and one that reaches its child (reach.ts).
  writeFileSync(file("Orders.module.css"), ".card {\n  margin: 0;\n}\n.card:global(.flex) {\n  gap: 1rem;\n}\n:global(.flex) > p {\n  letter-spacing: 1px;\n}\n");
  const ordered = (component: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `import { cn } from "./cn";\nimport { ${component} } from "./${component}";\nimport s from "./Orders.module.css";\nexport const a = <${component} className={cn(s.card, "block")}><p>x</p></${component}>;\n`,
      newSource: `import { cn } from "./cn";\nimport { ${component} } from "./${component}";\nimport s from "./Orders.module.css";\nimport styles from "./${name}.module.css";\nexport const a = <${component} className={cn(s.card, styles.c0)}><p>x</p></${component}>;\n`,
      moduleCss: [".c0 {\n  display: block;\n}\n"],
      oldModuleCss: "",
    });
  // `cn("flex", className)`: the caller's `block` after the root's flex drops it before; the Module's class keeps it after.
  const leading = ordered("Leading", "Ordering");
  for (const reason of ["`:global(.flex) > p` tests .flex, which the conversion changes here", "`&.flex` tests .flex on the element"]) {
    assert.ok(leading.unproved.some((row) => row.line === 4 && row.reason.startsWith(reason)), `${reason}: ${JSON.stringify(leading.unproved)}`);
  }
  // `cn(className, "flex")`: the root's flex after the caller's words wins beside `block` and beside the Module's class.
  const trailing = ordered("Trailing", "Ordering2");
  assert.ok(!trailing.unproved.some((row) => /tests \.flex/.test(row.reason)), JSON.stringify(trailing.unproved));
});

test("a Module rule's state that is a class it doesn't own is the element's class: said where the conversion adds or drops it", () => {
  writeFileSync(file("Gaps.module.css"), ".card:global(.flex) {\n  gap: 1rem;\n}\n.card:global(.active) {\n  color: red;\n}\n");
  const gapped = (before: string, after: string, rule: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `import { cn } from "./cn";\nimport s from "./Gaps.module.css";\nexport const a = <div className={cn(s.card, ${before})}>x</div>;\n`,
      newSource: `import { cn } from "./cn";\nimport s from "./Gaps.module.css";\nimport styles from "./${name}.module.css";\nexport const a = <div className={cn(s.card, ${after})}>x</div>;\n`,
      moduleCss: [`.c0 {\n  ${rule};\n}\n`],
      oldModuleCss: "",
    });
  // The site's `flex` converts: `.card:global(.flex)` matches before and not after.
  const flexed = gapped(`"flex"`, "styles.c0", "display: flex", "Gapping");
  assert.ok(flexed.unproved.some((row) => row.line === 3 && row.reason.startsWith("`&.flex` tests .flex on the element")), JSON.stringify(flexed.unproved));
  assert.equal(flexed.proved, 0);
  // Control: an `active` the site keeps holds alike on both sides.
  const kept = gapped(`"active", "p-4"`, `"active", styles.c0`, "padding: calc(var(--spacing) * 4)", "Gapping2");
  assert.ok(!kept.unproved.some((row) => /tests \.(?:active|flex) on the element/.test(row.reason)), JSON.stringify(kept.unproved));
});

test("a rule said at a site for two reasons, by the site's own comparison and by what reaches it, is one row there", () => {
  writeFileSync(file("Ancestor.module.css"), '.card {\n  .x &[class^="text-"] {\n    padding: 2rem;\n  }\n}\n');
  const report = verify(context, {
    file: file("Ancestry.tsx"),
    oldSource: `import { cn } from "./cn";\nimport s from "./Ancestor.module.css";\nexport const a = <div className={cn(s.card, "text-sm")}>x</div>;\n`,
    newSource: `import { cn } from "./cn";\nimport s from "./Ancestor.module.css";\nimport styles from "./Ancestry.module.css";\nexport const a = <div className={cn(s.card, styles.c0)}>x</div>;\n`,
    moduleCss: [".c0 {\n  font-size: var(--text-sm);\n  line-height: var(--tw-leading, var(--text-sm--line-height));\n}\n"],
    oldModuleCss: "",
  });
  const rows = report.unproved.filter((row) => row.line === 3 && /tests the class attribute/.test(row.reason));
  assert.equal(rows.length, 1, JSON.stringify(report.unproved));
  assert.match(rows[0]!.reason, /^`\.x &\[class\^="text-"\]` tests the class attribute/);
});

test("a site that merges what's passed in with its own words keeps or drops a passed word by them: a rule testing it is said there", () => {
  writeFileSync(file("Forwards.module.css"), ":global(.flex) > p {\n  letter-spacing: 1px;\n}\n");
  const head = `import { cn } from "./cn";\nimport clsx from "clsx";\nimport s from "./Forwards.module.css";\n`;
  const props = "({ className }: { className?: string })";
  const passing = (join: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `${head}export const A = ${props} => <div className={${join}(className, "block")}><p>x</p></div>;\n`,
      newSource: `${head}import styles from "./${name}.module.css";\nexport const A = ${props} => <div className={${join}(className, styles.c0)}><p>x</p></div>;\n`,
      moduleCss: [".c0 {\n  display: block;\n}\n"],
      oldModuleCss: "",
    });
  // `cn(className, "block")` drops a passed `flex` before, and keeps it beside the Module's class after.
  const merged = passing("cn", "Forwarding");
  assert.ok(merged.unproved.some((row) => row.line === 4 && row.reason.startsWith("`:global(.flex) > p` tests .flex, which the conversion changes here")), JSON.stringify(merged.unproved));
  // Control: a join keeps what's passed on both sides.
  const joined = passing("clsx", "Forwarding2");
  assert.ok(!joined.unproved.some((row) => /tests \.flex/.test(row.reason)), JSON.stringify(joined.unproved));
});

test("a word passed in after a site's own words is merged where it stands: it wins on both sides, and nothing is said", () => {
  writeFileSync(file("Afters.module.css"), ":global(.flex) > p {\n  letter-spacing: 1px;\n}\n");
  const head = `import { cn } from "./cn";\nimport s from "./Afters.module.css";\n`;
  const props = "({ className }: { className?: string })";
  // `cn("block", className)` keeps a passed `flex`, which comes after `block`, as `cn(styles.c0, className)` does.
  const report = verify(context, {
    file: file("Aftering.tsx"),
    oldSource: `${head}export const A = ${props} => <div className={cn("block", className)}><p>x</p></div>;\n`,
    newSource: `${head}import styles from "./Aftering.module.css";\nexport const A = ${props} => <div className={cn(styles.c0, className)}><p>x</p></div>;\n`,
    moduleCss: [".c0 {\n  display: block;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(!report.unproved.some((row) => /tests \.flex/.test(row.reason)), JSON.stringify(report.unproved));
});

test("a site's own rule that tests a class passed in after its words reads it where it stands in the call", () => {
  writeFileSync(file("Gaps2.module.css"), ".card:global(.flex) {\n  gap: 1rem;\n}\n");
  const head = `import { cn } from "./cn";\nimport s from "./Gaps2.module.css";\n`;
  const props = "({ className }: { className?: string })";
  const gapped = (before: string, after: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `${head}export const A = ${props} => <div className={cn(${before})}>x</div>;\n`,
      newSource: `${head}import styles from "./${name}.module.css";\nexport const A = ${props} => <div className={cn(${after})}>x</div>;\n`,
      moduleCss: [".c0 {\n  display: block;\n}\n"],
      oldModuleCss: "",
    });
  // A passed `flex` after `block` wins before, and beside the Module's class after: `.card:global(.flex)` holds alike.
  const after = gapped(`s.card, "block", className`, "s.card, styles.c0, className", "Gapping3");
  assert.ok(!after.unproved.some((row) => /tests \.flex on the element/.test(row.reason)), JSON.stringify(after.unproved));
  // Control: before `block`, it's dropped before and kept after: said.
  const first = gapped(`s.card, className, "block"`, "s.card, className, styles.c0", "Gapping4");
  assert.ok(first.unproved.some((row) => row.line === 3 && row.reason.startsWith("`&.flex` tests .flex on the element")), JSON.stringify(first.unproved));
});

test("an escaped bracket in a class name is the name's: the classes after it are still read", () => {
  // `.w-\[10px\]` holds an escaped bracket; `.rounded-lg` after it is still a class the rule tests on the p.
  writeFileSync(file("Escapes.css"), "div:has(> .w-\\[10px\\] .rounded-lg[data-a]) {\n  padding: 1rem;\n}\n");
  const report = verify(context, {
    file: file("Escaping2.tsx"),
    oldSource: `import "./Escapes.css";\nexport const a = <div><p className="rounded-lg">x</p></div>;\n`,
    newSource: `import "./Escapes.css";\nimport styles from "./Escaping2.module.css";\nexport const a = <div><p className={styles.c0}>x</p></div>;\n`,
    moduleCss: [".c0 {\n  border-radius: var(--radius-lg);\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(
    report.unproved.some((row) => row.line === 2 && row.reason.startsWith("`div:has(> .w-\\[10px\\] .rounded-lg[data-a])` tests .rounded-lg, which the conversion changes here")),
    JSON.stringify(report.unproved),
  );
  assert.deepEqual(localClasses(".w-\\[10px\\] .lead[data-a]"), ["w-\\[10px\\]", "lead"]);
  // An escaped bracket in an id doesn't open an attribute selector: the Module's class after it is marked.
  assert.match(matchedIn(file("Ids.module.css"), "#a\\[1\\] .card"), / \.card\\@m\d+$/);
});

test("a plain sheet's rule for a class is that class's own, not a state of the element it tests", () => {
  writeFileSync(file("Hiding.css"), ".hidden {\n  color: red;\n}\n");
  const report = verify(context, {
    file: file("Hidden.tsx"),
    oldSource: `import "./Hiding.css";\nexport const a = <p className="hidden">x</p>;\n`,
    newSource: `import "./Hiding.css";\nimport styles from "./Hidden.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`,
    moduleCss: [".c0 {\n  display: none;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(!report.unproved.some((row) => /tests \.hidden on the element/.test(row.reason)), JSON.stringify(report.unproved));
});

test("`*|class` is the class attribute, and `:nth-child(… of S)` holds S on the element and tests it on its siblings", () => {
  assert.deepEqual(classAttributeWords('.card[*|class~="flex"]'), ["flex"]);
  assert.deepEqual(classAttributeWords('[|class~="flex"] .x'), ["flex"]);
  assert.deepEqual(ownClasses("&:nth-child(odd of .flex)"), ["flex"]);
  // S counts the siblings that match it too, so each of its classes is one another element may carry.
  assert.deepEqual(aroundWords("&:nth-child(odd of .x .flex)").sort(), ["flex", "x"]);
  assert.deepEqual(aroundWords("&:nth-last-child(2 of :not(.hidden))"), ["hidden"]);
});

/**
 * How a selector in a list is read on a p whose `font-bold` converts, by a sheet's `p:where(<selector>)` that beats the
 * utility and loses to the Module: true where the change is said always, "open" where it's said under the selector, false
 * where the rule is read as never holding there, and nothing is said. `@` stands for the p's className.
 */
const heldOn = (name: string) => {
  let n = 0;
  return (selector: string, markup: string): boolean | "open" => {
    const own = `${name}${n++}`;
    writeFileSync(file(`${own}.css`), `p:where(${selector}) {\n  font-weight: 900;\n}\n`);
    const source = (head: string, className: string) =>
      `import { cloneElement } from "react";\nimport { cn } from "./cn";\nimport clsx from "clsx";\nimport { Title, Box } from "./parts";\nimport "./${own}.css";\n${head}export const A = (on: boolean, children: unknown, rows: string[], className: string, rest: object) => ${markup.replace("@", className)};\n`;
    const report = verify(context, {
      file: file(`${own}.tsx`),
      oldSource: source("", `className="font-bold"`),
      newSource: source(`import styles from "./${own}.module.css";\n`, "className={styles.c0}"),
      moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
      oldModuleCss: "",
    });
    const rows = report.differences.filter((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700");
    if (rows.length === 0) return false;
    return rows.some((row) => row.condition === "(always)") ? true : "open";
  };
};

test("a complex selector in a list: its last compound is the element's own, and an ancestor is read where the file shows it", () => {
  const held = heldOn("Ancestors");
  const rows: [string, string, boolean | "open"][] = [
    // The last compound isn't a p: never, whatever is around it.
    ["thead th", "<article><p @>x</p></article>", false],
    ["article code, h2 + ul", "<article><p @>x</p></article>", false],
    // An ancestor the file shows, a parent or further up; a parent that isn't the one named.
    ["article *", "<article><section><p @>x</p></section></article>", true],
    ["article > section p", "<article><section><p @>x</p></section></article>", true],
    ["figure > *", "<figure><p @>x</p></figure>", true],
    ["figure > *", "<article><p @>x</p></article>", false],
    ["figure > *", "<article>{rows.map((row) => <p key={row} @>x</p>)}</article>", false],
    // One the file doesn't show may be past its root, or in a component between.
    ["figure p", "<article><p @>x</p></article>", "open"],
    ["figure > *", "<Box><p @>x</p></Box>", "open"],
    ["figure > *", "<p @>x</p>", "open"],
    // A script may give the page's body a class or an attribute.
    ['[class~="night"] > *', "<body><p @>x</p></body>", "open"],
    // An ancestor's classes: a word it's sure to have, one it hasn't, one a prop may bring, one its merging may drop.
    ['[class~="quiet"] *', '<div className="quiet"><p @>x</p></div>', true],
    ['[class~="quiet"] > *', '<div className="loud"><p @>x</p></div>', false],
    ['[class~="quiet"] > *', "<div className={clsx('loud', className)}><p @>x</p></div>", "open"],
    ['[class~="flex"] > *', '<div className={cn("flex", className)}><p @>x</p></div>', "open"],
    ['[class~="flex"] > *', '<div className={clsx("flex", className)}><p @>x</p></div>', true],
    ['[class~="flex"] > *', '<div className="flex" {...rest}><p @>x</p></div>', "open"],
  ];
  for (const [selector, markup, expected] of rows) assert.equal(held(selector, markup), expected, `${selector} on ${markup}`);
});

test("a complex selector in a list: a sibling is read where the file shows what's before the element", () => {
  const held = heldOn("Siblings");
  const rows: [string, string, boolean | "open"][] = [
    ["h2 + *", "<article><h2>t</h2><p @>x</p></article>", true],
    // Text isn't a sibling.
    ["h2 + *", "<article><h2>t</h2> then <p @>x</p></article>", true],
    ["h2 + *", "<article><h2>t</h2><hr /><p @>x</p></article>", false],
    ["h2 ~ *", "<article><h2>t</h2><hr /><p @>x</p></article>", true],
    ["h2 ~ *", "<article><hr /><p @>x</p><h2>t</h2></article>", false],
    ["h2 + *", "<article><p @>x</p></article>", false],
    // One that may not render, a component, what a caller passes, a list, and what's beside the file's root.
    ["h2 + *", "<article>{on && <h2>t</h2>}<p @>x</p></article>", "open"],
    ["h2 + *", "<article><h2>t</h2>{on && <hr />}<p @>x</p></article>", "open"],
    ["h2 + *", "<article><Title /><p @>x</p></article>", "open"],
    ["h2 ~ *", "<article>{children}<hr /><p @>x</p></article>", "open"],
    ["p + *", "<article>{rows.map((row) => <p key={row} @>x</p>)}</article>", "open"],
    ["h2 + *", "<><h2>t</h2><p @>x</p></>", "open"],
  ];
  for (const [selector, markup, expected] of rows) assert.equal(held(selector, markup), expected, `${selector} on ${markup}`);
});

test("a complex selector in a list: a sibling's classes are read as the file writes them, and any other attribute is open", () => {
  const held = heldOn("Written");
  const beside = (attributes: string) => `<article><hr ${attributes} /><p @>x</p></article>`;
  const rows: [string, string, boolean | "open"][] = [
    // The browser, React or a script may set any attribute, over what the file writes or where it writes none.
    ['[data-state="open"] > *', '<section data-state="open"><p @>x</p></section>', "open"],
    ['[data-state="open"] > *', '<section data-state="shut"><p @>x</p></section>', "open"],
    ["#top > *", '<section id="top"><p @>x</p></section>', "open"],
    ["section:not([hidden]) > *", "<section><p @>x</p></section>", "open"],
    ['[data-state="open"] > *', "<section data-state={className}><p @>x</p></section>", "open"],
    ['[data-state="open"] > *', "<section {...rest}><p @>x</p></section>", "open"],
    ['[class~="quiet"] + *', beside('className="quiet"'), true],
    ['[class~="quiet"] + *', beside('className="loud"'), false],
    ['[class~="quiet"] + *', beside('className={clsx("loud", className)}'), "open"],
    ['[class~="quiet"] + *', beside('className={on ? "quiet" : "loud"}'), "open"],
    ['[class~="quiet"] ~ *', '<article><hr className="quiet" /><hr /><p @>x</p></article>', true],
    ['[data-tone="low"] + *', beside('data-tone="low"'), "open"],
    ['[data-tone="low"] + *', beside(""), "open"],
    ['[data-tone="low"] + *', beside("{...rest}"), "open"],
  ];
  const wrong = rows.map(([selector, markup, expected]) => ({ selector, markup, expected, given: held(selector, markup) })).filter((row) => row.given !== row.expected);
  assert.deepEqual(wrong, []);
});

test("an element a component or a call may wrap has whatever attributes and classes that gives it: each is open", () => {
  const held = heldOn("Wrapped");
  const inside = "<div><p @>x</p></div>";
  const rows: [string, string, boolean | "open"][] = [
    // A slot hands its child its own attributes and classes (`asChild`): straight in it, or through what it's written in.
    ['[data-state="open"] > *', `<Box asChild>${inside}</Box>`, "open"],
    ['[class~="active"] > *', `<Box className="active">${inside}</Box>`, "open"],
    ['[data-state="open"] > *', `<Box><>{on && ${inside}}</></Box>`, "open"],
    ['[data-state="open"] > *', "<Box>{rows.map((row) => <div key={row}><p @>x</p></div>)}</Box>", "open"],
    ['[data-state="open"] > *', `<Box>{() => ${inside}}</Box>`, "open"],
    ['[data-state="open"] > *', `<Box trigger={${inside}} />`, "open"],
    ['[data-state="open"] > *', `{ const held = ${inside}; return <Box>{held}</Box>; }`, "open"],
    ['[data-state="open"] > *', `{ const held = () => ${inside}; return <Box>{held()}</Box>; }`, "open"],
    ['[data-state="open"] > *', `cloneElement(${inside}, { "data-state": "open" })`, "open"],
    // What the element writes itself, the wrapper may write over.
    ['[data-state="open"] > *', '<Box><div data-state="shut"><p @>x</p></div></Box>', "open"],
    ['[data-state="shut"] > *', '<Box><div data-state="shut"><p @>x</p></div></Box>', "open"],
    ['[class~="quiet"] > *', '<Box><div className="quiet"><p @>x</p></div></Box>', "open"],
    // It may put more beside the children the element was written with, or something around them; its tag stays.
    ["h2 + *", `<Box>${inside}</Box>`, "open"],
    ["div > *", `<Box>${inside}</Box>`, "open"],
    ["div > :first-child", "<Box><div><hr /><p @>x</p></div></Box>", "open"],
    ["div *", `<Box>${inside}</Box>`, true],
    // The element itself, in a selector with an element around it.
    ['article [data-state="open"]', "<article><Box><p @>x</p></Box></article>", "open"],
    // Controls: an element further in, one in a tag, and a component's root, which is handed only what it takes.
    ['[class~="active"] > *', `<Box><section>${inside}</section></Box>`, false],
    ['[class~="active"] > *', `<article>${inside}</article>`, false],
    ['[class~="active"] > *', `{ const Row = () => ${inside}; return <Box><Row /></Box>; }`, false],
    ['[class~="active"] > *', `{ const Row = () => ${inside}; const Fast = memo(Row); return <Box><Fast /></Box>; }`, false],
    // A component's name read as a value may be called, and what it returns handed on.
    ['[class~="active"] > *', `{ const Row = () => ${inside}; return <Box>{rows.map(Row)}</Box>; }`, "open"],
    ['[class~="active"] > *', `{ const Row = () => ${inside}; return <Box render={Row} />; }`, "open"],
    ['[class~="active"] > *', `{ const Row = () => ${inside}; const parts = { Row }; return <Box {...parts} />; }`, "open"],
    // A custom element gives itself classes, and what it holds others beside it.
    ['[class~="active"] > *', "<my-panel><p @>x</p></my-panel>", "open"],
    ['[class~="active"] > *', '<div is="my-panel"><p @>x</p></div>', "open"],
    ["my-panel > *", "<my-panel><p @>x</p></my-panel>", "open"],
    ["h2 + *", "<my-panel><p @>x</p></my-panel>", "open"],
    ["my-panel *", "<my-panel><p @>x</p></my-panel>", true],
  ];
  const wrong = rows.map(([selector, markup, expected]) => ({ selector, markup, expected, given: held(selector, markup) })).filter((row) => row.given !== row.expected);
  assert.deepEqual(wrong, []);
});

test("a rule on what sits in an open trigger is said where the trigger's child is a tag of the page's own", () => {
  writeFileSync(file("Menu.css"), `span:where([data-state="open"] > *) {\n  font-weight: 900;\n}\n`);
  const source = (head: string, className: string) =>
    `import { DropdownMenuTrigger } from "@example/menu";\nimport "./Menu.css";\n${head}export function Menu() {\n  return (\n    <DropdownMenuTrigger asChild>\n      <button>\n        <span ${className}>Menu</span>\n      </button>\n    </DropdownMenuTrigger>\n  );\n}\n`;
  const report = verify(context, {
    file: file("Menu.tsx"),
    oldSource: source("", `className="font-bold"`),
    newSource: source(`import styles from "./Menu.module.css";\n`, "className={styles.c0}"),
    moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(
    report.differences.some((row) => row.prop === "font-weight" && row.before === "900" && row.after === "700" && /data-state="open"/.test(row.condition)),
    JSON.stringify(report),
  );
});

test("a rule in a list on an element around another is said where the browser or React sets what it tests", () => {
  /** What verify says of a file whose one class site converts, beside a sheet of the project's. */
  const changes = (name: string, sheet: string, markup: string, utility: string, css: string, prop: string) => {
    writeFileSync(file(`${name}.css`), sheet);
    const source = (head: string, className: string) =>
      `import { save } from "./save";\nimport "./${name}.css";\n${head}export function ${name}() {\n  return ${markup.replace("@", className)};\n}\n`;
    const report = verify(context, {
      file: file(`${name}.tsx`),
      oldSource: source("", `className="${utility}"`),
      newSource: source(`import styles from "./${name}.module.css";\n`, "className={styles.c0}"),
      moduleCss: [`.c0 {\n  ${css}\n}\n`],
      oldModuleCss: "",
    });
    return report.differences.filter((row) => row.prop === prop && row.theme === "light").map((row) => `${row.before} -> ${row.after}`);
  };
  // The person opens a <details>, a script a <dialog>: neither is written open.
  const heavy = (tag: string) => `${tag}:where([open] > *) {\n  font-weight: 900;\n}\n`;
  assert.deepEqual(changes("Details", heavy("summary"), "<details><summary @>More</summary></details>", "font-bold", "font-weight: 700;", "font-weight"), ["900 -> 700"]);
  assert.deepEqual(changes("Dialog", heavy("h2"), "<dialog><h2 @>Sure?</h2></dialog>", "font-bold", "font-weight: 700;", "font-weight"), ["900 -> 700"]);
  // React writes a bare `aria-hidden` as "true".
  assert.deepEqual(
    changes("Glyph", `svg:where([aria-hidden="true"] > *) {\n  width: 1.5rem;\n}\n`, "<span aria-hidden><svg @ /></span>", "size-4", "width: 1rem;\n  height: 1rem;", "width"),
    ["24px -> 16px"],
  );
  // A script gives the page's root and its body classes (a theme's).
  assert.deepEqual(
    changes("Night", "html:where(.night, main code) {\n  font-weight: 900;\n}\n", "<html @><body><main /></body></html>", "font-bold", "font-weight: 700;", "font-weight"),
    ["900 -> 700"],
  );
  // It writes a hidden input first in a form whose action is a function.
  assert.deepEqual(
    changes("Fields", "label:where(form > * + *) {\n  margin-top: 1rem;\n}\n", "<form action={save}><label @>Name</label></form>", "mt-2", "margin-top: 0.5rem;", "margin-top"),
    ["16px -> 8px"],
  );
});

test("where React or the browser puts more beside an element, or it in something else, its place is open", () => {
  const held = heldOn("Added");
  const cell = "<tr><td><p @>x</p></td></tr>";
  const rows: [string, string, boolean | "open"][] = [
    // A form's hidden inputs come first in it, whatever its action: what's written before an element is still before it.
    ["h2 + *", "<form><p @>x</p></form>", "open"],
    ["h2 ~ *", "<form><hr /><p @>x</p></form>", "open"],
    ["form > :first-child", "<form><p @>x</p></form>", "open"],
    ["form > *", "<form><p @>x</p></form>", true],
    ["h2 + *", "<form><h2>t</h2><p @>x</p></form>", true],
    ["h2 + *", "<form><hr /><p @>x</p></form>", false],
    ["h2 ~ *", "<form><h2>t</h2><hr /><p @>x</p></form>", true],
    // So do a button's with an action of its own; an input's come right after it.
    ["h2 + *", "<button formAction={rest}><p @>x</p></button>", "open"],
    ["h2 + *", '<button type="button"><p @>x</p></button>', false],
    ["input + *", '<div><input type="submit" formAction={rest} /><p @>x</p></div>', "open"],
    ["input ~ *", '<div><input type="submit" formAction={rest} /><p @>x</p></div>', true],
    ["input + *", '<div><input type="text" /><p @>x</p></div>', true],
    // React's server render, the framework and a script put more in the page's body, before what's written there or after.
    ["body > :first-child", "<html><body><p @>x</p></body></html>", "open"],
    ["body > :not(:last-child)", "<html><body><p @>x</p></body></html>", "open"],
    // The page's HTML puts a table's own rows in a tbody.
    ["table > tr > td > *", `<table>${cell}</table>`, "open"],
    ["table td > *", `<table>${cell}</table>`, true],
    ["table > tbody > tr > td > *", `<table><tbody>${cell}</tbody></table>`, true],
    // A select shows its chosen option's content a second time, elsewhere in it, or drops the tags in it.
    ["option > *", "<select><option><p @>x</p></option></select>", "open"],
    ["option *", "<select><option><p @>x</p></option></select>", "open"],
    ["h2 + *", "<select><option><p @>x</p></option></select>", "open"],
  ];
  const wrong = rows.map(([selector, markup, expected]) => ({ selector, markup, expected, given: held(selector, markup) })).filter((row) => row.given !== row.expected);
  assert.deepEqual(wrong, []);
});

test("a tag React moves to the page's head leaves the one before it next to the element", () => {
  const held = heldOn("Hoisted");
  const rows: [string, string, boolean | "open"][] = [
    ...["<title>x</title>", '<meta name="x" />', '<link rel="icon" href="/x.png" />', '<style href="x" precedence="low" />', '<script async src="/x.js" />'].map(
      (moved): [string, string, "open"] => ["h2 + *", `<article><h2>t</h2>${moved}<p @>x</p></article>`, "open"],
    ),
    // One that stays where it's written is the element's own sibling.
    ["title + *", "<article><title>x</title><p @>x</p></article>", "open"],
    ["article > :first-child", "<article><title>x</title><p @>x</p></article>", "open"],
    // Controls: what's before it is no h2, and `~` counts one wherever it is.
    ["h2 + *", "<article><hr /><title>x</title><p @>x</p></article>", false],
    ["h2 ~ *", "<article><h2>t</h2><title>x</title><p @>x</p></article>", true],
  ];
  const wrong = rows.map(([selector, markup, expected]) => ({ selector, markup, expected, given: held(selector, markup) })).filter((row) => row.given !== row.expected);
  assert.deepEqual(wrong, []);
});

test("a list with a complex selector: true where one is, false where each is, else open; an element a const holds is open", () => {
  const held = heldOn("Lists");
  const article = "<article><p @>x</p></article>";
  assert.equal(held("thead th, article p", article), true);
  assert.equal(held("thead th, hr + *", article), false);
  assert.equal(held("thead th, figure p, hr + *", article), "open");
  // `:not()` of each.
  assert.equal(held(":not(article p)", article), false);
  assert.equal(held(":not(:where(thead th, hr + *))", article), true);
  assert.equal(held(":not(:where(thead th, figure p))", article), "open");
  // The element a const holds may be handed to a component too.
  assert.equal(held("article > *", "{ const text = <p @>x</p>; return <article>{text}<Box title={text} /></article>; }"), "open");
  // So may its place be another one there.
  assert.equal(held("article > p:last-child, blockquote > p:last-child", "{ const text = <p @>x</p>; return on ? <Box footer={text} /> : <article>{text}<hr /></article>; }"), "open");
  assert.equal(held("article > p:last-child, blockquote > p:last-child", "<article><p @>x</p><hr /></article>"), false);
});

test("a list settled by the elements around stays a state where the rest of the selector holds only as the JSX writes it", () => {
  type Shown = NonNullable<Parameters<typeof landOn>[1]>["element"];
  const shown = (tag: string, attributes: Record<string, string> = {}) =>
    ({ tag, intrinsic: true, closed: true, attributes: new Map(Object.entries(attributes)), spread: false, first: true, last: true, wrapped: false, shifts: false, inSelect: false }) as unknown as Shown;
  const states = (selector: string) => {
    const [parent, child] = [shown("details", { open: "" }), shown("p")];
    const beside = {
      parentOf: (element: Shown) => (element === child ? parent : undefined),
      kidsOf: (element: Shown) => (element === parent ? [{ element: child, dynamic: false, repeated: false }] : []),
      classesOf: () => ({ words: [], open: false }),
    };
    const landing = landOn(selector, { element: child, exact: true }, { words: [], open: false }, new Map([[child, [parent]]]), beside);
    return landing && landing.states;
  };
  assert.deepEqual(states("details[open] > p:where(details *)"), [":where(details *)"]);
  assert.deepEqual(states("details > p:where(details *)"), []);
  assert.equal(states("details > p:where(figure > *)"), false);
});

test("beside a complex selector in a list, one on the element itself is never read as missing by what the page may change", () => {
  const held = heldOn("Mixed");
  const article = "<article><p @>x</p></article>";
  const rows: [string, string, boolean | "open"][] = [
    ['[aria-hidden="true"], figure > *', "<article><p aria-hidden @>x</p></article>", "open"],
    ["figure > *, [data-open]", article, "open"],
    [":not(:where([data-open], figure > *))", article, "open"],
    // The longer one further in, in either's own list.
    ['[aria-hidden="true"], :not(article *)', "<article><p aria-hidden @>x</p></article>", "open"],
    ['[aria-hidden="true"], :is(:not(:is(article *)))', "<article><p aria-hidden @>x</p></article>", "open"],
    [':not([aria-hidden="true"]):not(figure > *)', "<article><p aria-hidden @>x</p></article>", "open"],
    ["h2, :not(article *)", article, false],
    [":not(h2):not(figure > *)", article, true],
    // Controls: a tag and a class settle it, and one that holds as written still does.
    ["h2, figure > *", article, false],
    ['[class~="loud"], figure > *', article, false],
    ['[data-tone="low"], figure > *', '<article><p data-tone="low" @>x</p></article>', true],
  ];
  const wrong = rows.map(([selector, markup, expected]) => ({ selector, markup, expected, given: held(selector, markup) })).filter((row) => row.given !== row.expected);
  assert.deepEqual(wrong, []);
});

test("a held rule on what follows a heading is compared with the p that follows one, and said nowhere else", () => {
  const holding: typeof context = {
    ...context,
    config: { ...context.config, refuse: (node, sourceFile) => (node.getText(sourceFile).includes("text-red-500") ? "held here" : undefined) },
  };
  const after = (before: string, name: string) =>
    convert(`export const A = () => (\n  <article className="[&_p:where(h2+*)]:mt-0 text-red-500">\n    ${before}\n    <p className="mt-4">x</p>\n  </article>\n);\n`, name, holding).check();
  // The held rule beat the p's own margin (0,1,1 to 0,1,0); the Module's beats it now.
  const heading = after("<h2>t</h2>", "AfterHeading.tsx");
  const rows = heading.differences.filter((row) => row.line === 4 && row.prop === "margin-top" && row.theme === "light");
  assert.deepEqual(rows.map((row) => [row.condition, row.before, row.after]), [["(always)", "0", "16px"]], JSON.stringify(heading));
  // Control: after a rule across the page, the held rule never applies.
  assert.deepEqual(after("<hr />", "AfterRule.tsx").differences, []);
});

test("`[*|class~=\"w\"]` and `[|class~=\"w\"]` land as `.w` does", () => {
  const land = (selector: string, words: string[]) => landOn(selector, undefined, { words, open: false }, new Map());
  for (const selector of ['[*|class~="w"]', '[|class~="w"]', "[*|class~=w]"]) {
    assert.deepEqual(land(selector, ["w"]), land(".w", ["w"]), selector);
    assert.equal(land(selector, ["x"]), false, selector);
  }
});

test("`of` in `:nth-child()` and `:nth-last-child()` is read as a browser reads it: escaped, in capitals, with S right after it", () => {
  for (const argument of ["odd \\6f f .x", "odd \\4f F .x", "odd OF .x", "odd of.x", "2n + 1 /* c */of .x"]) assert.equal(nthOf(argument), ".x", argument);
  for (const argument of ["odd", "2n+1", "odd of-x", "of .x"]) assert.equal(nthOf(argument), undefined, argument);
  assert.deepEqual(aroundWords("&:nth-child(odd \\6f f .x .flex)").sort(), ["flex", "x"]);
  assert.deepEqual(ownClasses("&:nth-last-child(2 \\4f F .flex)"), ["flex"]);
  // S weighs in the selector's specificity however `of` is written.
  assert.equal(specificity(":nth-child(odd \\6f f .x)"), specificity(":nth-child(odd of .x)"));
  assert.equal(specificity(":nth-last-child(odd of.x)"), specificity(":nth-child(odd of .x)"));
});

test("`:nth-child(… of S)` counts the siblings S matches: said where the conversion changes a sibling's word", () => {
  writeFileSync(file("Rows.module.css"), ".row {\n  margin: 0;\n}\n.row:nth-child(odd of :not(:global(.hidden))) {\n  background: red;\n}\n");
  const report = verify(context, {
    file: file("Rows1.tsx"),
    oldSource: `import s from "./Rows.module.css";\nexport const a = (\n  <ul>\n    <li className="hidden">x</li>\n    <li className={s.row}>y</li>\n  </ul>\n);\n`,
    newSource: `import s from "./Rows.module.css";\nimport styles from "./Rows1.module.css";\nexport const a = (\n  <ul>\n    <li className={styles.c0}>x</li>\n    <li className={s.row}>y</li>\n  </ul>\n);\n`,
    moduleCss: [".c0 {\n  display: none;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(report.unproved.some((row) => row.line === 4 && /tests \.hidden, which the conversion changes here/.test(row.reason)), JSON.stringify(report.unproved));
  // A component's root: its siblings are in the caller's file, as with `~`.
  writeFileSync(file("RowsG.css"), ".row:nth-child(odd of :not(.hidden)) {\n  background: red;\n}\n");
  const root = verify(context, {
    file: file("Rows2.tsx"),
    oldSource: `import "./RowsG.css";\nexport const Item = () => <li className="hidden">x</li>;\n`,
    newSource: `import "./RowsG.css";\nimport styles from "./Rows2.module.css";\nexport const Item = () => <li className={styles.c0}>x</li>;\n`,
    moduleCss: [".c0 {\n  display: none;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(root.unproved.some((row) => /tests \.hidden, which the conversion changes here/.test(row.reason)), JSON.stringify(root.unproved));
});

test("an escaped `of` counts the siblings S matches as `of` does: at a component's root, said where the conversion changes the word", () => {
  writeFileSync(file("RowsE.css"), ".row:nth-child(odd \\6f f :not(.hidden)) {\n  background: red;\n}\n");
  const root = verify(context, {
    file: file("Rows3.tsx"),
    oldSource: `import "./RowsE.css";\nexport const Item = () => <li className="hidden">x</li>;\n`,
    newSource: `import "./RowsE.css";\nimport styles from "./Rows3.module.css";\nexport const Item = () => <li className={styles.c0}>x</li>;\n`,
    moduleCss: [".c0 {\n  display: none;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(root.unproved.some((row) => row.line === 2 && /tests \.hidden, which the conversion changes here/.test(row.reason)), JSON.stringify(root.unproved));
});

test("a site's own `[class~=…] &` tests the ancestor, as `:global(.w) &` does: said where the conversion changes the word there", () => {
  writeFileSync(file("Under.module.css"), '.card {\n  margin: 0;\n  [class~="flex"] & {\n    gap: 1rem;\n  }\n}\n');
  const under = (before: string, after: string, rule: string, name: string) =>
    verify(context, {
      file: file(`${name}.tsx`),
      oldSource: `import { cn } from "./cn";\nimport s from "./Under.module.css";\nexport const a = ${before};\n`,
      newSource: `import { cn } from "./cn";\nimport s from "./Under.module.css";\nimport styles from "./${name}.module.css";\nexport const a = ${after};\n`,
      moduleCss: [`.c0 {\n  ${rule};\n}\n`],
      oldModuleCss: "",
    });
  // The card's site converts, the ancestor's word doesn't: compared, as `:global(.flex) &` is.
  const padded = under(`<div className={cn(s.card, "p-4")}>x</div>`, `<div className={cn(s.card, styles.c0)}>x</div>`, "padding: calc(var(--spacing) * 4)", "Under1");
  assert.ok(!padded.unproved.some((row) => /\[class~="flex"\] (?:&|\.card)` tests/.test(row.reason)), JSON.stringify(padded.unproved));
  // The ancestor's `flex` converts: said there.
  const flexed = under(`<div className="flex"><p className={s.card}>x</p></div>`, `<div className={styles.c0}><p className={s.card}>x</p></div>`, "display: flex", "Under2");
  assert.ok(flexed.unproved.some((row) => row.line === 3 && row.reason.startsWith('`[class~="flex"] .card` tests .flex, which the conversion changes here')), JSON.stringify(flexed.unproved));
});

test("a held class string's variant that tests a class on another element is said where the conversion changes that class", () => {
  // The config holds the p's string, its variant with it; the div's classes convert.
  const holding: typeof context = {
    ...context,
    config: { ...context.config, refuse: (node, sourceFile) => (node.getText(sourceFile).includes("text-red-500") ? "held here" : undefined) },
  };
  const held = (outer: string, variant: string, name: string) =>
    convert(`export const a = <div className="${outer}"><p className="${variant}">x</p></div>;\n`, name, holding).check();
  const said = (report: VerifyReport, reason: string) =>
    report.unproved.some((row) => row.line === 1 && row.reason.includes("text-red-500") && row.reason.includes(`\` ${reason}`));
  // The div's `flex` converts: `.flex &` and `[class~=flex] &` match the p before and not after.
  for (const [variant, name] of [["[.flex_&]:text-red-500", "HeldFlex"], ["[[class~=flex]_&]:text-red-500", "HeldFlex2"]] as const) {
    const report = held("flex", variant, `${name}.tsx`);
    assert.ok(said(report, "tests .flex, which the conversion changes here"), `${variant}: ${JSON.stringify(report.unproved)}`);
  }
  // Control: the div's conversion leaves `flex` alone.
  const spaced = held("mt-2", "[.flex_&]:text-red-500", "HeldFlex3.tsx");
  assert.ok(!spaced.unproved.some((row) => /tests \.flex/.test(row.reason)), JSON.stringify(spaced.unproved));
  // One that tests the class attribute on the div, which every conversion rewrites, is said there.
  const prefixed = held("mt-2", "[[class^=mt]_&]:text-red-500", "HeldFlex4.tsx");
  assert.ok(said(prefixed, "tests the class attribute, which the conversion rewrites"), JSON.stringify(prefixed.unproved));
});

test("a held class string's variant that styles past its element is read against the class it tests on another element", () => {
  // The config holds the span's string, its variant with it; the div's classes convert. `.flex & svg` sizes the svg while
  // the div has `flex`: it does before, and not after.
  const holding: typeof context = {
    ...context,
    config: { ...context.config, refuse: (node, sourceFile) => (node.getText(sourceFile).includes("text-red-500") ? "held here" : undefined) },
  };
  const held = (outer: string, name: string) =>
    convert(`export const a = <div className="${outer}"><span className="[.flex_&_svg]:size-4 text-red-500"><svg /></span></div>;\n`, name, holding).check();
  const flexed = held("flex", "HeldPast.tsx");
  assert.ok(
    flexed.unproved.some((row) => row.line === 1 && row.reason.includes("size-4") && row.reason.includes("` tests .flex, which the conversion changes here")),
    JSON.stringify(flexed.unproved),
  );
  // Control: the div's conversion leaves `flex` alone.
  const spaced = held("mt-2", "HeldPast2.tsx");
  assert.ok(!spaced.unproved.some((row) => /tests \.flex/.test(row.reason)), JSON.stringify(spaced.unproved));
  // Control: a held `[&_svg]:size-4` tests no class but its own, which the conversion moves from the span beside it: that
  // span's own comparison reads what reaches its svg, and nothing more is said.
  const beside = convert(
    `export const a = <div><span className="[&_svg]:size-4 text-red-500"><svg /></span><span className="[&_svg]:size-4"><svg /></span></div>;\n`,
    "HeldPast3.tsx",
    holding,
  ).check();
  assert.ok(!beside.unproved.some((row) => /tests \.\[&_svg\]:size-4/.test(row.reason)), JSON.stringify(beside.unproved));
  // `group-[.flex]:`, which Tailwind writes `:is(:where(.group):is(.flex) &)`: a site with it is always held, as it reads a
  // marker. Said where the div's `flex` converts; never for `group`, which the div keeps.
  const grouped = (outer: string, name: string) => convert(`export const a = <div className="${outer}"><p className="group-[.flex]:text-red-500">x</p></div>;\n`, name).check();
  const grouping = grouped("group flex", "HeldGroup.tsx");
  assert.ok(
    grouping.unproved.some((row) => row.line === 1 && row.reason.includes("text-red-500") && row.reason.includes("` tests .flex, which the conversion changes here")),
    JSON.stringify(grouping.unproved),
  );
  assert.ok(!grouping.unproved.some((row) => /tests \.group\b|tests \.flex, \.group/.test(row.reason)), JSON.stringify(grouping.unproved));
  const groupSpaced = grouped("group mt-2", "HeldGroup2.tsx");
  assert.ok(!groupSpaced.unproved.some((row) => /tests \.(?:flex|group)/.test(row.reason)), JSON.stringify(groupSpaced.unproved));
});

test("a held class string's variant that writes `&` twice tests its own class on another element: said where the conversion changes it there", () => {
  const holding: typeof context = {
    ...context,
    config: { ...context.config, refuse: (node, sourceFile) => (node.getText(sourceFile).includes("text-red-500") ? "held here" : undefined) },
  };
  // `& + &` gives the second li its margin while the first has the utility: the first converts, and the held second loses it.
  const report = convert(`export const a = <ul><li className="[&+&]:mt-4">a</li><li className="[&+&]:mt-4 text-red-500">b</li></ul>;\n`, "HeldTwice.tsx", holding).check();
  assert.ok(report.unproved.some((row) => row.line === 1 && row.reason.includes("tests .[&+&]:mt-4, which the conversion changes here")), JSON.stringify(report.unproved));
  // `&` counts where it's the element: not escaped, nor in a quoted value or an attribute selector.
  assert.equal(ampersands("& + &"), 2);
  assert.equal(ampersands("&:has(+ &)"), 2);
  assert.equal(ampersands(".flex & svg"), 1);
  assert.equal(ampersands('& [data-x="a&b"]'), 1);
  assert.equal(ampersands("& [data-x=a&b] .y"), 1);
  assert.equal(ampersands("& .a\\&b"), 1);
  assert.equal(ampersands(":is(:where(.group):is(.flex) &)"), 1);
});

test("a held variant that styles past its element and tests the class attribute is one row at the converted site around it", () => {
  // `[class^=text-] & svg` sizes the svg while the div's class attribute starts with `text-`: it does before, and not after.
  // The rules the span's classes reach the svg by say it at the div; the kept utility's own reading doesn't say it again.
  const holding: typeof context = {
    ...context,
    config: { ...context.config, refuse: (node, sourceFile) => (node.getText(sourceFile).includes("text-red-500") ? "held here" : undefined) },
  };
  const report = convert(
    `export const a = <div className="text-sm"><span className="[[class^=text-]_&_svg]:size-4 text-red-500"><svg /></span></div>;\n`,
    "HeldPastAttribute.tsx",
    holding,
  ).check();
  const rows = report.unproved.filter((row) => row.reason.startsWith("`[class^") && /\bsvg\b/.test(row.reason) && /tests the class attribute/.test(row.reason));
  assert.equal(rows.length, 1, JSON.stringify(report.unproved));
  assert.equal(rows[0]!.line, 1);
  // B's div holds what a caller passes, which may be A's markup: the rule may land under it, where no element that keeps
  // the utility is around. The kept utility's own reading says it there, once.
  const apart = convert(
    `export const A = () => <div><span className="[[class^=text-]_&_svg]:size-4 text-red-500"><svg /></span></div>;\nexport const B = ({ children }: { children?: unknown }) => <div className="text-sm">{children}</div>;\n`,
    "HeldPastAttribute2.tsx",
    holding,
  ).check();
  const away = apart.unproved.filter((row) => row.line === 2 && row.reason.startsWith("`[class^") && row.reason.includes("size-4") && /tests the class attribute/.test(row.reason));
  assert.equal(away.length, 1, JSON.stringify(apart.unproved));
});

test("a held variant that styles an element by a selector this can't follow is said at each converted site around its own", () => {
  const holding: typeof context = {
    ...context,
    config: { ...context.config, refuse: (node, sourceFile) => (node.getText(sourceFile).includes("text-red-500") ? "held here" : undefined) },
  };
  // `:has(>&)` pads the div that holds the span. The div's `p-4` becomes an unlayered Module rule, which beats it: the
  // padding goes from the span's to the div's own, and the rule can't be followed to the div to compare it.
  const report = convert(`export const a = <div className="p-4"><span className="[:has(>&)]:p-2 text-red-500" /></div>;\n`, "HeldUp.tsx", holding).check();
  assert.ok(
    report.unproved.some((row) => row.line === 1 && row.site === '<div> className="p-4"' && row.reason.includes("reach through a selector this can't follow") && /:has\(\s*>\s*&\s*\)/.test(row.reason)),
    JSON.stringify(report.unproved),
  );
  // Control: nothing around the span converts; the p that does is in markup of its own.
  const apart = convert(`export const a = <div><span className="[:has(>&)]:p-2 text-red-500" /></div>;\nexport const b = <p className="p-4">x</p>;\n`, "HeldUp2.tsx", holding).check();
  assert.ok(!apart.unproved.some((row) => /can't follow/.test(row.reason)), JSON.stringify(apart.unproved));
});

test("a held utility's nested rule that writes no `&` styles only what its element holds: nothing is said around it", async () => {
  // The nested `:where(p):not(…)` is a descendant of the prose element, as CSS nesting reads it. Converting the section
  // above it and the aside beside it changes nothing it gives.
  const plain = await contextOn("test/.element-rules-prose.tmp.css");
  const prosed: typeof context = {
    ...plain,
    config: { ...plain.config, refuse: (node, sourceFile) => (node.getText(sourceFile).includes("prose") ? "held here" : undefined) },
  };
  const source = `export const a = (\n  <section className="p-4">\n    <div className="prose">\n      <p>x</p>\n    </div>\n    <aside className="mt-2">y</aside>\n  </section>\n);\n`;
  const { draft, check } = convert(source, "Prosed.tsx", prosed);
  assert.ok(draft.refused.some((row) => row.line === 3 && /held here/.test(row.reason)), JSON.stringify(draft.refused));
  const report = check();
  assert.ok(!report.unproved.some((row) => /can't follow/.test(row.reason)), JSON.stringify(report.unproved));
  // Not held, it converts, its nested rule a descendant's in the Module too.
  const converted = convert(source, "Prosed2.tsx", plain).draft;
  assert.ok(!converted.refused.some((row) => row.line === 3), JSON.stringify(converted.refused));
  assert.match(converted.moduleCss, /:where\(p\):not\(/);
});

test("a site whose Module class has no rule of its own isn't counted as changed", () => {
  // `.list` has only a nested rule; `ul:not([class])` is said at the converted li near the ul, never at the ul.
  writeFileSync(file("Bare.module.css"), ".list {\n  & .item {\n    color: red;\n  }\n}\nul:not([class]) {\n  margin: 0;\n}\n");
  const report = verify(context, {
    file: file("Barely.tsx"),
    oldSource: `import s from "./Bare.module.css";\nexport const a = <ul className={s.list}><li className="p-4">x</li></ul>;\n`,
    newSource: `import s from "./Bare.module.css";\nimport styles from "./Barely.module.css";\nexport const a = <ul className={s.list}><li className={styles.c0}>x</li></ul>;\n`,
    moduleCss: [".c0 {\n  padding: calc(var(--spacing) * 4);\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(report.unproved.some((row) => row.site?.startsWith("<li>") === true && /^`ul:not\(\[class\]\)` tests the class attribute/.test(row.reason)), JSON.stringify(report.unproved));
  assert.ok(!report.unproved.some((row) => row.site === "<ul> className={s.list}"), JSON.stringify(report.unproved));
});

test("Tailwind's reset is the tailwindcss package's own file, and a class named `@md:…` is a class, not a Module's mark", () => {
  // A project folder named tailwindcss holds no reset.
  mkdirSync(file("tailwindcss"), { recursive: true });
  writeFileSync(file("tailwindcss/index.css"), "@layer base {\n  :where(p) {\n    margin-bottom: 1rem;\n  }\n}\n");
  writeFileSync(file("Faux.css"), '@import "./tailwindcss/index.css";\n');
  assert.equal(readStylesheet(file("Faux.css"), root).afterReset, undefined);
  assert.notEqual(readStylesheet(join(root, "test", ".element-rules-nested.tmp.css"), root).afterReset, undefined);
  // `p:not(.\@md\:font-bold)` stays off the p that carries @md:font-bold before, and lands on it after.
  writeFileSync(file("Wide.css"), "p:not(.\\@md\\:font-bold) {\n  font-weight: 900;\n}\n");
  const wide = verify(context, {
    file: file("Wided.tsx"),
    oldSource: `import "./Wide.css";\nexport const a = <p className="@md:font-bold">x</p>;\n`,
    newSource: `import "./Wide.css";\nimport styles from "./Wided.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`,
    moduleCss: [".c0 {\n  @container (width >= 28rem) {\n    font-weight: 700;\n  }\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(wide.differences.some((row) => row.prop === "font-weight" && row.after === "900"), JSON.stringify(wide));
});

test("a plugin's base styles, which no sheet here holds, are one row about the project, open until a person accepts it", () => {
  const plugged = { ...context, config: { ...context.config, stylesheet: "test/.element-rules-plugin.tmp.css" } };
  const proof = (using: typeof plugged) =>
    verify(using, {
      file: file("Plugged.tsx"),
      oldSource: `export const a = <p className="font-bold">x</p>;\n`,
      newSource: `import styles from "./Plugged.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`,
      moduleCss: [".c0 {\n  font-weight: 700;\n}\n"],
      oldModuleCss: "",
    });
  // One row, keyed to the `@plugin` line of the stylesheet; each file's own rows stay as they are.
  const rows = projectUnproved(plugged);
  assert.deepEqual(
    rows.map((row) => [row.file, row.line, row.site]),
    [["test/.element-rules-plugin.tmp.css", 3, `@plugin "@example/forms"`]],
  );
  assert.match(rows[0]!.reason, /a plugin's base styles aren't read here, so each file's proof assumes it adds none/);
  // Each file's report carries it too.
  assert.deepEqual(proof(plugged).project?.map((row) => row.site), [`@plugin "@example/forms"`]);
  provedClean(proof(plugged));
  // Not accepted: it stands open.
  const open = settleProject(plugged.config, ts, rows);
  assert.deepEqual([open.open.length, open.accepted.length], [1, 0]);
  // Accepted with a person's reason: settled, and the file proves as before.
  const accepting = {
    ...plugged,
    config: { ...plugged.config, accept: (request: AcceptRequest) => (request.sites[0] === `@plugin "@example/forms"` ? "forms styles inputs this project doesn't render here" : undefined) },
  };
  const settled = settleProject(accepting.config, ts, projectUnproved(accepting));
  assert.deepEqual([settled.open.length, settled.accepted.map((row) => row.accepted)], [0, ["forms styles inputs this project doesn't render here"]]);
  provedClean(proof(accepting));
});

test("a top-level at-rule this reader doesn't read is kept, through each rule in it that names no class", () => {
  writeFileSync(file("Scoped.module.css"), "@scope (article) {\n  p {\n    line-height: 2;\n  }\n}\n");
  const head = `import scoped from "./Scoped.module.css";\n`;
  const oldSource = `${head}export const a = <p className="leading-tight">x</p>;\n`;
  const newSource = `${head}import styles from "./Within.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`;
  const report = verify(context, { file: file("Within.tsx"), oldSource, newSource, moduleCss: [".c0 {\n  line-height: 1.25;\n}\n"], oldModuleCss: "" });
  assert.ok(report.unproved.some((row) => row.line === 2 && row.reason === "@scope (article) isn't read here, so what `p` gives the element can't be compared"), JSON.stringify(report.unproved));
  assert.equal(report.proved, 0);
});

test("every rule inside such an at-rule is kept, nested in a rule or in another at-rule", () => {
  writeFileSync(
    file("Nests.module.css"),
    "@scope (article) {\n  section {\n    span {\n      font-weight: 900;\n    }\n  }\n}\n@scope (.card) {\n  @media (width >= 40rem) {\n    span {\n      font-weight: 900;\n    }\n  }\n}\n",
  );
  const report = convert(`import nests from "./Nests.module.css";\nexport const a = <span className="font-bold">x</span>;\n`, "Deep.tsx").check();
  const reasons = report.unproved.filter((row) => row.line === 2).map((row) => row.reason);
  assert.ok(reasons.includes("@scope (article) isn't read here, so what `section span` gives the element can't be compared"), JSON.stringify(reasons));
  assert.ok(reasons.includes("@scope (.card) isn't read here, so what `span` gives the element can't be compared"), JSON.stringify(reasons));
  assert.equal(report.proved, 0);
});

test("around or beside the element, a scope's root or a parent that names a class is any element there: the rule is kept", () => {
  writeFileSync(
    file("Rooms.module.css"),
    "@scope (.card) {\n  :scope > span {\n    font-weight: 900;\n  }\n}\n@scope (article) {\n  .lead {\n    span {\n      font-weight: 900;\n    }\n  }\n}\n@scope (.panel) {\n  :is(:scope > span) {\n    font-weight: 900;\n  }\n}\n",
  );
  const report = convert(`import rooms from "./Rooms.module.css";\nexport const a = <span className="font-bold">x</span>;\n`, "Around.tsx").check();
  const reasons = report.unproved.filter((row) => row.line === 2).map((row) => row.reason);
  assert.ok(reasons.includes("@scope (.card) isn't read here, so what `* > span` gives the element can't be compared"), JSON.stringify(reasons));
  assert.ok(reasons.includes("@scope (article) isn't read here, so what `* span` gives the element can't be compared"), JSON.stringify(reasons));
  // Inside a function, `:scope` is an element around the one the function matches, not that element.
  assert.ok(reasons.includes("@scope (.panel) isn't read here, so what `:is(* > span)` gives the element can't be compared"), JSON.stringify(reasons));
  assert.equal(report.proved, 0);
});

test("`:scope` in such an at-rule is the scope's root: `@scope (.card) { :scope { … } }` styles a .card, not every element", () => {
  writeFileSync(file("Scoping.module.css"), "@scope (.card) {\n  :scope {\n    font-weight: 900;\n  }\n}\n");
  provedClean(convert(`import scoping from "./Scoping.module.css";\nexport const a = <span className="font-bold">x</span>;\n`, "Rooted.tsx").check());
});

test("a component beside an element may render nothing: it leaves first and last open", () => {
  const source = `import { Tooltip } from "@example/kit";
export const a = (
  <div>
    <Tooltip />
    <p className="mt-0">x</p>
  </div>
);
`;
  const report = convert(source, "Tipped.tsx").check();
  assert.ok(report.differences.some((row) => row.prop === "margin-top" && row.before === "16px" && row.after === "0" && /first-child/.test(row.condition)), JSON.stringify(report));
});

test("a Module class read through a name destructured from it, or a type assertion, is on the element", () => {
  writeFileSync(file("Pick.module.css"), ".box {\n  margin: 2rem;\n}\n");
  const was = ".box {\n  margin: 2rem;\n}\n";
  const sites = (piece: string) => `import { cn } from "./cn";
import styles from "./Pick.module.css";
const { box } = styles;
export const a = <div className={cn(box, ${piece})} />;
export const b = <p className={cn((styles as Record<string, string>).box, ${piece})} />;
`;
  const report = verify(context, { file: file("Pick.tsx"), oldSource: sites(`"m-4"`), newSource: sites("styles.c0"), moduleCss: [`${was}\n.c0 {\n  margin: 1rem;\n}\n`], oldModuleCss: was });
  // .box beat m-4 before; the Module's later .c0 beats .box after.
  for (const line of [4, 5]) {
    assert.ok(report.differences.some((row) => row.line === line && row.prop === "margin-top" && row.before === "32px" && row.after === "16px"), `${line}: ${JSON.stringify(report)}`);
  }
});

test("a name a parameter of its own hides is the parameter where it's read, not the class destructured from the Module", () => {
  const was = ".box {\n  margin: 2rem;\n}\n";
  writeFileSync(file("Shade.module.css"), was);
  const sites = (piece: string) => `import { cn } from "./cn";
import styles from "./Shade.module.css";
const { box } = styles;
export const a = (box: string) => <div className={cn(box, ${piece})} />;
export const b = <p className={cn(box, ${piece})} />;
`;
  const report = verify(context, { file: file("Shade.tsx"), oldSource: sites(`"m-4"`), newSource: sites("styles.c0"), moduleCss: [`${was}\n.c0 {\n  margin: 1rem;\n}\n`], oldModuleCss: was });
  // Line 5 reads the Module's .box, which beat m-4 before and loses to .c0 after.
  assert.ok(report.differences.some((row) => row.line === 5 && row.prop === "margin-top" && row.before === "32px" && row.after === "16px"), JSON.stringify(report));
  // Line 4's box is whatever the caller passes: no .box there, and m-4 and .c0 say the same.
  assert.ok(!report.differences.some((row) => row.line === 4), JSON.stringify(report.differences));
});

test("a class composed from another sheet ranks where it stands in that sheet, among the rules there that name no class", () => {
  writeFileSync(file("Tone.module.css"), ".base {\n  margin-bottom: 0;\n}\n[data-tone] {\n  margin-bottom: 1rem;\n}\n");
  const oldSource = `export const a = <p data-tone="x" className="mb-0">x</p>;\n`;
  const newSource = `import styles from "./Toned.module.css";\nexport const a = <p data-tone="x" className={styles.c0}>x</p>;\n`;
  const report = verify(context, { file: file("Toned.tsx"), oldSource, newSource, moduleCss: [`.c0 {\n  composes: base from "./Tone.module.css";\n}\n`], oldModuleCss: "" });
  // `[data-tone]` weighs what `.base` does and comes after it in their sheet: it gives the p 16px, as on the page.
  assert.ok(report.differences.some((row) => row.prop === "margin-bottom" && row.before === "0" && row.after === "16px"), JSON.stringify(report));
});

test("a pseudo-element written with one colon weighs as one", () => {
  for (const name of ["first-line", "first-letter", "before", "after"]) assert.equal(specificity(`p:${name}`), specificity(`p::${name}`), name);
});

test("an anonymous layer is its own sheet's: two sheets' never meet, and one sheet's reads alike each time", () => {
  const text = "@layer {\n  .a {\n    color: red;\n  }\n}\n";
  const one = readModule(text, { file: file("One.module.css"), root });
  const two = readModule(text, { file: file("Two.module.css"), root });
  assert.notEqual(one.layers[0], two.layers[0]);
  assert.equal(readModule(text, { file: file("One.module.css"), root }).layers[0], one.layers[0]);
});
