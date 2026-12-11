// The replay as a gate, and what a migration takes on a person's word or the project's own merge: each test
// is a way a conversion could ship past the gate, or a site the proof must read as a browser does, beside a
// control. Synthetic projects in a scratch folder.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import ts from "typescript";
import { emptyTables, readTokens } from "../src/css/sheet.ts";
import { settleUnproved, siteKey, type AcceptRequest, type MigrateConfig } from "../src/migrate/config.ts";
import { loadMerge, loadOracle, type Oracle } from "../src/migrate/oracle.ts";
import { refuseFindings, replay, type ReplayOptions, type ReplayReport } from "../src/migrate/replay.ts";
import { hashedNamesMerge, translate } from "../src/migrate/translate.ts";
import { verify } from "../src/migrate/verify.ts";

const repo = resolve(import.meta.dirname, "..");
// Their own names: the other test files run at the same time and write theirs.
const themeFile = join(repo, "test", ".gate-theme.tmp.css");
const bodyTheme = join(repo, "test", ".gate-body.tmp.css");
const mergeModule = join(repo, "test", ".gate-merge.tmp.mjs");
const scratch = mkdtempSync(join(tmpdir(), "downwash-gate-"));

// The project's stylesheet: a class Tailwind also knows (`container`), with a rule of the project's own.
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
.container { padding: 3rem; }
.wide { margin-inline: 3rem; }
.btn { @apply px-4; }
`;

type Context = Parameters<typeof replay>[0];
let context: Context;
let bodyOracle: Oracle;

before(async () => {
  writeFileSync(themeFile, THEME);
  writeFileSync(bodyTheme, `@import "tailwindcss";\n@theme { --text-body: 0.9375rem; --text-body--line-height: 1.4; }\n`);
  writeFileSync(mergeModule, `import { extendTailwindMerge } from "tailwind-merge";\nexport const cn = extendTailwindMerge({ extend: { theme: { text: ["body"] } } });\n`);
  const config: MigrateConfig = {
    root: scratch,
    stylesheet: themeFile,
    tokens: [themeFile],
    scales: false,
    mergeFunctions: ["cn"],
    joinFunctions: ["clsx"],
  };
  const tables = readTokens(config.tokens, scratch);
  context = { config, oracle: await loadOracle({ root: repo, stylesheet: themeFile }), typescript: ts, tables, oldTables: readTokens([themeFile], scratch, emptyTables()) };
  bodyOracle = await loadOracle({ root: repo, stylesheet: bodyTheme });
});

after(() => {
  for (const path of [themeFile, bodyTheme, mergeModule]) rmSync(path, { force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const withConfig = (extra: Partial<MigrateConfig>, base: Context = context): Context => ({ ...base, config: { ...base.config, ...extra } });

/** A project of its own under the scratch folder: its files, and a replay over them. */
function project(name: string, files: Record<string, string>) {
  const dir = join(scratch, name);
  const paths: Record<string, string> = {};
  for (const [path, source] of Object.entries(files)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    paths[path] = file;
  }
  const run = (options: Partial<ReplayOptions> = {}, using = context): ReplayReport => replay(using, { files: Object.values(paths), ...options });
  return { dir, paths, run };
}

function lineOf(source: string, piece: string): number {
  const at = source.indexOf(piece);
  assert.ok(at >= 0, `${piece} isn't in the source`);
  return source.slice(0, at).split("\n").length;
}

const show = (value: unknown) => JSON.stringify(value, null, 1);
const head = `import { cn } from "../lib";\n`;
const PAGE = `import { Pill } from "../ui/pill";\nexport function Page() {\n  return <Pill className="text-[10px]">a</Pill>;\n}\n`;

// A component's class prop, however it reads it.

test("a component that destructures its props in its body is replayed like one that does in its parameter", () => {
  const plain = project("body", {
    "ui/pill.tsx": `${head}export function Pill(props: { className?: string; children?: React.ReactNode }) {\n  const { className, children } = props;\n  return <span className={cn("rounded-full px-2 text-xs", className)}>{children}</span>;\n}\n`,
    "app/Page.tsx": PAGE,
  }).run();
  assert.deepEqual(plain.components.map((row) => [row.name, row.sites.length]), [["Pill", 1]], show(plain.components));
  assert.equal(plain.findings.length, 1, show(plain));
  assert.ok(plain.findings[0]!.changes.some((change) => change.prop === "line-height"));

  // Inside forwardRef, with a rest the class prop was taken out of: the rest's spread doesn't carry it.
  const forwarded = project("forward-ref", {
    "ui/pill.tsx": `import * as React from "react";\n${head}export const Pill = React.forwardRef<HTMLSpanElement, { className?: string }>((props, ref) => {\n  const { className, ...rest } = props;\n  return <span ref={ref} className={cn("rounded-full px-2 text-xs", className)} {...rest} />;\n});\n`,
    "app/Page.tsx": PAGE,
  }).run();
  assert.deepEqual(forwarded.components.map((row) => [row.name, row.sites.length, row.spread]), [["Pill", 1, false]], show(forwarded.components));
  assert.equal(forwarded.findings.length, 1, show(forwarded));
  assert.deepEqual(forwarded.notFollowed, []);

  // A rest of the parameter's own destructuring holds the class prop too: `props.className` through it.
  const rest = project("param-rest", {
    "ui/pill.tsx": `${head}export function Pill({ tone, ...props }: { tone?: string; className?: string }) {\n  return <span data-tone={tone} className={cn("rounded-full px-2 text-xs", props.className)} />;\n}\n`,
    "app/Page.tsx": PAGE,
  }).run();
  assert.equal(rest.findings.length, 1, show(rest));
});

