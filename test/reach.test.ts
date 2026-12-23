// Rules that reach another element (space-y-*, divide-*, *:, [&_svg]:) against that element's own rules,
// and `<ancestor> &` (in-*) read as a state of the element itself. Each case renders differently in a browser
// once converted, and the proof must catch it or report what it can't see; beside each, a control that proves.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { specificity, writeSelector } from "../src/css/selector.ts";
import { emptyTables, readTokens } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { asElementConditions } from "../src/migrate/reach.ts";
import { translate } from "../src/migrate/translate.ts";
import { verify, type VerifyReport } from "../src/migrate/verify.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-reach-"));
// Its own name: the other test files run at the same time and write theirs.
const themeFile = join(root, "test", ".reach.tmp.css");

const THEME = `
@layer theme, base, ui, components, utilities;
@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
@theme inline {
  --color-foreground: var(--foreground);
}
@layer base {
  :root { --foreground: hsl(0 0% 10%); }
  .dark { --foreground: hsl(0 0% 90%); }
}
@layer components {
  .container { margin-block-end: 2rem; }
}
.btn-primary > :where(svg) { width: 1rem; }
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  writeFileSync(join(scratch, "tokens.css"), ":root { --foreground: hsl(0 0% 10%); }\n.dark { --foreground: hsl(0 0% 90%); }\n");
  const config: MigrateConfig = {
    root,
    stylesheet: "test/.reach.tmp.css",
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

/** A context whose Modules go in `layer` (below utilities, as a component library's would). */
function layered(layer: string) {
  return { ...context, config: { ...context.config, layers: [{ match: /./, layer }] } };
}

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

const reachReasons = (report: VerifyReport) => report.unproved.filter((row) => /^reaches /.test(row.reason));

// Elements the file shows, compared exactly.

test("a parent's space-y converts while its child's own margin is held: the child's margin is compared with it", () => {
  const source = `export const a = (tone: string) => (
  <div className="space-y-4">
    <h2 className={\`mt-8 text-\${tone}-600\`}>Title</h2>
    <p>Body</p>
  </div>
);
`;
  const { draft, check } = convert(source, "Stack.tsx");
  assert.match(draft.output, /<div className=\{styles\.c0\}>/);
  assert.match(draft.output, /mt-8 text-\$\{tone\}-600/);
  const report = check();
  // Before, .mt-8 (0,1,0) beat :where() (0,0,0) in one layer: 2rem. After, the unlayered Module beats every utility.
  assert.ok(report.differences.some((row) => row.line === 3 && row.prop === "margin-top" && row.before === "32px" && row.after === "0"), JSON.stringify(report));
  // Control: both converted, one sheet, so the child's own margin still wins.
  provedClean(convert(source.replace("{`mt-8 text-${tone}-600`}", '"mt-8"'), "StackBoth.tsx").check());
});

test("an icon's own size converts while its parent's [&_svg]:size-4 is held: the parent's rule is in the icon's comparison", () => {
  const source = `export const a = (tone: string) => (
  <button className={\`[&_svg]:size-4 text-\${tone}-600\`}>
    <svg className="size-5" />
  </button>
);
`;
  const report = convert(source, "Icon.tsx").check();
  assert.ok(report.differences.some((row) => row.line === 3 && row.prop === "width" && row.before === "16px" && row.after === "20px"), JSON.stringify(report));
  // Control: both converted, the parent's (0,1,1) still beats the icon's (0,1,0).
  provedClean(convert(source.replace("{`[&_svg]:size-4 text-${tone}-600`}", '"[&_svg]:size-4"'), "IconBoth.tsx").check());
});

test("a child's margin moves to a layer below utilities while its parent's space-y stays a utility", () => {
  const source = `export const a = (tone: string) => (
  <div className={\`space-y-4 text-\${tone}-600\`}>
    <h2 className="mt-8">Title</h2>
    <p>Body</p>
  </div>
);
`;
  const report = convert(source, "Low.tsx", layered("components")).check();
  assert.ok(report.differences.some((row) => row.line === 3 && row.prop === "margin-top" && row.before === "32px"), JSON.stringify(report));
  // Control: unlayered, the child's Module rule still beats the parent's utility, as its utility did.
  provedClean(convert(source, "LowControl.tsx").check());
});

