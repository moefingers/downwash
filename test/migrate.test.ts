// The translator and the verifier, against Tailwind's real design system and a stylesheet here.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { before, test } from "node:test";
import ts from "typescript";
import { readModule, readTokens, emptyTables } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate } from "../src/migrate/translate.ts";
import { applyNames, nameFlags, nameProblems, reuseNames } from "../src/migrate/names.ts";
import { verify, compareStructure, moduleTextsFor } from "../src/migrate/verify.ts";
import { globalClasses } from "../src/migrate/print.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-"));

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
:root { --foreground: hsl(0 0% 10%); --primary: hsl(200 80% 40%); --border: hsl(0 0% 90%); --soft: hsl(0 0% 30%); }
.dark { --foreground: hsl(0 0% 90%); --primary: hsl(200 80% 60%); --border: hsl(0 0% 20%); --soft: hsl(0 0% 70%); }
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  writeFileSync(join(root, "test", ".theme.tmp.css"), THEME);
  writeFileSync(join(scratch, "tokens.css"), NEW_TOKENS);
  const config: MigrateConfig = {
    root,
    stylesheet: "test/.theme.tmp.css",
    tokens: ["css/tokens.css", join(scratch, "tokens.css")],
    iconModules: ["@example/glyphs"],
    ledger: [
      {
        id: "soft-text",
        note: "Text at 70% of the foreground becomes a solid soft tone",
        prop: "color",
        from: ["color-mix(in oklab, var(--foreground) 70%, transparent)"],
        to: "var(--soft)",
      },
    ],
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

const file = (name: string) => join(scratch, name);

function run(source: string, name = "Thing.tsx") {
  const draft = translate(context, file(name), source);
  const report = verify(context, { file: name, oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss] });
  return { draft, report };
}

test("a plain element becomes a Module rule on tokens", () => {
  const { draft, report } = run(`export const a = <div className="flex items-center gap-2 px-3 py-2 text-sm" />;\n`);
  assert.match(draft.output, /className=\{styles\.c0\}/);
  assert.match(draft.output, /import styles from "\.\/Thing\.module\.css";/);
  assert.match(draft.moduleCss, /display: flex;/);
  assert.match(draft.moduleCss, /gap: var\(--gap-2\);/);
  assert.match(draft.moduleCss, /padding: var\(--pad-2\) var\(--pad-3\);/);
  assert.match(draft.moduleCss, /font-size: var\(--text-sm\);/);
  assert.match(draft.moduleCss, /line-height: var\(--text-sm-leading\);/);
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);
  assert.equal(report.proved, 1);
});