test("a read of the class prop the replay can't follow is listed, and the gate holds the caller, and the component with its side", () => {
  const PILL = `${head}export function Pill(props: { className?: string }) {\n  const { className } = props;\n  return (\n    <span className={cn("rounded-full px-2", className)}>\n      <i className={cn("text-xs", props["className"])} />\n    </span>\n  );\n}\n`;
  const { paths, run } = project("second-read", { "ui/pill.tsx": PILL, "app/Page.tsx": PAGE });
  const report = run();
  const open = report.notFollowed.filter((row) => row.reason === "opaque");
  assert.equal(open.length, 1, show(report.notFollowed));
  assert.match(open[0]!.detail, /props\["className"\]/);
  assert.deepEqual(open[0]!.site, { line: lineOf(PAGE, "className="), attribute: "className" });
  // Callers by default: the caller is held, the component isn't.
  const callers = withConfig({ refuse: refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed }) });
  assert.equal(translate(callers, paths["app/Page.tsx"]!, PAGE).refused.length, 1);
  const unheld = translate(context, paths["ui/pill.tsx"]!, PILL).refused;
  assert.deepEqual(translate(callers, paths["ui/pill.tsx"]!, PILL).refused, unheld);
  // With the components' side, the component's sites the classes reach are held too.
  const both = withConfig({ refuse: refuseFindings(report.findings, { root: scratch, sides: ["caller", "component"], unresolved: report.notFollowed }) });
  const held = translate(both, paths["ui/pill.tsx"]!, PILL).refused;
  assert.ok(held.some((row) => /held by the replay/.test(row.reason)), show(held));
});

test("a second destructuring of the class prop in the component's body is listed as a read the replay doesn't follow", () => {
  const PILL = `${head}export function Pill(props: { className?: string }) {\n  const { className } = props;\n  const { className: extra } = props;\n  return (\n    <span className={cn("rounded-full px-2", className)}>\n      <i className={cn("text-xs", extra)} />\n    </span>\n  );\n}\n`;
  const report = project("second-destructuring", { "ui/pill.tsx": PILL, "app/Page.tsx": PAGE }).run();
  assert.ok(report.notFollowed.some((row) => row.reason === "opaque" && /className: extra/.test(row.detail)), show(report.notFollowed));
});

test("a class neither sheet defines, flowing into a converting component, is listed unmodelled with the component's sites", () => {
  const SLIDE = `${head}export function Slide({ className }: { className?: string }) {\n  return <div className={cn("flex-none", className)} />;\n}\n`;
  const report = project("vendor-class", {
    "ui/slide.tsx": SLIDE,
    "app/Page.tsx": `import { Slide } from "../ui/slide";\nexport function Page() {\n  return <Slide className="reel__slide basis-full" />;\n}\n`,
    "app/Only.tsx": `import { Slide } from "../ui/slide";\nexport function Only() {\n  return <Slide className="reel__slide" />;\n}\n`,
  }).run();
  const rows = report.notFollowed.filter((row) => row.reason === "unmodelled" && /\.reel__slide/.test(row.detail));
  assert.deepEqual([...new Set(rows.map((row) => row.file))].sort(), ["vendor-class/app/Only.tsx", "vendor-class/app/Page.tsx"], show(report.notFollowed));
  assert.ok(rows.every((row) => row.componentSites?.some((site) => site.file === "vendor-class/ui/slide.tsx")), show(rows));
});