test("a rule that tests the class attribute isn't compared: it's said at its site and at each converted site it may reach", () => {
  const source = `export const a = (tone: string) => (
  <button className={\`[&_svg:not([class*='size-'])]:size-4 text-\${tone}-600\`}>
    <svg className="size-5" />
  </button>
);
`;
  // The button's site keeps its classes as written (a name built at run time): its rule reaches the svg, whose site
  // converts, and is said there.
  const report = convert(source, "Guard.tsx", layered("components")).check();
  const said = (line: number) => report.unproved.some((row) => row.line === line && /class\*=["']?size-.*tests the class attribute/.test(row.reason));
  assert.ok(said(3), JSON.stringify(report.unproved));
  assert.ok(!said(2), JSON.stringify(report.unproved));
});

test("an element reached through a fragment, a condition or a list the file renders is compared too", () => {
  const source = `export const a = (on: boolean, tone: string, rows: string[]) => (
  <ul className="space-y-4">
    <>{on && <li className={\`mt-8 text-\${tone}-600\`}>A</li>}</>
    {rows.map((row) => (
      <li key={row} className={\`mt-6 text-\${tone}-600\`}>{row}</li>
    ))}
  </ul>
);
`;
  const report = convert(source, "List.tsx").check();
  assert.ok(report.differences.some((row) => row.line === 3 && row.prop === "margin-top"), JSON.stringify(report));
  assert.ok(report.differences.some((row) => row.line === 5 && row.prop === "margin-top"), JSON.stringify(report));
});

test("a reached element's project class is in its comparison, Tailwind's name or not, and one nothing defines is reported there", () => {
  const source = `export const a = (
  <div className="space-y-4">
    <h2 className="container">Title</h2>
    <p className="mystery">Body</p>
    <p />
  </div>
);
`;
  // .container is the project's (the stylesheet names it), so it stays as written, Tailwind's utility and the
  // project's rule both on the element. In base, the parent's rule now loses to that rule's margin
  // (components), where the utility beat it.
  const { draft, check } = convert(source, "Kept.tsx", layered("base"));
  assert.match(draft.output, /<h2 className="container">/);
  const report = check();
  assert.ok(report.differences.some((row) => row.line === 3 && row.prop === "margin-bottom" && row.before === "16px" && row.after === "32px"), JSON.stringify(report));
  assert.ok(report.unproved.some((row) => row.line === 4 && /^\.mystery is kept, and neither the stylesheet nor Tailwind defines it/.test(row.reason)), JSON.stringify(report));
  // Control: unlayered, the parent's rule still beats the components layer, as the utility did.
  provedClean(convert(source.replace(' className="mystery"', ""), "KeptControl.tsx").check());
});

test("a class built at run time is no class of its own: it's said where it can matter, and not where it can't", () => {
  // On a reached element, what it gives can't be read, so the element's comparison is unproved.
  const onChild = convert(
    `export const a = (tone: string) => (
  <div className="space-y-4">
    <h2 className={\`text-\${tone}-600\`}>Title</h2>
    <p />
  </div>
);
`,
    "BuiltChild.tsx",
  ).check();
  assert.ok(onChild.unproved.some((row) => row.line === 3 && /^text-…-600 is a class built at run time on line 3: what it gives <h2 L3>/.test(row.reason)), JSON.stringify(onChild));
  // One whose start is unknown could style other elements: each the conversion touched is unproved.
  const reaching = convert(
    `export const a = (variant: string) => (
  <ul className={\`\${variant}:mb-2\`}>
    <li className="mt-8">A</li>
  </ul>
);
`,
    "BuiltParent.tsx",
  ).check();
  assert.ok(reaching.unproved.some((row) => row.line === 3 && /^…:mb-2 is a class built at run time on line 2: what it gives <li L3>/.test(row.reason)), JSON.stringify(reaching));
  // Its pieces are never read as classes nothing defines; `text-${tone}-600` on a parent styles the parent alone
  // (the control in "a child's margin moves to a layer below utilities", above, proves clean).
  assert.ok(![...onChild.unproved, ...reaching.unproved].some((row) => /is kept, and neither/.test(row.reason)), JSON.stringify([onChild.unproved, reaching.unproved]));
});

/** verify, as a hand conversion gives it: the file before, the file after, and its own Module. */
const verifyHand = (name: string, oldSource: string, newSource: string, moduleCss: string) =>
  verify(context, { file: file(name), oldSource, newSource, moduleCss: [moduleCss], oldModuleCss: "" });

test("two rules from one site that reach an element are ranked against each other there", () => {
  const oldSource = `export const a = (
  <ul className="*:mb-2 *:last:mb-0">
    <li>A</li>
    <li>B</li>
  </ul>
);
`;
  // *:mb-2 moves to an unlayered Module; *:last:mb-0 stays a utility, below it now.
  const newSource = `import styles from "./Same.module.css";
export const a = (
  <ul className={\`\${styles.c0} *:last:mb-0\`}>
    <li>A</li>
    <li>B</li>
  </ul>
);
`;
  const report = verifyHand("Same.tsx", oldSource, newSource, ".c0 {\n  & > * {\n    margin-bottom: 0.5rem;\n  }\n}\n");
  assert.ok(report.differences.some((row) => row.line === 4 && row.prop === "margin-bottom" && row.before === "0" && row.after === "8px"), JSON.stringify(report));
  // Control: the Module in a layer below utilities, so *:last:mb-0 still wins on the last li.
  const low = verifyHand("Same.tsx", oldSource, newSource, "@layer components {\n  .c0 {\n    & > * {\n      margin-bottom: 0.5rem;\n    }\n  }\n}\n");
  assert.deepEqual(low.differences, [], JSON.stringify(low.differences));
});

test("an element with a spread and no class site of its own may carry the class a rule selects", () => {
  const oldSource = `export const a = (rest: object) => (
  <div className="[&>.active]:mt-2 *:mt-4">
    <p {...rest} />
  </div>
);
`;
  const newSource = `import styles from "./Spread.module.css";
export const a = (rest: object) => (
  <div className={\`\${styles.c0} [&>.active]:mt-2\`}>
    <p {...rest} />
  </div>
);
`;
  // Where the spread passes .active, its rule beat *:mt-4 before; the unlayered Module beats it now.
  const report = verifyHand("Spread.tsx", oldSource, newSource, ".c0 {\n  & > * {\n    margin-top: 1rem;\n  }\n}\n");
  assert.ok(report.differences.some((row) => row.line === 3 && row.prop === "margin-top" && row.before === "8px" && row.after === "16px" && /\.active/.test(row.condition)), JSON.stringify(report));
});

test("`+` past a sibling that may not render reaches the next one only where it doesn't", () => {
  const oldSource = `export const a = (on: boolean) => (
  <section className="*:mt-1">
    <div className="[&+p]:mt-4" />
    {on && <span />}
    <p className="mt-8" />
  </section>
);
`;
  const newSource = `import styles from "./Plus.module.css";
export const a = (on: boolean) => (
  <section className="*:mt-1">
    <div className={styles.c0} />
    {on && <span />}
    <p className={styles.c1} />
  </section>
);
`;
  // Where the span renders, the div's rule misses the p: *:mt-1 beat its own mt-8 before, and loses to it now.
  const report = verifyHand("Plus.tsx", oldSource, newSource, ".c0 {\n  & + p {\n    margin-top: 1rem;\n  }\n}\n\n.c1 {\n  margin-top: 2rem;\n}\n");
  assert.ok(report.differences.some((row) => row.line === 5 && row.prop === "margin-top" && row.before === "4px" && row.after === "32px"), JSON.stringify(report));
});

test("a straight root's own classes rank beside the caller's on the children it holds", () => {
  writeFileSync(
    file("cardbody.tsx"),
    `import { cn } from "./cn";
export function CardBody({ className, children }: { className?: string; children?: unknown }) {
  return <div className={cn("space-y-4", className)}>{children}</div>;
}
`,
  );
  const source = `import { CardBody } from "./cardbody";
export const a = (
  <CardBody className="[&>p]:mt-2">
    <p>One</p>
    <p>Two</p>
  </CardBody>
);
`;
  // Below utilities, the caller's rule now loses to the root's space-y on the first p: 0.5rem became 0.
  const report = convert(source, "CardBody.tsx", layered("components")).check();
  assert.ok(report.differences.some((row) => row.line === 4 && row.prop === "margin-top" && row.before === "8px" && row.after === "0"), JSON.stringify(report));
  // Control: unlayered, the caller's rule still beats the root's utility.
  provedClean(convert(source, "CardBodyControl.tsx").check());
});

test("markup set by dangerouslySetInnerHTML is what the file can't show, and a rule reaching it is reported", () => {
  const source = `export const a = (html: string) => <div className="[&_a]:text-blue-600" dangerouslySetInnerHTML={{ __html: html }} />;\n`;
  const reasons = reachReasons(convert(source, "Html.tsx").check()).map((row) => `L${row.line} ${row.reason}`);
  assert.ok(reasons.includes("L1 reaches the markup dangerouslySetInnerHTML sets through `& a`: color"), JSON.stringify(reasons));
});

test("two sites on one line whose rules share a selector are two sources", () => {
  // The inner site is held (an important utility); the outer one moves to an unlayered Module and now wins.
  const source = `export const a = <div className="[&_p]:mt-2"><div className="[&_p]:mt-4 p-1!"><p /></div></div>;\n`;
  const report = convert(source, "OneLine.tsx").check();
  assert.ok(report.differences.some((row) => row.line === 1 && row.prop === "margin-top" && row.before === "16px" && row.after === "8px"), JSON.stringify(report));
});

test("a straight root's own rules rank on every child it holds, where no rule of the caller's reaches it too", () => {
  writeFileSync(
    file("cardbody2.tsx"),
    `import { cn } from "./cn";
export function CardBody({ className, children }: { className?: string; children?: unknown }) {
  return <div className={cn("space-y-4", className)}>{children}</div>;
}
`,
  );
  const source = `import { CardBody } from "./cardbody2";
export const a = (
  <CardBody className="[&>h2]:mt-0">
    <h2 />
    <p className="mt-8" />
    <p />
  </CardBody>
);
`;
  // Below utilities, the p's own mt-8 now loses to the root's space-y: 32px became 0.
  const report = convert(source, "CardRoot.tsx", layered("components")).check();
  assert.ok(report.differences.some((row) => row.line === 5 && row.prop === "margin-top" && row.before === "32px" && row.after === "0"), JSON.stringify(report));
  provedClean(convert(source, "CardRootControl.tsx").check());
});

test("a class built at run time whose start the project's stylesheet uses in a rule reaching other elements could reach them too", () => {
  const source = `export const a = (variant: string) => (
  <button className={\`btn-\${variant}\`}>
    <svg className="size-5" />
  </button>
);
`;
  const report = convert(source, "Btn.tsx").check();
  assert.ok(report.unproved.some((row) => row.line === 3 && /^btn-… is a class built at run time on line 2: what it gives <svg L3>/.test(row.reason)), JSON.stringify(report.unproved));
});

test("two rules of one site reaching a component rank against each other there, so it's reported", () => {
  writeFileSync(file("items.tsx"), `export const Item = () => <li className="font-bold" />;\n`);
  const source = `import { Item } from "./items";
export const a = (
  <ul className="*:mb-2 *:last:mb-0">
    <Item />
  </ul>
);
`;
  const reasons = reachReasons(convert(source, "Items.tsx").check()).map((row) => `L${row.line} ${row.reason}`);
  assert.ok(reasons.some((reason) => reason.startsWith("L3 reaches <Item> through")), JSON.stringify(reasons));
});

test("what a reached element's comparison can't read is a row of its own", () => {
  const source = `export const a = (
  <div className="*:[margin-top:revert-layer]">
    <p className="mt-8" />
  </div>
);
`;
  const report = convert(source, "Revert.tsx").check();
  assert.ok(report.unproved.some((row) => row.line === 3 && /^<p L3>: margin-top: revert-layer/.test(row.reason) && row.site === `<p> className="mt-8"`), JSON.stringify(report.unproved));
});

test("a class nothing defines on another site is said about that site, naming the element it reaches, a row for each site on one line", () => {
  // Both divs are held (an important utility); the p converts, and their rules reach it.
  const source = `export const a = <div className="mystery [&_p]:mt-2 p-1!"><div className="mystery [&_p]:mt-4 p-1!"><p className="mt-8" /></div></div>;\n`;
  const report = convert(source, "Mystery.tsx").check();
  const rows = report.unproved.filter((row) => /\.mystery is kept/.test(row.reason));
  assert.ok(rows.every((row) => /^<p L1>: \.mystery is kept/.test(row.reason)), JSON.stringify(rows));
  assert.deepEqual(rows.map((row) => row.site).sort(), [`<div> className="mystery [&_p]:mt-2 p-1!"`, `<div> className="mystery [&_p]:mt-4 p-1!"`], JSON.stringify(report.unproved));
});

test("a straight root's own rules rank on its children where the caller gives it no class at all", () => {
  writeFileSync(
    file("cardbody3.tsx"),
    `import { cn } from "./cn";
export function CardBody({ className, children }: { className?: string; children?: unknown }) {
  return <div className={cn("space-y-4", className)}>{children}</div>;
}
`,
  );
  const source = `import { CardBody } from "./cardbody3";
export const a = (
  <CardBody>
    <p className="mt-8" />
    <p />
  </CardBody>
);
`;
  // Below utilities, the p's own mt-8 now loses to the root's space-y: 32px became 0.
  const report = convert(source, "CardBare.tsx", layered("components")).check();
  assert.ok(report.differences.some((row) => row.line === 4 && row.prop === "margin-top" && row.before === "32px" && row.after === "0"), JSON.stringify(report));
});

test("a row about a class built at run time names the site it's on", () => {
  // On the reached element itself.
  const own = convert(
    `export const a = (tone: string) => (
  <div className="space-y-4">
    <h2 className={\`text-\${tone}-600\`}>Title</h2>
    <p />
  </div>
);
`,
    "BuiltOwn.tsx",
  ).check();
  assert.ok(own.unproved.some((row) => /^text-…-600 is a class built at run time/.test(row.reason) && row.site === "<h2> className={`text-${tone}-600`}"), JSON.stringify(own.unproved));
  // On a parent whose known rules reach the element: said at the element, about the parent's site.
  const source = convert(
    `export const a = (variant: string) => (
  <div className={\`space-y-4 \${variant}:mb-2\`}>
    <p className="mt-8" />
    <p />
  </div>
);
`,
    "BuiltSource.tsx",
  ).check();
  assert.ok(source.unproved.some((row) => row.line === 3 && /^…:mb-2 is a class built at run time on line 2/.test(row.reason) && row.site === "<div> className={`space-y-4 ${variant}:mb-2`}"), JSON.stringify(source.unproved));
  // On a parent none of whose known rules reach it.
  const lone = convert(
    `export const a = (variant: string) => (
  <ul className={\`\${variant}:mb-2\`}>
    <li className="mt-8">A</li>
  </ul>
);
`,
    "BuiltLone.tsx",
  ).check();
  assert.ok(lone.unproved.some((row) => row.line === 3 && /^…:mb-2 is a class built at run time/.test(row.reason) && row.site === "<ul> className={`${variant}:mb-2`}"), JSON.stringify(lone.unproved));
});

// One row per change, however many conditions its element is under.

/** The light theme's changes on a p after a heading, whose own classes convert under a parent whose rules are held. */
const changesUnder = (rules: string, own: string, name: string) => {
  const report = convert(
    `export const a = (tone: string) => (
  <article className={\`${rules} text-\${tone}-600\`}>
    <h2>Title</h2>
    <p className="${own}">Body</p>
  </article>
);
`,
    name,
  ).check();
  return { report, rows: report.differences.filter((row) => row.line === 4 && row.theme === "light") };
};
const asText = (rows: VerifyReport["differences"]) => rows.map((row) => `${row.prop} ${row.before} -> ${row.after}`).sort();

test("a change is said once, for its own condition: a rule that sets nothing it turns on adds no condition to it", () => {
  // The parent's rule (0,1,1) beat the p's own margin; the p's Module beats it now. Padding, weight and size are others'.
  const always = changesUnder("[&_p]:mt-2 focus:[&_p]:p-4 active:[&_p]:text-lg md:[&_p]:font-bold", "mt-4", "OnceAlways.tsx");
  assert.deepEqual(asText(always.rows), ["margin-top 8px -> 16px"], JSON.stringify(always.rows));
  assert.equal(always.rows[0]!.condition, "(always)");
  const focused = changesUnder("focus:[&_p]:mt-2 active:[&_p]:p-4 md:[&_p]:font-bold", "mt-4", "OnceFocused.tsx");
  assert.deepEqual(asText(focused.rows), ["margin-top 8px -> 16px"], JSON.stringify(focused.rows));
  assert.match(focused.rows[0]!.condition, /:focus/);
  assert.doesNotMatch(focused.rows[0]!.condition, /:active|@media/);
});

test("a change whose values differ under another condition is a row of its own there", () => {
  const apart = changesUnder("focus:[&_p]:mt-2 active:[&_p]:mt-1", "mt-4", "TwiceApart.tsx");
  assert.deepEqual(asText(apart.rows), ["margin-top 4px -> 16px", "margin-top 8px -> 16px"], JSON.stringify(apart.rows));
  // One always there, and another value under a condition that only adds to it.
  const within = changesUnder("[&_p]:mt-2 focus:[&_p]:mt-1", "mt-4", "TwiceWithin.tsx");
  assert.deepEqual(asText(within.rows), ["margin-top 4px -> 16px", "margin-top 8px -> 16px"], JSON.stringify(within.rows));
  assert.ok(within.rows.some((row) => row.before === "8px" && row.condition === "(always)"), JSON.stringify(within.rows));
  assert.ok(within.rows.some((row) => row.before === "4px" && /:focus/.test(row.condition)), JSON.stringify(within.rows));
});

test("a value one rule's custom property gives another's is compared under both rules' conditions", () => {
  // One rule gives the p a shadow colour, the other a shadow that reads it: with both, the shadow before is neither's alone.
  const { rows } = changesUnder("focus:[&_p]:shadow-red-500 md:[&_p]:shadow-md", "shadow-sm", "Composed.tsx");
  assert.ok(rows.some((row) => row.prop === "box-shadow" && /:focus/.test(row.condition) && /@media/.test(row.condition)), JSON.stringify(rows));
});

test("a shorthand, and `all`, are compared with each property they set, under the conditions of both", () => {
  const margins = changesUnder("focus:[&_p]:m-2 active:[&_p]:mt-1", "mt-4", "Shorthand.tsx");
  assert.deepEqual(asText(margins.rows), ["margin-top 4px -> 16px", "margin-top 8px -> 16px"], JSON.stringify(margins.rows));
  // `all` sets the margin and the weight, which nothing else here ties together: its rows name each it gives way to.
  const { rows } = changesUnder("focus:[&_p]:[all:unset]", "mt-4 font-bold", "AllUnset.tsx");
  assert.deepEqual(asText(rows), ["all unset -> font-weight: 700", "all unset -> margin-top: 16px"], JSON.stringify(rows));
  assert.ok(rows.every((row) => /:focus/.test(row.condition)), JSON.stringify(rows));
});

test("one change in two combinations of a site is said once, for the condition that holds wherever the other does", () => {
  const under = (own: string, name: string) =>
    convert(
      `export const a = (tone: string, on: boolean) => (
  <article className={\`[&_p]:mt-2 text-\${tone}-600\`}>
    <p className={${own}}>Body</p>
  </article>
);
`,
      name,
    )
      .check()
      .differences.filter((row) => row.line === 3 && row.theme === "light");
  for (const [own, name] of [['on ? "mt-4" : "md:mt-4"', "EitherWide.tsx"], ['on ? "md:mt-4" : "mt-4"', "WideEither.tsx"]] as const) {
    const rows = under(own, name);
    assert.deepEqual(asText(rows), ["margin-top 8px -> 16px"], JSON.stringify(rows));
    assert.equal(rows[0]!.condition, "(always)");
  }
  // Each combination's own value is a change of its own.
  const two = under('on ? "mt-4" : "mt-6"', "EitherValue.tsx");
  assert.deepEqual(asText(two), ["margin-top 8px -> 16px", "margin-top 8px -> 24px"], JSON.stringify(two));
});

/** Twelve states, each with a margin of its own from a held parent: more than are combined. */
const TWELVE = ["focus", "active", "visited", "target", "checked", "disabled", "required", "invalid", "default", "indeterminate", "optional", "enabled"]
  .map((state, index) => `${state}:[&_p]:mt-${index + 1}`)
  .join(" ");

test("past ten conditions, two sides are the same only where layer, importance and the config's baseline leave the same rules winning", () => {
  /** The p's utilities against a Module written by hand, under the twelve: whether its row says it was cut short, and its changes. */
  const under = (own: string, moduleCss: string, name: string, using: typeof context) => {
    const source = (head: string, className: string) =>
      `${head}export const a = (tone: string) => (\n  <article className={\`${TWELVE} text-\${tone}-600\`}>\n    <p ${className}>Body</p>\n  </article>\n);\n`;
    const report = verify(using, {
      file: file(name),
      oldSource: source("", `className="${own}"`),
      newSource: source(`import styles from "./${name.replace(".tsx", ".module.css")}";\n`, "className={styles.c0}"),
      moduleCss: [moduleCss],
      oldModuleCss: "",
    });
    return {
      cut: report.unproved.some((row) => /^more than 10 conditions where rules reach <p L3>/.test(row.reason)),
      changes: asText(report.differences.filter((row) => row.line === 3 && row.theme === "light" && row.condition === "(always)")),
    };
  };
  const low = layered("components");
  const inLow = (decls: string) => `@layer components {\n  .c0 {\n    ${decls}\n  }\n}\n`;
  const based = { ...low, config: { ...low.config, baseline: { margin: "0" } } };

  // In a layer below the utilities', the Module's rule loses to each held one, as the p's utility did. Out of any, it wins.
  assert.deepEqual(under("mt-20", inLow("margin-top: 5rem;"), "Layer.tsx", low), { cut: false, changes: [] });
  assert.equal(under("mt-20", ".c0 {\n  margin-top: 5rem;\n}\n", "NoLayer.tsx", context).cut, true);

  // Important on both sides, it wins in every state on both; left out of the Module, the held rules win there.
  assert.deepEqual(under("mt-20!", ".c0 {\n  margin-top: 5rem !important;\n}\n", "Important.tsx", context), { cut: false, changes: [] });
  assert.equal(under("mt-20!", inLow("margin-top: 5rem;"), "NotImportant.tsx", low).cut, true);

  // The baseline's margin stands beneath the same rules on both; where the Module leaves the margin to it, that shows.
  assert.deepEqual(under("mt-20", inLow("margin-top: 5rem;"), "Based.tsx", based), { cut: false, changes: [] });
  const left = under("mt-20 font-bold", inLow("font-weight: 700;"), "LeftToBase.tsx", based);
  assert.equal(left.cut, true);
  assert.ok(left.changes.includes("margin-top 80px -> 0"), JSON.stringify(left));
});

test("more than ten conditions are said where a change may hide among them, and not where both sides give the same in each", () => {
  const rules = TWELVE;
  const cut = (own: string, name: string) => changesUnder(rules, own, name).report.unproved.filter((row) => /^more than 10 conditions where rules reach <p L4>/.test(row.reason));
  assert.equal(cut("mt-20", "CutShort.tsx").length, 1);
  // The p's own weight is none of the margins' business: the held rules rank on it as they did.
  assert.deepEqual(cut("font-bold", "NotCut.tsx"), []);
});

// What the file can't show, reported with its own kind of reason.

test("a rule reaching a component, {children}, a list of components or a spread is reported, with what it sets", () => {
  const source = `import { Title, Row } from "./parts";
export const a = (children: unknown, rows: string[], rest: object) => (
  <section>
    <div className="space-y-4">
      <Title />
    </div>
    <div className="divide-y">{children}</div>
    <ol className="*:p-2">{rows.map((row) => <Row key={row} />)}</ol>
    <div className="[&_svg]:size-4" {...rest} />
  </section>
);
`;
  const report = convert(source, "Parts.tsx").check();
  const reasons = reachReasons(report).map((row) => `L${row.line} ${row.reason}`);
  assert.ok(reasons.includes("L4 reaches <Title> through `:where(& > :not(:last-child))`: margin-block-start, margin-block-end"), JSON.stringify(reasons));
  assert.ok(reasons.some((reason) => /^L7 reaches \{children\} through `:where\(& > :not\(:last-child\)\)`: .*border-bottom-width/.test(reason)), JSON.stringify(reasons));
  assert.ok(reasons.includes("L8 reaches <Row> in {rows.map(…)} through `& > *`: padding"), JSON.stringify(reasons));
  assert.ok(reasons.includes("L9 reaches the children a spread passes through `& svg`: width, height"), JSON.stringify(reasons));
  assert.equal(report.differences.length, 0, JSON.stringify(report.differences));
});

test("several of a site's rules reaching one thing the file can't show are one row, with every property; another thing or site is its own", () => {
  const source = `import { Title } from "./parts";
export const a = (children: unknown) => (
  <section>
    <div className="[&_svg]:size-4 [&_a]:font-bold [&_a]:underline [&_p]:mt-2">
      <Title />
      {children}
    </div>
    <div className="[&_svg]:size-4">{children}</div>
  </section>
);
`;
  const rows = reachReasons(convert(source, "Several.tsx").check()).map((row) => `L${row.line} ${row.reason}`);
  const at = (start: string) => rows.filter((row) => row.startsWith(start));
  for (const what of ["<Title>", "{children}"]) {
    const [row, ...more] = at(`L4 reaches ${what} `);
    assert.deepEqual(more, [], JSON.stringify(rows));
    assert.match(row ?? "", / through 3 rules \([0-9a-f]{6}\): /, JSON.stringify(rows));
    // No property is left out: each could change there.
    for (const prop of ["width", "height", "font-weight", "text-decoration-line", "margin-top"]) assert.ok(row!.split(": ")[1]!.split(", ").includes(prop), `${prop}: ${row}`);
  }
  // Control: one rule keeps its selector.
  assert.deepEqual(at("L8 reaches {children} "), ["L8 reaches {children} through `& svg`: width, height"], JSON.stringify(rows));
});

test("a row of several rules carries a hash of them: another once one changes, the same in any order and on any line", () => {
  const row = (classes: string, name: string, above = "") => {
    const source = `import { Title } from "./parts";\n${above}export const a = (\n  <div className="${classes}">\n    <Title />\n  </div>\n);\n`;
    const [reason, ...more] = reachReasons(convert(source, name).check()).map((each) => each.reason);
    assert.deepEqual(more, []);
    const [, hash, props] = / through 2 rules \(([0-9a-f]{6})\): (.*)$/.exec(reason ?? "") ?? [];
    assert.ok(hash && props, reason ?? "no row");
    return { hash, props: props.split(", ").sort() };
  };
  const first = row("[&_svg]:size-4 [&_a]:font-bold", "Hash1.tsx");
  assert.deepEqual(row("[&_a]:font-bold [&_svg]:size-4", "Hash2.tsx", "\n// Lower down.\n"), first);
  // Another selector with the same properties, which the row's words alone don't show.
  const other = row("[&_svg]:size-4 [&_b]:font-bold", "Hash3.tsx");
  assert.deepEqual(other.props, first.props);
  assert.notEqual(other.hash, first.hash);
  // The same properties, set by the other rule.
  const swapped = row("[&_a]:size-4 [&_svg]:font-bold", "Hash4.tsx");
  assert.deepEqual(swapped.props, first.props);
  assert.notEqual(swapped.hash, first.hash);
});

test("a held rule reaching what the file can't show is not reported: nothing moved there", () => {
  const source = `import { Title } from "./parts";
export const a = (tone: string) => (
  <div className={\`space-y-4 text-\${tone}-600\`}>
    <Title />
    <p className="mt-2">x</p>
  </div>
);
`;
  const report = convert(source, "Held.tsx").check();
  assert.deepEqual(reachReasons(report), []);
  assert.deepEqual(report.differences, []);
});

test("a component given its own classes here is reported when they move, though the parent's rule is held", () => {
  const source = `import { Title } from "./parts";
export const a = (tone: string) => (
  <div className={\`space-y-4 text-\${tone}-600\`}>
    <Title className="mt-8" />
  </div>
);
`;
  const reasons = reachReasons(convert(source, "Given.tsx").check()).map((row) => `L${row.line} ${row.reason}`);
  assert.ok(reasons.includes("L3 reaches <Title> through `:where(& > :not(:last-child))`: margin-block-start, margin-block-end"), JSON.stringify(reasons));
});

// `<ancestor> &` is the element itself, in a state.

test("in-* is read as a state of the element itself, with the same weight", () => {
  const [moved] = asElementConditions([{ at: [], states: [], subject: ":where([data-open]) &", decls: [{ prop: "padding", value: "0.5rem" }], order: 0 }]);
  assert.deepEqual(moved!.states, [":is(:where([data-open]) *)"]);
  assert.equal(moved!.subject, "");
  const [dark] = asElementConditions([{ at: [], states: [], subject: ".dark &", decls: [], order: 0 }]);
  assert.equal(specificity(writeSelector(dark!.states, dark!.subject)), specificity(".dark .x"));
  const [sibling] = asElementConditions([{ at: [], states: [], subject: " + &", decls: [], order: 0 }]);
  assert.equal(specificity(writeSelector(sibling!.states, sibling!.subject)), specificity(".x + .x"));
  // A rule reaching another element stays one.
  const [child] = asElementConditions([{ at: [], states: [], subject: ":where(& > :not(:last-child))", decls: [], order: 0 }]);
  assert.equal(child!.subject, ":where(& > :not(:last-child))");
});

test("an in-* rule printed before the element's own padding is a difference", () => {
  const { draft, check } = convert(`export const a = <div className="p-4 in-data-[open]:p-2" />;\n`, "In.tsx");
  provedClean(check());
  const reordered = draft.moduleCss.replace(/^\.c0 \{\n {2}padding: 1rem;\n([\s\S]*)\}\n$/, (_: string, rest: string) => `.c0 {\n${rest}}\n.c0 {\n  padding: 1rem;\n}\n`);
  assert.notEqual(reordered, draft.moduleCss);
  const report = check(reordered);
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && /data-open/.test(row.condition) && row.before === "8px" && row.after === "16px"), JSON.stringify(report));
});