test("states nest, and hover stays behind its media query", () => {
  const { draft, report } = run(`export const a = <a className="text-foreground hover:text-primary focus-visible:underline" />;\n`);
  assert.match(draft.moduleCss, /@media \(hover: hover\) \{\s*&:hover \{\s*color: var\(--primary\);/);
  assert.match(draft.moduleCss, /&:focus-visible \{\s*text-decoration-line: underline;/);
  assert.deepEqual(report.differences, []);
});

test("compositions flatten: a ring, a state's colour, and a shadow", () => {
  const { draft, report } = run(`export const a = <a className="ring-1 ring-border focus-visible:ring-primary shadow-sm" />;\n`);
  assert.doesNotMatch(draft.moduleCss, /--tw-/);
  assert.match(draft.moduleCss, /box-shadow: 0 0 0 1px var\(--border\), var\(--shadow-sm\);/);
  assert.match(draft.moduleCss, /&:focus-visible \{\s*box-shadow: 0 0 0 1px var\(--primary\),/);
  assert.deepEqual(report.differences, []);
});

test("two states that each set part of one composition get a rule for both", () => {
  const { draft, report } = run(`export const a = <a className="ring-1 hover:ring-2 focus:ring-primary" />;\n`);
  assert.match(draft.moduleCss, /&:hover:focus|&:focus:hover/);
  assert.deepEqual(report.differences, []);
});

test("the proof checks where two states hold together, though no rule on the old side names it", () => {
  const source = `export const a = <button className="shadow-sm hover:shadow-md focus-visible:ring-2" />;\n`;
  const { draft, report } = run(source);
  assert.deepEqual(report.differences, []);
  const both = /@media \(hover: hover\) \{\s*&:hover:focus-visible \{[^}]*\}\s*\}/;
  assert.match(draft.moduleCss, both);
  const without = verify(context, { file: "Thing.tsx", oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss.replace(both, "")] });
  assert.ok(without.differences.some((d) => d.prop === "box-shadow" && /:hover/.test(d.condition) && /:focus-visible/.test(d.condition)));
});

test("an empty shadow layer draws nothing however it's written, and a kept ring place proves equal", () => {
  const source = `export const a = <button className="shadow-sm" />;\n`;
  const { draft, report } = run(source);
  assert.deepEqual(report.differences, []);
  const kept = draft.moduleCss.replace("box-shadow: var(--shadow-sm);", "box-shadow: 0 0 0 0 transparent, 0 0 #0000, var(--shadow-sm);");
  assert.notEqual(kept, draft.moduleCss);
  assert.deepEqual(verify(context, { file: "Thing.tsx", oldSource: source, newSource: draft.output, moduleCss: [kept] }).differences, []);
  // A transparent layer that spreads, or one inset, isn't empty in this sense: it stays a difference.
  const spread = draft.moduleCss.replace("box-shadow: var(--shadow-sm);", "box-shadow: inset 0 0 0 0 transparent, var(--shadow-sm);");
  assert.ok(verify(context, { file: "Thing.tsx", oldSource: source, newSource: draft.output, moduleCss: [spread] }).differences.length > 0);
});

test("space-between keeps zero specificity, so a child's own margin still wins", () => {
  const { draft, report } = run(`export const a = <ul className="space-y-2" />;\n`);
  assert.match(draft.moduleCss, /:where\(& > :not\(:last-child\)\) \{\s*margin-block: 0 var\(--gap-2\);/);
  assert.deepEqual(report.differences, []);
});

test("a dark variant the token already covers disappears", () => {
  const { draft, report } = run(`export const a = <p className="text-[var(--foreground)] dark:text-[var(--foreground)]" />;\n`);
  assert.doesNotMatch(draft.moduleCss, /dark/);
  assert.deepEqual(report.differences, []);
});

test("a dark variant nothing covers stays, with its class global and its specificity the same", () => {
  const { draft, report } = run(`export const a = <p className="p-1 dark:p-2" />;\n`);
  assert.match(draft.moduleCss, /&:where\(:global\(\.dark\), :global\(\.dark\) \*\) \{\s*padding: var\(--pad-2\);/);
  assert.deepEqual(report.differences, []);
});

test("every class a nested selector names is global, a compound's second too; a value is left alone", () => {
  assert.equal(globalClasses("& .chart-curve.tooltip-cursor"), "& :global(.chart-curve):global(.tooltip-cursor)");
  assert.equal(globalClasses("&:where(.dark, .dark *)"), "&:where(:global(.dark), :global(.dark) *)");
  assert.equal(globalClasses("& a[href$='.pdf']"), "& a[href$='.pdf']");
  assert.equal(globalClasses('& [data-x=".y"] .z'), '& [data-x=".y"] :global(.z)');
  assert.equal(globalClasses(".group\\/item:hover &"), ":global(.group\\/item):hover &");
  assert.equal(globalClasses("& :global(.x).y"), "& :global(.x):global(.y)");
});

test("a compound class in an arbitrary variant stays global, and the proof refuses one left local", () => {
  const source = `export const a = <div className="[&_.chart-curve.tooltip-cursor]:stroke-border" />;\n`;
  const { draft, report } = run(source);
  assert.match(draft.moduleCss, /& :global\(\.chart-curve\):global\(\.tooltip-cursor\) \{\s*stroke: var\(--border\);/);
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);
  const local = draft.moduleCss.replace(":global(.tooltip-cursor)", ".tooltip-cursor");
  const broken = verify(context, { file: "Thing.tsx", oldSource: source, newSource: draft.output, moduleCss: [local] });
  assert.equal(broken.structure.length, 1);
  assert.match(broken.structure[0]!, /\.tooltip-cursor is local and the Module defines no \.tooltip-cursor/);
});

test("a property the file sets for itself stays as written, though the theme holds the same name", () => {
  const source = `export const a = <div className="border-(--color-border) bg-(--color-bg)" style={{ "--color-border": "red", "--color-bg": "blue" }} />;\n`;
  const { draft, report } = run(source);
  assert.match(draft.moduleCss, /border-color: var\(--color-border\);/);
  assert.match(draft.moduleCss, /background-color: var\(--color-bg\);/);
  assert.deepEqual(report.differences, []);
  // Read through the theme, every element's border would be the theme's: the proof sees it.
  const themed = draft.moduleCss.replace("var(--color-border)", "var(--border)");
  const broken = verify(context, { file: "Thing.tsx", oldSource: source, newSource: draft.output, moduleCss: [themed] });
  assert.ok(broken.differences.some((d) => /^border-.*color$/.test(d.prop)), JSON.stringify(broken));
});

test("breakpoints stay in range form, and a wider one builds on a narrower one", () => {
  const { draft, report } = run(`export const a = <p className="p-1 sm:p-2 md:px-4" />;\n`);
  assert.match(draft.moduleCss, /@media \(width >= 40rem\)/);
  assert.match(draft.moduleCss, /@media \(width >= 48rem\)/);
  assert.deepEqual(report.differences, []);
});

test("a joined call keeps its shape, and a lone string loses its joiner", () => {
  const source = `import { cn } from "./cn";
export const a = (on: boolean) => <p className={cn("p-1", on && "text-primary")} />;
`;
  const { draft, report } = run(source);
  assert.match(draft.output, /cn\(styles\.c0, on && styles\.c1\)/);
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);

  const lone = run(`import { cn } from "./cn";\nexport const a = <p className={cn("p-1")} />;\n`);
  assert.match(lone.draft.output, /className=\{styles\.c0\}/);
  assert.doesNotMatch(lone.draft.output, /cn/);
  assert.deepEqual(lone.report.structure, []);
});

test("a later piece that conflicts wins, as it did through merging", () => {
  const source = `import { cn } from "./cn";
export const a = (on: boolean) => <p className={cn("p-1 text-sm", on && "p-2")} />;
`;
  const { draft, report } = run(source);
  assert.ok(draft.moduleCss.indexOf(".c0") < draft.moduleCss.indexOf(".c1"));
  assert.deepEqual(report.differences, []);
});

test("constants and tables declared in the file convert where they stand", () => {
  const source = `const base = "flex gap-1";
const tones = { good: "text-primary", bad: "text-foreground" };
export const a = (t: "good" | "bad") => <p className={\`\${base} \${tones[t]}\`} />;
`;
  const { draft, report } = run(source);
  assert.match(draft.output, /const base = styles\.c0;/);
  assert.match(draft.output, /good: styles\.c1, bad: styles\.c2/);
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);
});

test("identical strings share one rule", () => {
  const { draft } = run(`export const a = [<p className="p-1" />, <i className="p-1" />];\n`);
  assert.equal(draft.rules.length, 1);
  assert.equal(draft.rules[0]!.uses.length, 2);
});

test("a class Tailwind doesn't know stays a string, and is reported", () => {
  const { draft, report } = run(`export const a = <p className="p-1 house-style" />;\n`);
  assert.match(draft.output, /`\$\{styles\.c0\} house-style`/);
  assert.deepEqual(draft.kept.map((row) => row.classes), ["house-style"]);
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);
});

test("it refuses what it can't prove, and leaves the site alone", () => {
  const cases: [string, RegExp][] = [
    ['<p className={`text-${tone}-500`} />', /interpolation/],
    ['<p className="group-hover:p-1" />', /marker/],
    ['<p className="p-1!" />', /important/],
    ['<Thing className="ring-primary" />', /nothing in its string reads/],
    ['<p className={cn("p-1", secret(x))} />', /./],
  ];
  for (const [jsx, reason] of cases.slice(0, 4)) {
    const source = `const tone = "red";\nexport const a = ${jsx};\n`;
    const { draft } = run(source);
    assert.equal(draft.rules.length, 0, jsx);
    assert.match(draft.refused[0]?.reason ?? "", reason, jsx);
    // Untouched but for the comment that says why (holdComments).
    const comment = `/* ${draft.refused[0]!.comment} */ `;
    assert.match(comment, reason, jsx);
    assert.equal(draft.output.replace(comment, ""), source, jsx);
  }
});

test("on a plain tag with every class in view, a value nothing reads simply goes", () => {
  const { draft, report } = run(`export const a = <p className="p-1 ring-primary" />;\n`);
  assert.doesNotMatch(draft.moduleCss, /primary/);
  assert.deepEqual(report.differences, []);
});

test("an object holding classes and words converts its classes and leaves its words", () => {
  const source = `const meta = { label: "Done", chip: "text-primary" };
export const a = <p className={meta.chip} title={meta.label}>{meta.label}</p>;
`;
  const { draft, report } = run(source);
  assert.deepEqual(draft.refused, []);
  assert.match(draft.output, /label: "Done", chip: styles\.c0/);
  assert.deepEqual(report.structure, []);
});

test("a template's space survives where a string carries it", () => {
  const source = "export const a = (x: boolean) => <p className={`p-1${x ? \" text-primary\" : \"\"}`} />;\n";
  const { draft, report } = run(source);
  assert.deepEqual(draft.refused, []);
  assert.match(draft.output, /\$\{styles\.c0\}\$\{x \? ` \$\{styles\.c1\}` : ""\}/);
  assert.deepEqual(report.differences, []);
});

test("a project's own refusal holds", () => {
  const source = `export const a = secret(<p className="p-1" />);\n`;
  const { draft } = run(source);
  assert.equal(draft.rules.length, 0);
  assert.match(draft.refused[0]?.reason ?? "", /reads a secret/);
});

test("a constant also used outside class names stays put", () => {
  const source = `const label = "uppercase tracking-wide";\nexport const a = <p className={label} title={label} />;\n`;
  const { draft } = run(source);
  assert.equal(draft.rules.length, 0);
  assert.match(draft.refused[0]?.reason ?? "", /also used outside/);
});

test("the ledger rewrites, is counted, and allows only what it lists", () => {
  const { draft, report } = run(`export const a = <p className="text-foreground/70" />;\n`);
  assert.match(draft.moduleCss, /color: var\(--soft\);/);
  assert.equal(draft.ledger.get("soft-text"), 1);
  assert.deepEqual(report.differences, []);
  assert.ok((report.ledger.get("soft-text") ?? 0) >= 2);

  const other = run(`export const a = <p className="text-foreground/60" />;\n`);
  assert.match(other.draft.moduleCss, /color-mix\(in oklab, var\(--foreground\) 60%, transparent\)/);
  assert.deepEqual(other.report.differences, []);
});

test("sizes on an icon go on the icon scale, others stay literal", () => {
  const icon = run(`import { Star } from "@example/glyphs";\nexport const a = <Star className="size-4" />;\n`);
  assert.match(icon.draft.moduleCss, /inline-size: var\(--icon-size-md\);/);
  assert.deepEqual(icon.report.differences, []);
  const box = run(`export const a = <div className="size-4" />;\n`);
  assert.match(box.draft.moduleCss, /inline-size: 1rem;/);
});

test("off the scales, a text size's line height is the theme's own ratio, not a rounded decimal", () => {
  // A stylesheet without Downwash's leading tokens, as a project on its own theme has.
  const own = join(scratch, "tokens.css");
  const plain = { ...context, config: { ...context.config, scales: false, tokens: [own] }, tables: readTokens([own], root) };
  const source = `export const a = <p className="text-xs" />;\n`;
  const draft = translate(plain, file("Thing.tsx"), source);
  const report = verify(plain, { file: "Thing.tsx", oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss] });
  assert.match(draft.moduleCss, /line-height: calc\(1 \/ 0\.75\);/);
  assert.deepEqual(report.differences, []);
});