test("a class nothing defines is listed, and the rest of the element is still replayed", () => {
  const SLIDE = `${head}export function Slide({ className }: { className?: string }) {\n  return <div className={cn("flex-none", className)} />;\n}\n`;
  // Its vendor sheet (say .reel__slide { min-width: 0 }) is one the replay doesn't read.
  const slides = project("vendor-kept", {
    "ui/slide.tsx": SLIDE,
    "app/Page.tsx": `import { Slide } from "../ui/slide";\nexport function Page() {\n  return <Slide className="reel__slide basis-full" />;\n}\n`,
  }).run();
  assert.ok(slides.notFollowed.some((row) => row.reason === "unmodelled" && /\.reel__slide/.test(row.detail)), show(slides.notFollowed));
  assert.ok(slides.findings.some((finding) => finding.changes.some((change) => change.prop === "flex-basis")), show(slides.findings));
  // A component whose own string holds one keeps its findings, for every caller.
  const TRACK = `${head}export function Track({ className }: { className?: string }) {\n  return <div className={cn("reel__track flex", className)} />;\n}\n`;
  const tracks = project("vendor-own", {
    "ui/track.tsx": TRACK,
    "app/A.tsx": `import { Track } from "../ui/track";\nexport const A = () => <Track className="block" />;\n`,
    "app/B.tsx": `import { Track } from "../ui/track";\nexport const B = () => <Track className="hidden" />;\n`,
  }).run();
  assert.deepEqual([...new Set(tracks.findings.map((finding) => finding.file))].sort(), ["vendor-own/app/A.tsx", "vendor-own/app/B.tsx"], show(tracks.findings));
});

test("a hold saved with spaces in its key still holds its site", () => {
  const SOURCE = `import { cn } from "../lib";\nimport { Pill } from "../ui/pill";\nexport const Page = (on: boolean) => <Pill className={cn("text-[10px]", on && "font-bold")} />;\n`;
  const { paths } = project("saved-key", { "app/Page.tsx": SOURCE });
  // A finding as an earlier report saved it: its key with the spaces the source has, on a line that has moved.
  const saved = {
    file: "saved-key/app/Page.tsx",
    line: 9,
    prop: "className",
    component: "Pill",
    componentFile: "saved-key/ui/pill.tsx",
    componentLine: 2,
    classes: { caller: "text-[10px] font-bold", component: "" },
    scenarios: ["caller"],
    changes: [],
    fix: "",
    siteKey: `<Pill> className={cn("text-[10px]", on && "font-bold")}`,
  };
  const held = withConfig({ refuse: refuseFindings([saved], { root: scratch }) });
  assert.equal(translate(held, paths["app/Page.tsx"]!, SOURCE).refused.length, 1);
});

test("a value the replay can't compare is listed unmodelled", () => {
  const ITEM = `${head}export function Item({ className }: { className?: string }) {\n  return <div className={cn("p-2", className)} />;\n}\n`;
  const report = project("revert", {
    "ui/item.tsx": ITEM,
    "app/Page.tsx": `import { Item } from "../ui/item";\nexport function Page() {\n  return <Item className="[margin-top:revert-layer]" />;\n}\n`,
  }).run();
  assert.ok(report.notFollowed.some((row) => row.reason === "unmodelled" && /revert-layer/.test(row.detail)), show(report.notFollowed));
});

test("the replay reads an @apply in the project's stylesheet, and a caller passing only the project's class", () => {
  const ITEM = `${head}export function Item({ className }: { className?: string }) {\n  return <div className={cn("px-2", className)} />;\n}\n`;
  // .btn's applied padding (unlayered) beat px-2 before; the component's unlayered Module, later, beats it now.
  const report = project("applied", {
    "ui/item.tsx": ITEM,
    "app/Page.tsx": `import { Item } from "../ui/item";\nexport function Page() {\n  return <Item className="btn" />;\n}\n`,
  }).run();
  assert.ok(report.findings.some((finding) => finding.changes.some((change) => change.prop === "padding-left" && change.before === "16px" && change.after === "8px")), show(report.findings));
});

