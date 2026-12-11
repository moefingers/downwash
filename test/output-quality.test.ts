// What the translator writes, beyond whether it's equal: one class per element where that's safe,
// shared blocks kept group by group, names checked against the Module's own, held sites that say why,
// and a Module left as it was but for what's added.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { before, test } from "node:test";
import ts from "typescript";
import { emptyTables, readTokens } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate, type TranslateOptions } from "../src/migrate/translate.ts";
import { nameFlags, nameProblems } from "../src/migrate/names.ts";
import { verify } from "../src/migrate/verify.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-quality-"));
// Its own theme file, where the other suite's can't be rewritten under it: ignored with node_modules.
const theme = join("node_modules", ".cache", "downwash-quality", "theme.css");

const THEME = `
@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
@theme inline {
  --color-foreground: var(--foreground);
  --color-primary: var(--primary);
  --color-border: var(--border);
}
@layer base {
  :root { --foreground: hsl(0 0% 10%); --primary: hsl(200 80% 40%); --border: hsl(0 0% 90%); }
  .dark { --foreground: hsl(0 0% 90%); --primary: hsl(200 80% 60%); --border: hsl(0 0% 20%); }
}
`;

const NEW_TOKENS = `
:root { --foreground: hsl(0 0% 10%); --primary: hsl(200 80% 40%); --border: hsl(0 0% 90%); }
.dark { --foreground: hsl(0 0% 90%); --primary: hsl(200 80% 60%); --border: hsl(0 0% 20%); }
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  mkdirSync(join(root, theme, ".."), { recursive: true });
  writeFileSync(join(root, theme), THEME);
  writeFileSync(join(scratch, "tokens.css"), NEW_TOKENS);
  const config: MigrateConfig = {
    root,
    stylesheet: theme,
    tokens: ["css/tokens.css", join(scratch, "tokens.css")],
    refuse: (node, sourceFile, t) => {
      for (let current: ts.Node | undefined = node; current; current = current.parent) {
        if (t.isCallExpression(current) && current.expression.getText(sourceFile) === "secret") return "reads a secret";
      }
      return undefined;
    },
  };
  context = {
    config,
    oracle: await loadOracle({ root, stylesheet: config.stylesheet }),
    typescript: ts,
    tables: readTokens(config.tokens, root),
    oldTables: readTokens([config.stylesheet], root, emptyTables()),
  };
});

/** A folder of its own: who else reads a Module is looked up beside it. */
const folder = () => mkdtempSync(join(scratch, "case-"));

/** A draft and its proof, as a driver runs them: verify reads the file's own Module as it was before the draft. */
function run(dir: string, name: string, source: string, options: TranslateOptions = {}, config: Partial<MigrateConfig> = {}) {
  const at = { ...context, config: { ...context.config, ...config } };
  const draft = translate(at, join(dir, name), source, options);
  const check = (moduleCss = draft.moduleCss) =>
    verify(at, { file: join(dir, name), oldSource: source, newSource: draft.output, moduleCss: [moduleCss], oldModuleCss: draft.moduleBefore });
  return { draft, report: check(), check };
}

function proved(report: ReturnType<typeof verify>) {
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);
}

/** Any syntax error in a file the translator wrote. */
function syntaxErrors(source: string): string[] {
  const result = ts.transpileModule(source, { fileName: "x.tsx", reportDiagnostics: true, compilerOptions: { jsx: ts.JsxEmit.Preserve } });
  return (result.diagnostics ?? []).map((row) => ts.flattenDiagnosticMessageText(row.messageText, "\n"));
}

// 1. One class per element.

const PANEL_CSS = ".panel {\n  overflow: clip;\n}\n";
const PANEL = `import { cn } from "./cn";
import styles from "./Panel.module.css";
export const a = ({ className }: { className?: string }) => (
  <div
    className={cn(
      "flex flex-col gap-2 p-2",
      styles.panel,
      className
    )}
  />
);
export const b = <section className={\`\${styles.panel} flex flex-col gap-2 p-2\`} />;
`;

test("one class per element: a site's new declarations go under the Module class it already carries", () => {
  const dir = folder();
  writeFileSync(join(dir, "Panel.module.css"), PANEL_CSS);
  const layers = { layers: [{ match: /Panel/, layer: "ui" }] };
  const { draft: joined, report: joinedReport } = run(dir, "Panel.tsx", PANEL, { oneClass: true }, layers);
  proved(joinedReport);
  assert.equal(joinedReport.proved, 2);

  // Each element carries the one class: the strings leave, and so does a joiner left with nothing to join.
  assert.match(joined.output, /className=\{cn\(\n\s+styles\.panel,\n\s+className\n\s+\)\}/);
  assert.match(joined.output, /<section className=\{styles\.panel\} \/>/);
  assert.doesNotMatch(joined.output, /styles\.c\d/);
  assert.deepEqual(joined.rules, []);
  assert.deepEqual(joined.joined.map((rule) => [rule.name, rule.uses.map((use) => use.line)]), [["panel", [5, 12]]]);
  // The hand-written rule stays where it was; the new declarations follow, in the file's layer.
  assert.equal(joined.moduleBefore, PANEL_CSS);
  assert.ok(joined.moduleCss.startsWith(PANEL_CSS));
  assert.match(joined.moduleCss.slice(PANEL_CSS.length), /^\n\/\* Translated from [^\n]*\*\/\n@layer ui \{\n {2}\.panel \{\n {4}display: flex;/);

  // Joined, it is the two-class translation with the class renamed, and both prove.
  const { draft: twoClasses, report } = run(dir, "Panel.tsx", PANEL, {}, layers);
  proved(report);
  assert.equal(joined.moduleCss, twoClasses.moduleCss.replace(/\.c0\b/g, ".panel"));
  assert.equal(joined.output, twoClasses.output.replace("styles.c0,\n      ", "").replace("`${styles.panel} ${styles.c0}`", "styles.panel"));
  assert.deepEqual(syntaxErrors(joined.output), []);
});

test("a joined declaration altered is caught, and without the Module as it was nothing joined proves", () => {
  const dir = folder();
  writeFileSync(join(dir, "Panel.module.css"), PANEL_CSS);
  const { draft, report, check } = run(dir, "Panel.tsx", PANEL, { oneClass: true }, { layers: [{ match: /Panel/, layer: "ui" }] });
  proved(report);
  assert.deepEqual(draft.joined.map((rule) => rule.name), ["panel"]);
  // One declaration the join wrote, changed: both sites that carry the class differ there, and only there.
  const tampered = draft.moduleCss.replace("gap: var(--gap-2);", "gap: var(--gap-4);");
  assert.notEqual(tampered, draft.moduleCss);
  const caught = check(tampered);
  assert.deepEqual([...new Set(caught.differences.map((row) => `${row.line} ${row.prop}`))].sort(), ["12 column-gap", "12 row-gap", "5 column-gap", "5 row-gap"]);
  assert.equal(caught.proved, 0);
  // So is one taken out, and one the class had before, changed where the join can't reach it.
  assert.ok(check(draft.moduleCss.replace(/ +flex-direction: column;\n/, "")).differences.some((row) => row.prop === "flex-direction"));
  assert.ok(check(draft.moduleCss.replace("overflow: clip;", "overflow: auto;")).differences.some((row) => row.prop === "overflow-x"));

  // Without it, verify would read .panel from the new text on both sides, and the altered value would prove
  // against itself: each such site is unproved instead, and says what it needs.
  const blind = verify(context, { file: join(dir, "Panel.tsx"), oldSource: PANEL, newSource: draft.output, moduleCss: [tampered] });
  assert.deepEqual(blind.differences, []);
  assert.deepEqual(
    blind.unproved.map((row) => row.line),
    [5, 12],
  );
  assert.match(blind.unproved[0]!.reason, /\.panel is read from the file's own Module, given only as it is now.*oldModuleCss/);
  assert.equal(blind.proved, 0);
});

test("a string also used where no Module class is keeps its rule there, in one selector list with the class it joined", () => {
  const dir = folder();
  writeFileSync(join(dir, "Row.module.css"), ".row {\n  overflow: clip;\n}\n");
  const source = `import { cn } from "./cn";
import styles from "./Row.module.css";
export const a = [<div className={cn("flex gap-2 p-2", styles.row)} />, <li className="flex gap-2 p-2" />];
`;
  const { draft: joined, report } = run(dir, "Row.tsx", source, { oneClass: true });
  proved(report);
  assert.match(joined.output, /<div className=\{styles\.row\} \/>, <li className=\{styles\.c0\} \/>/);
  assert.match(joined.moduleCss, /\n\.c0,\n\.row \{\n {2}display: flex;/);
  assert.deepEqual([joined.rules.map((rule) => [rule.id, rule.uses.length]), joined.joined.map((rule) => [rule.name, rule.uses.length])], [[["c0", 1]], [["row", 1]]]);
  const twoClasses = run(dir, "Row.tsx", source);
  proved(twoClasses.report);
  assert.equal(joined.moduleCss, twoClasses.draft.moduleCss.replace(".c0 {", ".c0,\n.row {"));
});

test("one class per element is off unless asked for", () => {
  const dir = folder();
  writeFileSync(join(dir, "Panel.module.css"), PANEL_CSS);
  const { draft, report } = run(dir, "Panel.tsx", PANEL);
  assert.deepEqual(draft.joined, []);
  assert.match(draft.output, /cn\(\n\s+styles\.c0,\n\s+styles\.panel,/);
  proved(report);
});

test("a class applied only sometimes takes nothing, nor one beside a string applied only sometimes", () => {
  const dir = folder();
  writeFileSync(join(dir, "Panel.module.css"), PANEL_CSS);
  const sometimes = `import { cn } from "./cn";
import styles from "./Panel.module.css";
export const a = (open: boolean) => <div className={cn("flex p-2", open && styles.panel)} />;
`;
  const first = run(dir, "Panel.tsx", sometimes, { oneClass: true });
  assert.deepEqual(first.draft.joined, []);
  assert.match(first.draft.output, /cn\(styles\.c0, open && styles\.panel\)/);
  proved(first.report);

  const besideSometimes = `import { cn } from "./cn";
import styles from "./Panel.module.css";
export const a = (open: boolean) => <div className={cn(styles.panel, open && "flex p-2")} />;
`;
  const second = run(dir, "Panel.tsx", besideSometimes, { oneClass: true });
  assert.deepEqual(second.draft.joined, []);
  assert.match(second.draft.output, /cn\(styles\.panel, open && styles\.c0\)/);
  proved(second.report);
});

test("a class from a shared Module takes nothing, nor one from a Module another file reads too", () => {
  const dir = folder();
  writeFileSync(join(dir, "motion.module.css"), ".pop {\n  opacity: 1;\n}\n");
  writeFileSync(join(dir, "Card.module.css"), ".card {\n  overflow: clip;\n}\n");
  // A class from a shared Module keeps the new one beside it, though the file has a Module of its own.
  const shared = `import { cn } from "./cn";
import motion from "./motion.module.css";
import styles from "./Card.module.css";
export const a = <div className={cn("flex p-2", motion.pop)} />;
`;
  const kept = run(dir, "Card.tsx", shared, { oneClass: true });
  assert.deepEqual(kept.draft.joined, []);
  assert.match(kept.draft.output, /cn\(styles\.c0, motion\.pop\)/);
  proved(kept.report);

  // The file's own class takes its string while only this file reads the Module...
  const own = `import { cn } from "./cn";
import styles from "./Card.module.css";
export const b = <div className={cn("grid p-4", styles.card)} />;
`;
  const { draft: alone, report: aloneReport } = run(dir, "Card.tsx", own, { oneClass: true });
  proved(aloneReport);
  assert.deepEqual(alone.joined.map((rule) => rule.name), ["card"]);
  assert.match(alone.output, /className=\{styles\.card\}/);

  // ...and not once another one does: there, `.card` would gain declarations it never had.
  writeFileSync(join(dir, "CardList.tsx"), `import styles from "./Card.module.css";\nexport const list = <ul className={styles.card} />;\n`);
  const read = run(dir, "Card.tsx", own, { oneClass: true });
  assert.deepEqual(read.draft.joined, []);
  assert.match(read.draft.output, /cn\(styles\.c0, styles\.card\)/);
  proved(read.report);
});

test("a class whose sites would get different declarations takes nothing", () => {
  const dir = folder();
  writeFileSync(join(dir, "Panel.module.css"), PANEL_CSS);
  const differ = `import { cn } from "./cn";
import styles from "./Panel.module.css";
export const a = [<div className={cn("flex p-2", styles.panel)} />, <aside className={cn("grid p-4", styles.panel)} />];
`;
  const { draft, report } = run(dir, "Panel.tsx", differ, { oneClass: true });
  assert.deepEqual(draft.joined, []);
  assert.match(draft.output, /cn\(styles\.c0, styles\.panel\)/);
  assert.match(draft.output, /cn\(styles\.c1, styles\.panel\)/);
  proved(report);
  // So does one read anywhere but a class attribute, where its new declarations would follow it.
  const passed = `import { cn } from "./cn";
import styles from "./Panel.module.css";
export const a = <div className={cn("flex p-2", styles.panel)} data-cls={styles.panel} />;
`;
  const elsewhere = run(dir, "Panel.tsx", passed, { oneClass: true });
  assert.deepEqual(elsewhere.draft.joined, []);
  proved(elsewhere.report);
});

// 2. Shared blocks, group by group.

test("a shared block that doesn't add up is left out alone and reported; the others keep theirs", () => {
  const dir = folder();
  const badge = "flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium";
  const tile = "grid grid-cols-2 gap-4 rounded-xl p-6 shadow-sm text-lg leading-tight";
  const source = `import { cn } from "./cn";
export const a = (on: boolean) => [
  <p className="${badge} text-primary" />,
  <i className={cn("p-4", on && "${badge} text-foreground")} />,
  <b className="${tile} text-primary" />,
  <u className="${tile} text-foreground" />,
];
`;
  const { draft, report } = run(dir, "Badges.tsx", source);
  // The badges' block would put their padding before the i's own p-4, which merging let them override.
  assert.deepEqual(draft.unfactored.map((row) => [row.names, row.line]), [[["c0", "c2"], 4]]);
  assert.match(draft.unfactored[0]!.reason, /line 4/);
  assert.match(draft.moduleCss, /\.c3,\s*\.c4 \{[^}]*display: grid;/);
  assert.doesNotMatch(draft.moduleCss, /\.c0,\s*\.c2/);
  proved(report);

  // Where every block adds up, nothing is reported.
  const fine = run(dir, "Tiles.tsx", `export const a = [<b className="${tile} text-primary" />, <u className="${tile} text-foreground" />];\n`);
  assert.deepEqual(fine.draft.unfactored, []);
  assert.match(fine.draft.moduleCss, /\.c0,\s*\.c1 \{/);
  proved(fine.report);
});

// 3. Names against the Module's own.

test("a new name beside one the Module holds: a plural or a letter apart is flagged, and the same name refused", () => {
  const dir = folder();
  writeFileSync(join(dir, "List.module.css"), ".tags {\n  overflow: auto;\n}\n.filterChips {\n  display: flex;\n}\n.content {\n  display: grid;\n}\n.entry {\n  margin: 0;\n}\n");
  const source = `import styles from "./List.module.css";
export const a = [<li className="p-1" />, <i className="p-2" />, <b className="p-3" />, <u className="p-4" />, <s className="p-5" />];
`;
  const { draft, report } = run(dir, "List.tsx", source);
  proved(report);
  assert.deepEqual([...draft.moduleClasses].sort(), ["content", "entry", "filterChips", "tags"]);
  const reasons = (names: Record<string, string>) => nameFlags(draft, names).map((flag) => `${flag.name}: ${flag.reason}`);
  const flagged = reasons({ c0: "tag", c1: "filterChip", c2: "entries", c3: "contents", c4: "contentX" });
  assert.equal(flagged.length, 5, flagged.join("\n"));
  assert.match(flagged.join("\n"), /tag: differs from \.tags, which the Module already has, only by a plural/);
  assert.match(flagged.join("\n"), /filterChip: differs from \.filterChips/);
  assert.match(flagged.join("\n"), /entries: differs from \.entry/);
  assert.match(flagged.join("\n"), /contents: differs from \.content,/);
  assert.match(flagged.join("\n"), /contentX: too close to \.content,/);
  // Ordinary names beside them are left alone.
  assert.deepEqual(reasons({ c0: "contentHeader", c1: "title", c2: "tagList", c3: "toolbar", c4: "entryDate" }), []);
  // The same name is no name at all.
  assert.match(nameProblems(draft, { c0: "tags", c1: "a", c2: "b", c3: "c", c4: "d" }).join(), /tags is already a class in this Module/);
});

test("a variant's name on a rule every use carries is flagged; on a rule used only sometimes it isn't", () => {
  const dir = folder();
  const source = `import { cn } from "./cn";
export const a = (danger: boolean) => [
  <li data-variant="destructive" className="p-1 data-[variant=destructive]:text-primary" />,
  <li className={cn("p-2", danger && "text-primary")} />,
  <p className="text-foreground" />,
];
`;
  const { draft, report } = run(dir, "Menu.tsx", source);
  proved(report);
  const reasons = (names: Record<string, string>) => nameFlags(draft, names).map((flag) => `${flag.name}: ${flag.reason}`).join("\n");
  assert.match(reasons({ c0: "destructive", c1: "a", c2: "b", c3: "c" }), /destructive: a variant's name on a rule that's always on/);
  assert.match(reasons({ c0: "a", c1: "b", c2: "c", c3: "d" }), /^$/);
  // Named for the value its own selector tests, on every use.
  const tested = translate(context, join(dir, "Tabs.tsx"), `export const a = <li className="p-1 data-[tone=quiet]:text-foreground" />;\n`);
  assert.match(nameFlags(tested, { c0: "quiet" }).map((flag) => flag.reason).join(), /named for \[data-tone="quiet"\]/);
  // A variant's string applied only sometimes may say what it is; so may an element that is an error.
  const sometimes = draft.rules.find((rule) => rule.uses.every((use) => use.conditional))!;
  assert.equal(reasons({ c0: "item", [sometimes.id]: "destructive", c3: "error" }).includes("destructive:"), false);
  assert.equal(reasons({ c0: "item", [sometimes.id]: "destructive", c3: "error" }).includes("error:"), false);
});

// 4. Held sites say why.

test("a held site says why where it stands, once, and the file keeps its shape", () => {
  const dir = folder();
  const source = `const tone = "red";
export const a = (
  <div>
    <p className={\`text-\${tone}-500\`} />
    <span
      title="x"
      className="group-hover:p-1"
    />
    <b className="p-1" />
  </div>
);
export const b = secret(<p className="p-2" />);
export const c = <Thing className="ring-primary ring-offset-primary shadow-primary" />;
`;
  const { draft, report } = run(dir, "Held.tsx", source);
  proved(report);
  assert.deepEqual(syntaxErrors(draft.output), []);
  // On a line of its own where the attribute starts one; just before it where it doesn't.
  assert.match(draft.output, /\n {6}\/\/ Left as written on purpose \(downwash\): group-hover:p-1 [^\n]+\n {6}className="group-hover:p-1"/);
  assert.match(draft.output, /<p \/\* Left as written on purpose \(downwash\): a class name is built by interpolation \*\/ className=/);
  // The project's own refusal too; and a converted site says nothing.
  assert.match(draft.output, /secret\(<p \/\* Left as written on purpose \(downwash\): reads a secret \*\/ className="p-2" \/>\)/);
  assert.match(draft.output, /<b className=\{styles\.c0\} \/>/);
  // A long list of classes is named by its first two: the rest are right there.
  assert.match(draft.output, /<Thing \/\* Left as written on purpose \(downwash\): ring-primary ring-offset-primary \(and 1 more\) sets a value nothing in its string reads \*\/ className=/);
  assert.equal(draft.refused.length, 4);
  assert.ok(draft.refused.every((row) => row.comment && draft.output.includes(row.comment)));

  // Run again over its own output, nothing is added: the comment is already there.
  const again = translate(context, join(dir, "Held.tsx"), draft.output);
  assert.equal(again.output.match(/Left as written on purpose/g)?.length, 4);
  assert.ok(again.refused.every((row) => !row.comment));
  // Nor where a person already wrote why.
  const explained = `export const a = (\n  // Stays in Tailwind until the group marker moves: see the parent.\n  <span className="group-hover:p-1" />\n);\n`;
  assert.equal(translate(context, join(dir, "Explained.tsx"), explained).output, explained);
  // And not at all when asked not to.
  const quiet = run(dir, "Held.tsx", source, { holdComments: false });
  assert.doesNotMatch(quiet.draft.output, /Left as written/);
  proved(quiet.report);
});

// 5. The Module as it was, but for what's added.

test("a Module that gains nothing is left byte for byte, whitespace and line endings too", () => {
  const dir = folder();
  const held = ".box {\r\n  display: flex;\r\n}\r\n\r\n\r\n";
  writeFileSync(join(dir, "Box.module.css"), held);
  const source = `import styles from "./Box.module.css";\nexport const a = <p className={\`\${styles.box} text-\${"x"}\`} />;\n`;
  const { draft } = run(dir, "Box.tsx", source);
  assert.equal(draft.rules.length, 0);
  assert.equal(draft.moduleCss, held);
  assert.equal(draft.moduleBefore, held);
});

test("rules added to a hand-written Module follow what was there, under a line that says where they came from", () => {
  const dir = folder();
  const held = "/* The box. */\r\n.box {\r\n  display: flex;\r\n}";
  writeFileSync(join(dir, "Box.module.css"), held);
  const source = `import styles from "./Box.module.css";\nexport const a = <p className={styles.box}><span className="p-1" /></p>;\n`;
  const { draft, report } = run(dir, "Box.tsx", source);
  proved(report);
  assert.ok(draft.moduleCss.startsWith(held));
  assert.equal(
    draft.moduleCss.slice(held.length),
    "\r\n\r\n/* Translated from the Tailwind utility classes in Box.tsx (downwash). */\r\n.c0 {\r\n  padding: var(--pad-1);\r\n}\r\n",
  );
  // A Module of its own, new, needs no such line.
  const fresh = run(dir, "Fresh.tsx", `export const a = <span className="p-1" />;\n`);
  assert.equal(fresh.draft.moduleBefore, "");
  assert.equal(fresh.draft.moduleCss, ".c0 {\n  padding: var(--pad-1);\n}\n");
  proved(fresh.report);
});