test("off the scales, a value stays plain, and still proves equal", () => {
  const plain = { ...context, config: { ...context.config, scales: false } };
  const source = `import { Star } from "@example/glyphs";\nexport const a = <div className="gap-2 px-3 py-2 ml-[22px] duration-150"><Star className="size-4" /><span className="text-[13px]" /></div>;\n`;
  const draft = translate(plain, file("Thing.tsx"), source);
  const report = verify(plain, { file: "Thing.tsx", oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss] });
  assert.match(draft.moduleCss, /gap: 0\.5rem;/);
  assert.match(draft.moduleCss, /padding: 0\.5rem 0\.75rem;/);
  assert.match(draft.moduleCss, /font-size: 13px;/);
  assert.match(draft.moduleCss, /margin-inline-start: 22px;/);
  assert.match(draft.moduleCss, /transition-duration: 150ms;/);
  assert.match(draft.moduleCss, /inline-size: 1rem;/);
  assert.doesNotMatch(draft.moduleCss, /var\(--(?:pad|gap|text|icon-size|duration)-|var\(--text-scale\)/);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);
  // A transition keeps its own list of properties, as longhands, rather than a token's name.
  const fade = `export const a = <a className="text-foreground hover:text-primary transition-colors" />;\n`;
  const faded = translate(plain, file("Fade.tsx"), fade);
  const fadeReport = verify(plain, { file: "Fade.tsx", oldSource: fade, newSource: faded.output, moduleCss: [faded.moduleCss] });
  assert.match(faded.moduleCss, /transition-property: color, background-color, border-color/);
  assert.doesNotMatch(faded.moduleCss, /var\(--transition-/);
  assert.deepEqual(fadeReport.differences, []);
});