test("replay --strict fails on a caller of a component that destructures its props in its body", () => {
  const dir = mkdtempSync(join(repo, "test", ".cli-gate-"));
  try {
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    write("theme.css", `@import "tailwindcss";\n`);
    write("downwash.config.mjs", `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"] } };\n`);
    write("ui/pill.tsx", `${head}export function Pill(props: { className?: string; children?: React.ReactNode }) {\n  const { className, children } = props;\n  return <span className={cn("rounded-full px-2 text-xs", className)}>{children}</span>;\n}\n`);
    write("app/Page.tsx", PAGE);
    const git = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
    assert.equal(git.status, 0, git.stderr);
    assert.equal(spawnSync("git", ["add", "-A"], { cwd: dir }).status, 0);
    const cli = spawnSync(process.execPath, [join(repo, "src", "cli.ts"), "replay", "app/Page.tsx", "--strict", "--config", join(dir, "downwash.config.mjs")], { cwd: dir, encoding: "utf8" });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    assert.match(cli.stdout, /FAIL app\/Page\.tsx:3 <Pill>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Holds keyed by the site, which a migration's own edits leave as it is.

test("a second migrate run with the same replay report still holds the site, and leaves its note as it was", () => {
  const PANEL_PAGE = `import { Panel } from "../ui/panel";
export function Page() {
  return (
    <>
      <div className="m-2" />
      <Panel className="rounded-2xl" />
    </>
  );
}
`;
  const { paths, run } = project("stale", {
    "ui/panel.tsx": `${head}export function Panel({ className }: { className?: string }) {\n  return <div className={cn("p-4 sm:rounded-lg", className)} />;\n}\n`,
    "app/Page.tsx": PANEL_PAGE,
  });
  const report = run();
  assert.equal(report.findings.length, 1, show(report));
  const refuse = refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed });
  const held = withConfig({ refuse });
  const first = translate(held, paths["app/Page.tsx"]!, PANEL_PAGE);
  assert.deepEqual(first.refused.map((row) => row.classes), ["rounded-2xl"]);
  assert.match(first.output, /import styles from "\.\/Page\.module\.css";/);
  // The import moved the held site down a line; it's still held, and nothing changes.
  writeFileSync(paths["app/Page.tsx"]!, first.output);
  writeFileSync(first.moduleFile, first.moduleCss);
  const second = translate(held, paths["app/Page.tsx"]!, first.output);
  assert.deepEqual(second.refused.map((row) => row.classes), ["rounded-2xl"]);
  assert.equal(second.output, first.output);
  assert.equal(second.output.match(/Left as written on purpose/g)?.length, 1);
});

test("a site that converts loses the note an earlier run left above it; one still held keeps a current note", () => {
  const SOURCE = `export function Page() {
  return (
    <>
      <div
        // Left as written on purpose (downwash): held by the replay: an old reason
        className="p-4"
      />
      <p /* Left as written on purpose (downwash): held by the replay: an old reason */ className="m-2" />
      <i
        // Left as written on purpose (downwash): held by the replay: an old reason
        className="p-1"
      />
      <b
        // Left as written on purpose (downwash): held by the replay: an old reason
        className={sheet.done}
      />
    </>
  );
}
`;
  const file = join(scratch, "notes", "Page.tsx");
  mkdirSync(dirname(file), { recursive: true });
  const refuse = (node: ts.Node, sourceFile: ts.SourceFile) => (node.getText(sourceFile).includes("p-1") ? "held: a reason of now" : undefined);
  const draft = translate(withConfig({ refuse }), file, SOURCE);
  assert.deepEqual(draft.refused.map((row) => row.classes), ["p-1"]);
  assert.equal(draft.output.match(/Left as written on purpose/g)?.length, 1, draft.output);
  assert.match(draft.output, /\/\/ Left as written on purpose \(downwash\): held: a reason of now\n {8}className="p-1"/);
  assert.match(draft.output, /<div\n {8}className=\{styles\.c\d\}/);
  assert.match(draft.output, /<p className=\{styles\.c\d\} \/>/);
});

test("two class props held on one line are both held", () => {
  const PAGE_TWO = `import { Btn } from "../ui/btn";
export function Page() {
  return <Btn className="rounded-2xl" iconClassName="rounded-2xl" />;
}
`;
  const { paths, run } = project("same-line", {
    "ui/btn.tsx": `${head}export function Btn({ className, iconClassName }: { className?: string; iconClassName?: string }) {
  return (
    <button className={cn("p-4 sm:rounded-lg", className)}>
      <i className={cn("size-4 sm:rounded-lg", iconClassName)} />
    </button>
  );
}
`,
    "app/Page.tsx": PAGE_TWO,
  });
  const report = run({ classProps: ["className", "iconClassName"] });
  assert.equal(report.findings.length, 2, show(report.findings));
  const refuse = refuseFindings(report.findings, { root: scratch });
  const draft = translate(withConfig({ refuse }), paths["app/Page.tsx"]!, PAGE_TWO);
  assert.equal(draft.refused.length, 2, show(draft.refused));
  assert.deepEqual(draft.rules, []);
});

test("a hold names its site by the element and the attribute as written", () => {
  const source = `export const a = <Pill className="text-[10px]"\n   tone="x" />;\n`;
  const sourceFile = ts.createSourceFile("a.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const keys: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node)) keys.push(siteKey(node, sourceFile, ts));
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.deepEqual(keys, [`<Pill> className="text-[10px]"`, `<Pill> tone="x"`]);
});

test("a hold's key reads alike whatever a formatter does to the site's whitespace", () => {
  const key = (source: string) => {
    const sourceFile = ts.createSourceFile("a.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let found = "";
    const visit = (node: ts.Node) => {
      if (ts.isJsxAttribute(node)) found = siteKey(node, sourceFile, ts);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return found;
  };
  const formatted = key(`export const a = <Pill className={cn(\n  "a  b",\n  c,\n)} />;\n`);
  assert.equal(formatted, key(`export const a = <Pill className={cn("a b", c,)} />;\n`));
  assert.equal(formatted, `<Pill> className={cn("a b",c,)}`);
});

test("accept is asked only about a row that couldn't be compared, and only about the one site that row is about", () => {
  const requests: AcceptRequest[] = [];
  const using = withConfig({
    accept: (request) => {
      requests.push(request);
      return "vouched";
    },
  });
  const file = join(scratch, "accept-rows", "Rows.tsx");
  mkdirSync(dirname(file), { recursive: true });
  const oldSource = `export const a = <><div className="p-4" /><p className="m-2" /></>;\n`;
  // The p's plain classes change: a change, never put to accept. The div gains a data attribute: something not
  // compared, on the div's line in the file as it was (line 1), not the new file's (line 2).
  const newSource = `import styles from "./Rows.module.css";\nexport const a = <><div data-tone="calm" className={styles.c0} /><p className="m-2 extra" /></>;\n`;
  const report = verify(using, { file, oldSource, newSource, moduleCss: [".c0 {\n  padding: 1rem;\n}\n"], oldModuleCss: "" });
  const settled = settleUnproved(using.config, ts, { file, source: oldSource, unproved: report.unproved });
  assert.ok(settled.open.some((row) => row.kind === "change" && /^plain classes changed/.test(row.reason)), show(settled));
  assert.deepEqual(
    requests.map((request) => [request.line, request.sites, request.reason.split(":")[0]]),
    [[1, ['<div> className="p-4"'], 'data-tone="calm" is added']],
    show(requests),
  );
  assert.equal(settled.accepted.length, 1, show(settled));
});

// The components' side: every site whose conversion ships a finding.

test("with the components' side, the gate holds a component whose own conversion ships the finding; by default it holds callers only", () => {
  const ITEM = `${head}export function Item({ className }: { className?: string }) {\n  return <div className={cn("absolute inset-0", className)} />;\n}\n`;
  const { paths, run } = project("gate-sides", {
    "ui/item.tsx": ITEM,
    "app/Page.tsx": `import { Item } from "../ui/item";\nexport function Page() {\n  return <Item className="top-2" />;\n}\n`,
  });
  const report = run();
  assert.equal(report.findings.length, 1, show(report));
  assert.ok(report.findings[0]!.scenarios.includes("component"), show(report.findings[0]!.scenarios));
  const both = withConfig({ refuse: refuseFindings(report.findings, { root: scratch, sides: ["caller", "component"], unresolved: report.notFollowed }) });
  const draft = translate(both, paths["ui/item.tsx"]!, ITEM);
  assert.equal(draft.refused.length, 1, show(draft));
  assert.match(draft.refused[0]!.reason, /held by the replay: its caller gate-sides\/app\/Page\.tsx:3/);
  // Callers only, the default: the component stays free.
  const callersOnly = withConfig({ refuse: refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed }) });
  assert.deepEqual(translate(callersOnly, paths["ui/item.tsx"]!, ITEM).refused, []);
});

test("a component a caller passes classes the replay can't read is held with the caller, on the components' side", () => {
  const ITEM = `${head}export function Item({ className }: { className?: string }) {\n  return <div className={cn("p-4", className)} />;\n}\n`;
  const { paths, run } = project("opaque-caller", {
    "ui/item.tsx": ITEM,
    "app/Opaque.tsx": `import { Item } from "../ui/item";\nexport function Opaque({ extra }: { extra: string }) {\n  return <Item className={extra} />;\n}\n`,
  });
  const report = run();
  assert.equal(report.notFollowed.length, 1, show(report.notFollowed));
  assert.deepEqual(report.notFollowed[0]!.componentSites?.map((row) => [row.file, row.line]), [["opaque-caller/ui/item.tsx", 3]]);
  const both = withConfig({ refuse: refuseFindings(report.findings, { root: scratch, sides: ["caller", "component"], unresolved: report.notFollowed }) });
  const draft = translate(both, paths["ui/item.tsx"]!, ITEM);
  assert.equal(draft.refused.length, 1, show(draft));
  assert.match(draft.refused[0]!.reason, /a path not followed/);
  // Callers only: the component isn't held.
  const callers = withConfig({ refuse: refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed }) });
  assert.deepEqual(translate(callers, paths["ui/item.tsx"]!, ITEM).refused, []);
});

// A class the project's stylesheet names stays the project's.

test("a class the project's stylesheet names stays as written, though Tailwind knows the name, and the proof puts its rule on both sides", () => {
  const file = join(scratch, "keep", "Cont.tsx");
  mkdirSync(dirname(file), { recursive: true });
  const source = `export const a = <div className="wide container p-4" />;\n`;
  const draft = translate(context, file, source);
  assert.match(draft.output, /className=\{`\$\{styles\.c0\} wide container`\}/, draft.output);
  assert.doesNotMatch(draft.moduleCss, /max-width|width:/);
  const report = verify(context, { file, oldSource: source, newSource: draft.output, moduleCss: [draft.moduleCss], oldModuleCss: draft.moduleBefore });
  // The project's .container sets padding too, unlayered: it beat p-4's utility, and loses to the new rule.
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.before === "48px" && row.after === "16px"), show(report));
  // A control where nothing the project says competes: it proves.
  const quiet = `export const b = <div className="container m-4" />;\n`;
  const control = translate(context, file, quiet);
  const proof = verify(context, { file, oldSource: quiet, newSource: control.output, moduleCss: [control.moduleCss], oldModuleCss: control.moduleBefore });
  assert.deepEqual([proof.differences, proof.unproved, proof.proved], [[], [], 1], show(proof));
  // The replay leaves it on the element too: a caller's `container` isn't one of the classes it converts, so no
  // scenario has the caller converting; the component's conversion, against the project's rule, still shows.
  const replayed = project("keep-replay", {
    "ui/box.tsx": `${head}export function Box({ className }: { className?: string }) {\n  return <div className={cn("p-2", className)} />;\n}\n`,
    "app/Page.tsx": `import { Box } from "../ui/box";\nexport function Page() {\n  return <Box className="container" />;\n}\n`,
  }).run();
  assert.ok(replayed.findings.every((finding) => finding.scenarios.every((scenario) => scenario === "component")), show(replayed.findings));
});