test("factoring keeps an in-* rule after the element's own padding", () => {
  const source = `export const A = () => <div className="in-data-[open]:p-2 m-2 text-sm font-bold rounded underline" />;
export const B = () => <div className="p-4 in-data-[open]:p-2 m-2 text-sm font-bold rounded underline" />;
`;
  provedClean(convert(source, "InFactor.tsx").check());
});

// Components read from their own files: one whose root sets none of what the rule sets isn't reported.

test("a component whose root sets none of what the rule sets, in any state, is not reported; one that does is", () => {
  writeFileSync(
    file("cards.tsx"),
    `import { cn } from "./cn";
export function Plain({ className }: { className?: string }) {
  return <section className={cn("font-bold hover:underline", className)} />;
}
export const Spaced = ({ className }: { className?: string }) => <section className={cn("mt-8", className)} />;
export function Framed() {
  return <section className="hover:border-t-2" />;
}
`,
  );
  const source = `import { Plain, Spaced, Framed } from "./cards";
const Local = () => <article className="text-sm" />;
export const a = (
  <main>
    <div className="space-y-4">
      <Plain />
      <Local />
    </div>
    <div className="space-y-2">
      <Spaced />
      <p />
    </div>
    <div className="divide-y">
      <Framed />
      <p />
    </div>
    <div className="space-y-6">
      <Plain className="mb-1" />
      <p />
    </div>
    <div className="space-y-8">
      <Spaced />
    </div>
  </main>
);
`;
  const reasons = reachReasons(convert(source, "Cards.tsx").check()).map((row) => `L${row.line} ${row.reason}`);
  assert.ok(!reasons.some((reason) => reason.startsWith("L5 ")), JSON.stringify(reasons));
  assert.ok(reasons.includes("L9 reaches <Spaced> through `:where(& > :not(:last-child))`: margin-block-start, margin-block-end"), JSON.stringify(reasons));
  assert.ok(reasons.some((reason) => reason.startsWith("L13 reaches <Framed> through")), JSON.stringify(reasons));
  // What the caller gives it counts too.
  assert.ok(reasons.some((reason) => reason.startsWith("L17 reaches <Plain> through")), JSON.stringify(reasons));
  // The last child: `:not(:last-child)` never reaches it.
  assert.ok(!reasons.some((reason) => reason.startsWith("L21 ")), JSON.stringify(reasons));
});