test("off-scale values keep their lever, and hairlines stay in px", () => {
  const { draft, report } = run(`export const a = <div className="ml-[22px] gap-px text-[13px]" />;\n`);
  assert.match(draft.moduleCss, /margin-inline-start: calc\(1\.375rem \* var\(--gap-scale\)\);/);
  assert.match(draft.moduleCss, /gap: 1px;/);
  assert.match(draft.moduleCss, /font-size: calc\(0\.8125rem \* var\(--text-scale\)\);/);
  assert.deepEqual(report.differences, []);
});

test("layers wrap a Module by its path", () => {
  const withLayers = { ...context, config: { ...context.config, layers: [{ match: /Thing/, layer: "ui" }], root: scratch } };
  const draft = translate(withLayers, file("Thing.tsx"), `export const a = <p className="p-1" />;\n`);
  assert.match(draft.moduleCss, /^@layer ui \{\n {2}\.c0 \{/);
});

test("names apply through a checked map, and can't touch anything else", () => {
  const { draft } = run(`export const a = <p className="p-1" />;\n`);
  assert.deepEqual(nameProblems(draft, { c0: "title" }), []);
  assert.ok(nameProblems(draft, { c0: "mt4" }).length > 0);
  assert.ok(nameProblems(draft, { c0: "Bad-Name" }).length > 0);
  assert.ok(nameProblems(draft, {}).length > 0);
  const named = applyNames(draft, { c0: "title" });
  assert.match(named.output, /styles\.title/);
  assert.match(named.moduleCss, /^\.title \{/);
  assert.deepEqual(reuseNames(draft, { [draft.rules[0]!.hash]: "title" }), { c0: "title" });
  assert.throws(() => applyNames(draft, { c0: "flex" }), /utility/);
});

test("three transition longhands print as the one line they mean, and still verify", () => {
  const colors = run(`export const a = <a className="transition-colors" />;\n`);
  assert.match(colors.draft.moduleCss, /transition: var\(--transition-colors\);/);
  assert.deepEqual(colors.report.differences, []);
  const slow = run(`export const a = <a className="transition-colors duration-300" />;\n`);
  assert.match(slow.draft.moduleCss, /transition: var\(--transition-colors\);\s*transition-duration: var\(--duration-slow\);/);
  assert.deepEqual(slow.report.differences, []);
  const one = run(`export const a = <a className="transition-opacity" />;\n`);
  assert.match(one.draft.moduleCss, /transition: opacity var\(--duration-fast\) var\(--ease-default\);/);
  assert.deepEqual(one.report.differences, []);
});

test("a zero loses its unit, and one column is one track", () => {
  const { draft, report } = run(`export const a = <a className="min-w-0 grid-cols-1" />;\n`);
  assert.match(draft.moduleCss, /min-inline-size: 0;/);
  assert.match(draft.moduleCss, /grid-template-columns: minmax\(0, 1fr\);/);
  assert.deepEqual(report.differences, []);
});

test("rules that say mostly the same thing share a block", () => {
  const source = `export const a = [
  <p className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium text-primary" />,
  <i className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium text-foreground" />,
];
`;
  const { draft, report } = run(source);
  assert.match(draft.moduleCss, /\.c0,\s*\.c1 \{[^}]*display: flex;/);
  assert.match(draft.moduleCss, /\.c0 \{\s*color: var\(--primary\);\s*\}/);
  assert.match(draft.moduleCss, /\.c1 \{\s*color: var\(--foreground\);\s*\}/);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);
});

test("a rule held by a shared Module composes it, on a plain tag", () => {
  const sharedSheet = join(scratch, "hidden.module.css");
  writeFileSync(sharedSheet, ".hidden { position: absolute; inline-size: 1px; block-size: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border-width: 0; }\n");
  const withShared = {
    ...context,
    config: { ...context.config, shared: [{ name: "hidden", from: "./hidden.module.css", classes: ["sr-only"] }] },
  };
  const source = `export const a = <span className="sr-only" />;\n`;
  const draft = translate(withShared, file("Thing.tsx"), source);
  assert.match(draft.moduleCss, /\.c0 \{\s*composes: hidden from "\.\/hidden\.module\.css";\s*\}/);
  assert.doesNotMatch(draft.moduleCss, /position: absolute/);
  const report = verify(withShared, { file: file("Thing.tsx"), oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss] });
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);

  // On a component the class might meet others that the shared class's layer would lose to.
  const open = translate(withShared, file("Thing.tsx"), `export const a = <Thing className="sr-only" />;\n`);
  assert.doesNotMatch(open.moduleCss, /composes/);
  assert.match(open.moduleCss, /position: absolute/);
});