// The project's own merge.

test("the merge comes from the config: a project's extended tailwind-merge keeps a size it was taught", async () => {
  const plain = await loadOracle({ root: repo, stylesheet: bodyTheme });
  const { cn } = (await import(pathToFileURL(mergeModule).href)) as { cn: (classes: string) => string };
  const taught = await loadOracle({ root: repo, stylesheet: bodyTheme, merge: cn });
  assert.equal(plain.merge("text-body text-red-500"), "text-red-500");
  assert.equal(taught.merge("text-body text-red-500"), "text-body text-red-500");
  assert.equal(bodyOracle.merge("text-body text-red-500"), "text-red-500");
  // The same, loaded from a module the config names.
  const loaded = await loadMerge(repo, { module: mergeModule, export: "cn" });
  assert.equal(loaded("text-body text-red-500"), "text-body text-red-500");
  await assert.rejects(loadMerge(repo, { module: mergeModule, export: "missing" }), /exports no function called missing/);

  const file = join(scratch, "merge", "Body.tsx");
  mkdirSync(dirname(file), { recursive: true });
  const source = `import { cn } from "./cn";\nexport const a = (extra?: string) => <p className={cn("text-body text-red-500", extra)} />;\n`;
  const base = { ...context, oldTables: readTokens([bodyTheme], scratch, emptyTables()), config: { ...context.config, stylesheet: bodyTheme, tokens: [bodyTheme] } };
  const draft = translate({ ...base, oracle: taught }, file, source);
  assert.match(draft.moduleCss, /font-size: 0\.9375rem/, draft.moduleCss);
  assert.doesNotMatch(translate({ ...base, oracle: plain }, file, source).moduleCss, /font-size/);
});