test("a component whose root tag the rule's selector can't match is not reported", () => {
  writeFileSync(file("boxes.tsx"), `export const Box = () => <div className="size-8" />;\n`);
  const source = `import { Box } from "./boxes";
export const a = (
  <button className="[&>svg]:size-4">
    <Box />
  </button>
);
`;
  assert.deepEqual(reachReasons(convert(source, "Boxes.tsx").check()), []);
});

test("a passThrough component is compared as the one element its className lands on", () => {
  const using = { ...context, config: { ...context.config, passThrough: ["Anchor"] } };
  const source = `import { Anchor } from "@example/widgets";
export const a = (tone: string) => (
  <nav className="space-x-4">
    <Anchor className={\`ml-8 text-\${tone}-600\`} />
    <p />
  </nav>
);
`;
  const report = convert(source, "Nav.tsx", using).check();
  assert.deepEqual(reachReasons(report), []);
  assert.ok(report.differences.some((row) => row.line === 4 && row.prop === "margin-left" && row.before === "32px"), JSON.stringify(report));
  // The component may add a class of its own to the one it's given.
  const adding = convert(
    `import { Anchor } from "@example/widgets";\nexport const a = (tone: string) => (\n  <nav className={\`[&>:where(.dense_.tile)]:mt-4 text-\${tone}-600\`}>\n    <Anchor className="mt-2" />\n  </nav>\n);\n`,
    "Nav3.tsx",
    using,
  ).check();
  assert.ok(adding.differences.some((row) => row.line === 4 && row.prop === "margin-top" && row.before === "16px" && row.after === "8px"), JSON.stringify(adding));
  // It may render something of its own beside the children it's given.
  const beside = convert(
    `import { Anchor } from "@example/widgets";\nexport const a = (tone: string) => (\n  <nav className={\`[&_p:where(h2+*)]:mt-4 text-\${tone}-600\`}>\n    <Anchor className="ml-2">\n      <p className="mt-2">x</p>\n    </Anchor>\n  </nav>\n);\n`,
    "Nav4.tsx",
    using,
  ).check();
  assert.ok(beside.differences.some((row) => row.line === 5 && row.prop === "margin-top" && row.before === "16px" && row.after === "8px"), JSON.stringify(beside));
  // Not listed, it's a component the file can't show.
  const reasons = reachReasons(convert(source, "Nav2.tsx").check()).map((row) => `L${row.line} ${row.reason}`);
  assert.deepEqual(reasons, ["L3 reaches <Anchor> through `:where(& > :not(:last-child))`: margin-inline-start, margin-inline-end"]);
});