test("a shared class composes only at the sites listed as that concept", () => {
  writeFileSync(join(scratch, "hidden.module.css"), ".hidden { position: absolute; inline-size: 1px; block-size: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border-width: 0; }\n");
  const at = relative(root, file("Listed.tsx")).split(sep).join("/");
  const listed = {
    ...context,
    config: {
      ...context.config,
      shared: [{ name: "hidden", from: "./hidden.module.css", classes: ["sr-only"], sites: [{ file: at, classes: " sr-only " }] }],
    },
  };
  const source = `export const a = [<span className="sr-only" />, <b className="sr-only p-1" />];\n`;
  const draft = translate(listed, file("Listed.tsx"), source);
  // The span is listed; the b holds the same declarations but nobody said it is the concept.
  assert.equal(draft.moduleCss.match(/composes: hidden/g)?.length, 1);
  assert.match(draft.moduleCss, /position: absolute/);
  const report = verify(listed, { file: file("Listed.tsx"), oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss] });
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);
  // Another file isn't listed at all.
  assert.doesNotMatch(translate(listed, file("Elsewhere.tsx"), source).moduleCss, /composes/);
});

test("a shared class in the file's own Module composes on any site, from that sheet", () => {
  writeFileSync(file("Box.module.css"), ".box {\n  border-width: 1px;\n}\n");
  const own = { ...context, config: { ...context.config, shared: [{ name: "box", from: "./Box.module.css", classes: ["border"] }] } };
  // A component's site is open, but one sheet holds both classes, so the source's order decides between them.
  const source = `export const a = <Thing className="border p-2" />;\n`;
  const draft = translate(own, file("Box.tsx"), source);
  assert.match(draft.moduleCss, /^\.box \{\n  border-width: 1px;\n\}/);
  assert.match(draft.moduleCss, /\.c0 \{\s*composes: box;\s*\}/);
  assert.equal(draft.rules[0]?.composes?.from, "./Box.module.css");
  const report = verify(own, { file: file("Box.tsx"), oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss] });
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);
});