test("where the merge reads the Module's hashed names as utilities, sites whose classes meet in a merging call keep them", () => {
  const SOURCE = `import { cn } from "./cn";
import { Input } from "./input";
export const a = (on: boolean) => (
  <>
    <div className={cn("p-4", on && "text-sm")} />
    <Input className="p-2" />
    <div className="m-4" />
    <div className={cn("m-2 font-bold")} />
  </>
);
`;
  assert.match(hashedNamesMerge(context.oracle, "text-field.module.css") ?? "", /text-field-module__k3Xq9a__c0/);
  assert.equal(hashedNamesMerge(context.oracle, "card.module.css"), undefined);
  const dir = join(scratch, "hashed");
  mkdirSync(dir, { recursive: true });
  const field = translate(context, join(dir, "text-field.tsx"), SOURCE);
  assert.deepEqual(field.refused.map((row) => row.line).sort((a, b) => a - b), [5, 6], show(field.refused));
  assert.match(field.refused[0]!.reason, /reads as a utility/);
  assert.ok(field.rules.some((rule) => rule.uses.some((use) => use.classes === "m-4")));
  assert.ok(field.rules.some((rule) => rule.uses.some((use) => use.classes === "m-2 font-bold")));
  // A file whose Module names the merge leaves alone: everything converts.
  assert.deepEqual(translate(context, join(dir, "card.tsx"), SOURCE).refused, []);
});