test("an element rendered in two places is reached by each parent's rule only where it is", () => {
  const source = `export const a = (tone: string) => {
  const title = <h2 className={\`mt-8 text-\${tone}-600\`}>Title</h2>;
  return (
    <main>
      <div className="space-y-4">
        {title}
        <p />
      </div>
      <div className="[&>h2]:mt-1">{title}</div>
    </main>
  );
};
`;
  const report = convert(source, "Twice.tsx").check();
  // Under the space-y parent alone, the held mt-8 loses to the now unlayered :where() rule.
  assert.ok(report.differences.some((row) => row.line === 2 && row.prop === "margin-top" && row.before === "32px" && row.after === "0" && !/L9/.test(row.condition)), JSON.stringify(report.differences));
});

test("a rule on a component that renders the caller's children straight reaches those children, compared exactly", () => {
  writeFileSync(
    file("panel.tsx"),
    `import { cn } from "./cn";
export const PanelBody = ({ className, ...props }: { className?: string }) => <div className={cn("p-6", className)} {...props} />;
export function PanelHead({ className, children }: { className?: string; children?: unknown }) {
  return <header className={cn("p-2", className)}>{children}<hr /></header>;
}
`,
  );
  const source = `import { PanelBody, PanelHead } from "./panel";
export const a = (tone: string) => (
  <main>
    <PanelBody className="space-y-4">
      <h2 className={\`mt-8 text-\${tone}-600\`}>Title</h2>
      <p />
    </PanelBody>
    <PanelHead className="space-y-2">
      <p />
    </PanelHead>
  </main>
);
`;
  const report = convert(source, "Panel.tsx").check();
  const reasons = reachReasons(report).map((row) => `L${row.line} ${row.reason}`);
  assert.ok(!reasons.some((reason) => reason.startsWith("L4 ")), JSON.stringify(reasons));
  assert.ok(report.differences.some((row) => row.line === 5 && row.prop === "margin-top" && row.before === "32px"), JSON.stringify(report.differences));
  // One that renders something of its own beside them is still reported.
  assert.ok(reasons.includes("L8 reaches what <PanelHead> renders through `:where(& > :not(:last-child))`: margin-block-start, margin-block-end"), JSON.stringify(reasons));
});