test("a file's rules go to its own Module, never to another Module it imports", () => {
  writeFileSync(file("motion.module.css"), ".pop {\n  opacity: 1;\n}\n");
  writeFileSync(file("Menu.module.css"), ".content {\n  display: flex;\n}\n");
  // Its own Module, imported after a shared one: its binding is the one used.
  const both = `import motion from "./motion.module.css";\nimport styles from "./Menu.module.css";\nexport const a = <div className={cn("p-2", motion.pop, styles.content)} />;\n`;
  const menu = translate(context, file("Menu.tsx"), both);
  assert.equal(menu.moduleFile, file("Menu.module.css"));
  assert.match(menu.moduleCss, /^\.content \{/);
  assert.match(menu.output, /cn\(styles\.c0, motion\.pop, styles\.content\)/);
  // Only a shared Module, under the name a new one would take: a Module of its own, under another name.
  const shared = `import styles from "./motion.module.css";\nexport const a = <div className={cn("p-2", styles.pop)} />;\n`;
  const tip = translate(context, file("Tip.tsx"), shared);
  assert.equal(tip.moduleFile, file("Tip.module.css"));
  assert.doesNotMatch(tip.moduleCss, /\.pop/);
  assert.match(tip.output, /import moduleStyles from "\.\/Tip\.module\.css";/);
  assert.match(tip.output, /cn\(moduleStyles\.c0, styles\.pop\)/);
});

test("with layers in use, a shared class composes only from a layer above its own", () => {
  writeFileSync(join(scratch, "hidden.module.css"), ".hidden { position: absolute; inline-size: 1px; block-size: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border-width: 0; }\n");
  const layered = (sharedAt: string) => ({
    ...context,
    config: {
      ...context.config,
      aliases: { "@/": relative(root, scratch).split(sep).join("/") + "/" },
      layers: [{ match: /(^|\/)ui\//, layer: "ui" }, { match: /(^|\/)parts\//, layer: "components" }],
      shared: [{ name: "hidden", from: `@/${sharedAt}`, classes: ["sr-only"] }],
    },
  });
  const source = `export const a = <span className="sr-only" />;\n`;
  // Unlayered pages over a ui Module: the page wins wherever both speak.
  assert.match(translate(layered("ui/hidden.module.css"), file("Page.tsx"), source).moduleCss, /composes: hidden/);
  // Unlayered over unlayered, the chunks' order would decide, so it doesn't compose.
  writeFileSync(join(scratch, "shared-hidden.module.css"), ".hidden { position: absolute; }\n");
  assert.doesNotMatch(translate(layered("shared-hidden.module.css"), file("Page.tsx"), source).moduleCss, /composes/);
});

test("what the base layer gives every element counts as said, so a rule leaning on it composes a class that says it", () => {
  writeFileSync(file("Framed.module.css"), ".frame {\n  border-width: 1px;\n  border-color: var(--border);\n}\n");
  const shared = [{ name: "frame", from: "./Framed.module.css", classes: ["border", "border-border"] }];
  const source = `export const a = [<p className="border p-2" />, <i className="border border-primary" />];\n`;
  const leaning = { ...context, config: { ...context.config, shared, baseline: { "border-color": "var(--border)" } } };
  const draft = translate(leaning, file("Framed.tsx"), source);
  // The p's border takes the base layer's colour, which the class says too; the i says its own, so it isn't one.
  assert.equal(draft.moduleCss.match(/composes: frame/g)?.length, 1);
  const report = verify(leaning, { file: file("Framed.tsx"), oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss] });
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved, []);
  // Without the baseline, the class's colour would be new to the p.
  const blind = { ...context, config: { ...context.config, shared } };
  assert.doesNotMatch(translate(blind, file("Framed.tsx"), source).moduleCss, /composes/);
});

test("the name check finds what a reader wouldn't look for", () => {
  const source = `export const a = (on: boolean) => [
  <div className="flex flex-col gap-1" />,
  <span className="p-1" />,
  <div className="p-2" />,
  <section className="p-3" />,
];
`;
  const { draft } = run(source);
  const reasons = (names: Record<string, string>) => nameFlags(draft, names).map((flag) => flag.reason).join("; ");
  assert.match(reasons({ c0: "columnHead", c1: "columnHeader", c2: "x", c3: "y" }), /too close to columnHead/);
  assert.match(reasons({ c0: "itemRow", c1: "a", c2: "b", c3: "c" }), /stacks in a column/);
  assert.match(reasons({ c0: "a", c1: "saveButton", c2: "b", c3: "c" }), /says button, on <span>/);
  assert.match(reasons({ c0: "a", c1: "b", c2: "starIcon", c3: "c" }), /says icon, on <div>/);
  assert.match(reasons({ c0: "smallNote", c1: "a", c2: "b", c3: "c" }), /says how it looks/);
  assert.match(reasons({ c0: "contentWrapper", c1: "a", c2: "b", c3: "c" }), /says nothing/);
  assert.match(reasons({ c0: "open", c1: "a", c2: "b", c3: "c" }), /always on/);
  assert.equal(reasons({ c0: "stack", c1: "label", c2: "panel", c3: "section" }), "");
});

test("the verifier catches what a bad conversion would do", () => {
  const source = `export const a = <p className="p-2 text-sm" />;\n`;
  const { draft } = run(source);

  const wrongValue = verify(context, {
    file: "Thing.tsx",
    oldSource: source,
    newSource: draft.output,
    moduleCss: [draft.moduleCss.replace("var(--pad-2)", "var(--pad-3)")],
  });
  assert.ok(wrongValue.differences.some((row) => row.prop === "padding-top"));

  const dropped = verify(context, {
    file: "Thing.tsx",
    oldSource: source,
    newSource: draft.output,
    moduleCss: [draft.moduleCss.replace(/\s*line-height: [^;]+;/, "")],
  });
  assert.ok(dropped.differences.some((row) => row.prop === "line-height"));

  const missing = verify(context, {
    file: "Thing.tsx",
    oldSource: source,
    newSource: draft.output,
    moduleCss: [""],
  });
  assert.ok(missing.unproved.length > 0);

  const wrongWords = compareStructure(ts, `export const a = <p className="p-1">Hello</p>;\n`, `import styles from "./a.module.css";
export const a = <p className={styles.c0}>Goodbye</p>;\n`, "Thing.tsx", context.config);
  assert.ok(wrongWords.length > 0);

  const wrongLogic = compareStructure(ts, `export const a = (x: boolean) => <p className={x ? "p-1" : "p-2"} />;\n`, `import styles from "./a.module.css";
export const a = (x: boolean) => <p className={!x ? styles.c0 : styles.c1} />;\n`, "Thing.tsx", context.config);
  assert.ok(wrongLogic.length > 0);

  const lostAttribute = compareStructure(ts, `export const a = <p data-x="1" className="p-1" />;\n`, `export const a = <p className={styles.c0} />;\n`, "Thing.tsx", context.config);
  assert.ok(lostAttribute.length > 0);

  const addedAttribute = compareStructure(ts, `export const a = <p className="p-1" />;\n`, `import styles from "./a.module.css";
export const a = <p data-tone="good" className={styles.c0} />;\n`, "Thing.tsx", context.config);
  assert.deepEqual(addedAttribute, []);
});

test("a Module's own @import is read with it, under both bundlers' readings: a class it brings is compared, and one it can't read leaves the sites that read the Module unproved", () => {
  const dir = join(scratch, "module-imports");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "loud.css"), ".box {\n  padding: 2rem;\n}\n");
  writeFileSync(join(dir, "even.css"), ".box {\n  padding: 1rem;\n}\n");
  const check = (module: string) => {
    writeFileSync(join(dir, `${module}.module.css`), module === "Lost" ? `@import "./gone.css";\n.box {\n  padding: 1rem;\n}\n` : `@import "./${module.toLowerCase()}.css" layer(kit);\n`);
    return verify(context, {
      file: join(dir, "A.tsx"),
      oldSource: `export const a = <div className="p-4" />;\n`,
      newSource: `import s from "./${module}.module.css";\nexport const a = <div className={s.box} />;\n`,
      moduleCss: [],
    });
  };
  const loud = check("Loud");
  assert.ok(loud.differences.some((row) => row.prop === "padding-top" && row.before === "16px" && row.after === "32px"), JSON.stringify(loud));
  // Even: alike where a bundler inlines the sheet into the Module; where one scopes it on its own, `s.box` gets none of
  // its padding, and that reading is said.
  const even = check("Even");
  assert.deepEqual([even.differences, even.proved], [[], 0]);
  assert.ok(even.unproved.some((row) => /^where a bundler scopes a sheet a Module imports on its own, .*\(padding/.test(row.reason)), JSON.stringify(even.unproved));
  const lost = check("Lost");
  assert.deepEqual(lost.differences, []);
  assert.ok(lost.unproved.some((row) => row.line === 1 && /^@import "\.\/gone\.css" in .*Lost\.module\.css isn't read: no \.\/gone\.css beside it$/.test(row.reason)), JSON.stringify(lost.unproved));
  assert.equal(lost.proved, 0);
});

test("a Module whose @import names a sheet that can't be parsed, or a package whose stylesheet is gone, is read all the same: each is unread, and verify goes on", () => {
  const dir = join(scratch, "bad-imports");
  mkdirSync(join(dir, "node_modules", "@example", "gone-style"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "bad-imports", private: true }));
  writeFileSync(join(dir, "node_modules", "@example", "gone-style", "package.json"), JSON.stringify({ name: "@example/gone-style", version: "1.0.0", style: "gone.css" }));
  writeFileSync(join(dir, "broken.css"), ".box {\n  padding: 2rem;\n");
  const text = `@import "./broken.css";\n@import "@example/gone-style";\n.box {\n  padding: 1rem;\n}\n`;
  writeFileSync(join(dir, "Card.module.css"), text);
  const rules = readModule(text, { file: join(dir, "Card.module.css"), root: dir });
  assert.ok(rules.byClass.has("box"));
  assert.deepEqual(rules.unread?.map((row) => row.spec), ["./broken.css", "@example/gone-style"]);
  assert.match(rules.unread![0]!.reason, /^\.\/broken\.css can't be read: Unclosed block/);
  assert.match(rules.unread![1]!.reason, /^@example\/gone-style can't be read: ENOENT/);

  const at = { ...context, config: { ...context.config, root: dir, stylesheet: join(root, context.config.stylesheet) } };
  const report = verify(at, {
    file: join(dir, "A.tsx"),
    oldSource: `export const a = <div className="p-4" />;\n`,
    newSource: `import s from "./Card.module.css";\nexport const a = <div className={s.box} />;\n`,
    moduleCss: [],
  });
  assert.deepEqual(report.differences, []);
  assert.ok(report.unproved.some((row) => /^@import "\.\/broken\.css" in Card\.module\.css isn't read: \.\/broken\.css can't be read/.test(row.reason)), JSON.stringify(report.unproved));
  assert.ok(report.unproved.some((row) => /^@import "@example\/gone-style" in Card\.module\.css isn't read/.test(row.reason)), JSON.stringify(report.unproved));
});

test("a file's own Module imported by a path from the root is its own: its rules go there through that import, and verify is handed its new text", () => {
  const project = join(scratch, "own-rooted");
  mkdirSync(join(project, "ui"), { recursive: true });
  const held = ".box {\n  color: red;\n}\n";
  writeFileSync(join(project, "ui", "Thing.module.css"), held);
  const rooted = { ...context, config: { ...context.config, root: project, stylesheet: join(root, context.config.stylesheet) } };
  const thing = join(project, "ui", "Thing.tsx");
  const source = `import styles from "/ui/Thing.module.css";\nexport const a = (\n  <>\n    <div className={styles.box} />\n    <p className="p-4" />\n  </>\n);\n`;
  const draft = translate(rooted, thing, source);
  assert.equal(draft.moduleFile, join(project, "ui", "Thing.module.css"));
  assert.equal(draft.moduleBefore, held);
  assert.deepEqual([...draft.output.matchAll(/from "([^"]+\.module\.css)"/g)].map((match) => match[1]), ["/ui/Thing.module.css"]);
  assert.match(draft.output, /<p className=\{styles\.c0\} \/>/);
  // Handed as a driver hands it, the own Module's new text is read where the import from the root points.
  assert.deepEqual(moduleTextsFor(ts, draft.output, thing, rooted.config), [join(project, "ui", "Thing.module.css")]);
  const report = verify(rooted, { file: thing, oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss], oldModuleCss: draft.moduleBefore });
  assert.deepEqual([report.structure, report.differences, report.unproved], [[], [], []]);
  assert.ok(report.proved >= 1, JSON.stringify(report));
});