// One class per element, and who else reads the class.

test("one class per element: a re-exported Module, and a reader in build/ or a dot-folder, keep the second class", () => {
  const THING = (extra: string) => `import { cn } from "./cn";\nimport styles from "./Thing.module.css";\n${extra}export const Thing = () => <div className={cn(styles.box, "p-4")} />;\n`;
  const cases: [string, Record<string, string>, number][] = [
    ["control", { "Thing.tsx": THING("") }, 1],
    ["reexport", { "Thing.tsx": THING("export { styles };\n"), "Other.tsx": `import { styles } from "./Thing";\nexport const Other = () => <div className={styles.box} />;\n` }, 0],
    ["reexport-module", { "Thing.tsx": THING(`export { default as sheet } from "./Thing.module.css";\n`) }, 0],
    ["build-dir", { "Thing.tsx": THING(""), "build/Panel.tsx": `import styles from "../Thing.module.css";\nexport const P = () => <div className={styles.box} />;\n` }, 0],
    ["dot-dir", { "Thing.tsx": THING(""), ".storybook/Preview.tsx": `import styles from "../Thing.module.css";\nexport const P = () => <div className={styles.box} />;\n` }, 0],
  ];
  for (const [name, files, joins] of cases) {
    const { dir, paths } = project(`one-class-${name}`, { "Thing.module.css": ".box {\n  color: red;\n}\n", ...files });
    const draft = translate(withConfig({ root: dir }), paths["Thing.tsx"]!, files["Thing.tsx"]!, { oneClass: true });
    assert.equal(draft.joined.length, joins, `${name}: ${show(draft.joined)}`);
  }
});

// An important utility.

test("an important utility outranks a Module rule, and the proof reads it so", () => {
  const head2 = `import { cn } from "./cn";\nimport styles from "./Imp.module.css";\n`;
  const oldModuleCss = ".box {\n  padding: 2rem;\n}\n";
  const report = verify(context, {
    file: join(scratch, "Imp.tsx"),
    oldSource: `${head2}export const a = <div className={cn(styles.box, "p-4!")} />;\n`,
    newSource: `${head2}export const a = <div className={cn(styles.c0, styles.box)} />;\n`,
    moduleCss: [".c0 {\n  padding: 1rem;\n}\n\n.box {\n  padding: 2rem;\n}\n"],
    oldModuleCss,
  });
  assert.ok(report.differences.some((row) => row.prop === "padding-top"), show(report));
  const lone = verify(context, {
    file: join(scratch, "Imp2.tsx"),
    oldSource: `export const a = <div className="p-4!" />;\n`,
    newSource: `import styles from "./Imp2.module.css";\nexport const a = <div className={styles.c0} />;\n`,
    moduleCss: [".c0 {\n  padding: 1rem;\n}\n"],
    oldModuleCss: "",
  });
  assert.ok(lone.differences.some((row) => row.prop === "padding-top" && /!important/.test(row.before ?? "")), show(lone));
  // migrate leaves it as written.
  assert.match(translate(context, join(scratch, "Imp3.tsx"), `export const a = <div className="p-4!" />;\n`).refused[0]?.reason ?? "", /!important/);
  // The replay models the element as it is, important utility and all.
  const chain = project("important", {
    "ui/chip.tsx": `${head}export function Chip({ className }: { className?: string }) {\n  return <span className={cn("rounded px-2", className)} />;\n}\n`,
    "app/Page.tsx": `import { Chip } from "../ui/chip";\nexport const Page = () => <Chip className="mt-2!" />;\n`,
  }).run();
  assert.deepEqual(chain.notFollowed, [], show(chain.notFollowed));
  assert.equal(chain.pairs, 1);
});

// accept: a person's word for an unproved site.

test("accept writes a site a person vouched for, lists it as accepted and never as proved", () => {
  const dir = mkdtempSync(join(repo, "test", ".cli-accept-"));
  try {
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    const read = (path: string) => readFileSync(join(dir, path), "utf8");
    const BOX = `import { cn } from "./cn";\nimport styles from "./Box.module.css";\nexport const a = <div className={cn(styles.box, "p-4")} />;\n`;
    const config = (accept: string) =>
      `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"]${accept} } };\n`;
    write("theme.css", `@import "tailwindcss";\n`);
    write("Box.tsx", BOX);
    write("Box.module.css", ".box {\n  color: red;\n}\n\n.wrap > .box {\n  margin: 1rem;\n}\n");
    write("plain.config.mjs", config(""));
    write(
      "accept.config.mjs",
      config(`, accept: ({ file, sites, reason }) => file === "Box.tsx" && sites.includes('<div> className={cn(styles.box,"p-4")}') && /can't be pinned/.test(reason) ? "reviewed: .wrap > .box only sets a margin" : undefined`),
    );
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(git("init", "-q").status, 0);
    assert.equal(git("add", "-A").status, 0);
    const base = git("write-tree").stdout.trim();
    const cli = (configFile: string, ...args: string[]) => spawnSync(process.execPath, [join(repo, "src", "cli.ts"), ...args, "--config", join(dir, configFile)], { cwd: dir, encoding: "utf8" });

    // Without a reason, nothing changes: unproved, not written.
    const refused = cli("plain.config.mjs", "migrate", "tailwind", "Box.tsx", "--write");
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /NOT PROVED, not written/);
    assert.equal(read("Box.tsx"), BOX);

    const accepted = cli("accept.config.mjs", "migrate", "tailwind", "Box.tsx", "--write", "--report", join(dir, "report.json"));
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.match(accepted.stdout, /0 sites proved, 1 accepted by the config/);
    assert.match(accepted.stdout, /accepted, not proved: reviewed: \.wrap > \.box only sets a margin/);
    assert.notEqual(read("Box.tsx"), BOX);
    const [row] = JSON.parse(read("report.json")) as { proof: { proved: number; unproved: unknown[]; accepted: { accepted: string }[] } }[];
    assert.deepEqual([row!.proof.proved, row!.proof.unproved, row!.proof.accepted.map((each) => each.accepted)], [0, [], ["reviewed: .wrap > .box only sets a margin"]]);

    // verify --base agrees, on the same word, and fails without it.
    const verified = cli("accept.config.mjs", "verify", "Box.tsx", "--base", base);
    assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    assert.match(verified.stdout, /ok {3}Box\.tsx: 0 sites proved, 1 accepted by the config/);
    assert.equal(cli("plain.config.mjs", "verify", "Box.tsx", "--base", base).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a row about the project stands in each file's line and in --report: no file reads ok while it's open", () => {
  const dir = mkdtempSync(join(repo, "test", ".cli-project-"));
  try {
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    const read = (path: string) => readFileSync(join(dir, path), "utf8");
    const config = (accept: string) =>
      `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"]${accept} } };\n`;
    write("theme.css", `@import "tailwindcss";\n@plugin "./plug.mjs";\n`);
    write("plug.mjs", "export default function () {}\n");
    write("Bold.tsx", `export const a = <p className="font-bold">x</p>;\n`);
    write("plain.config.mjs", config(""));
    write("accept.config.mjs", config(`, accept: ({ file, sites }) => file === "theme.css" && sites.includes('@plugin "./plug.mjs"') ? "the plugin adds no base styles" : undefined`));
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(git("init", "-q").status, 0);
    assert.equal(git("add", "-A").status, 0);
    const base = git("write-tree").stdout.trim();
    write("Bold.tsx", `import styles from "./Bold.module.css";\nexport const a = <p className={styles.c0}>x</p>;\n`);
    write("Bold.module.css", ".c0 {\n  font-weight: 700;\n}\n");
    const cli = (configFile: string, ...args: string[]) => spawnSync(process.execPath, [join(repo, "src", "cli.ts"), ...args, "--config", join(dir, configFile)], { cwd: dir, encoding: "utf8" });

    const open = cli("plain.config.mjs", "verify", "Bold.tsx", "--base", base, "--report", join(dir, "report.json"));
    assert.equal(open.status, 1, open.stdout + open.stderr);
    assert.match(open.stdout, /OPEN theme\.css:2 \(project\)/);
    assert.match(open.stdout, /OPEN Bold\.tsx: \d+ sites proved, but a row about the project stands open/);
    assert.doesNotMatch(open.stdout, /^ok /m);
    // The rows as verify()'s report carries them, one shape for both: `accepted` where the config took one.
    const projectOf = (path: string) => (JSON.parse(read(path)) as { project: { site: string; accepted?: string }[] }[])[0]!.project.map((each) => [each.site, each.accepted ?? null]);
    assert.deepEqual(projectOf("report.json"), [[`@plugin "./plug.mjs"`, null]]);

    const accepted = cli("accept.config.mjs", "verify", "Bold.tsx", "--base", base, "--report", join(dir, "accepted.json"));
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.match(accepted.stdout, /ok {3}Bold\.tsx: \d+ sites proved/);
    assert.deepEqual(projectOf("accepted.json"), [[`@plugin "./plug.mjs"`, "the plugin adds no base styles"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
