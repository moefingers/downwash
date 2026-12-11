// The merge replay: classes a caller passes into a component, tailwind-merge's result before against
// the cascade after, in each state a migration can ship. Synthetic projects in a scratch folder.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { readTokens } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate } from "../src/migrate/translate.ts";
import { readLayerOrder, refuseFindings, replay, ships, type ReplayOptions, type ReplayReport } from "../src/migrate/replay.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const repo = resolve(import.meta.dirname, "..");
// Its own name: the other test files run at the same time and write theirs.
const themeFile = join(repo, "test", ".replay-theme.tmp.css");
const scratch = mkdtempSync(join(tmpdir(), "downwash-replay-"));

const THEME = `
@layer theme, base, ui, components, utilities;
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

let context: Parameters<typeof replay>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  const config: MigrateConfig = {
    root: scratch,
    stylesheet: themeFile,
    tokens: [themeFile],
    scales: false,
    mergeFunctions: ["cn"],
    joinFunctions: ["clsx"],
    layers: [{ match: /(?:^|\/)ui\//, layer: "ui" }],
  };
  const tables = readTokens(config.tokens, scratch);
  context = { config, oracle: await loadOracle({ root: repo, stylesheet: themeFile }), typescript: ts, tables, oldTables: tables };
});

after(() => {
  rmSync(themeFile, { force: true });
  rmSync(scratch, { recursive: true, force: true });
});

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
  const run = (options: Partial<ReplayOptions> = {}, with_ = context): ReplayReport => replay(with_, { files: Object.values(paths), ...options });
  return { paths, run };
}

/** The line a piece of a file's text starts on. */
function lineOf(source: string, piece: string): number {
  const at = source.indexOf(piece);
  assert.ok(at >= 0, `${piece} isn't in the source`);
  return source.slice(0, at).split("\n").length;
}

const head = `import { cn } from "../lib";\n`;

const PILL = `${head}
export function Pill({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <span className={cn("inline-flex rounded-full px-2 text-xs", className)}>{children}</span>;
}
`;

test("the layer order comes from the stylesheet's own statement", () => {
  assert.deepEqual(readLayerOrder(context.config), ["theme", "base", "ui", "components", "utilities"]);
});

test("a stylesheet @import from the root with no file under the project's root is listed, and nothing is read for it", () => {
  const lostSheet = join(scratch, "lost-theme.css");
  writeFileSync(lostSheet, `@import "/nowhere.css";\n${THEME}`);
  const { run } = project("lost-import", { "ui/pill.tsx": PILL });
  const report = run({}, { ...context, config: { ...context.config, stylesheet: lostSheet } });
  const listed = report.notFollowed.filter((row) => row.reason === "import");
  assert.deepEqual(listed.map((row) => [row.file, row.line]), [["lost-theme.css", 0]]);
  assert.match(listed[0]!.detail, /^@import "\/nowhere\.css" isn't read: no \/nowhere\.css under the project's root/);
  // The same stylesheet with the file under the root: read, and nothing listed.
  writeFileSync(join(scratch, "nowhere.css"), ".nowhere { color: red; }\n");
  assert.deepEqual(run({}, { ...context, config: { ...context.config, stylesheet: lostSheet } }).notFollowed.filter((row) => row.reason === "import"), []);
});

test("a stylesheet @import that names a folder is listed, and the rest of the stylesheet is still read; a stylesheet that can't be read is listed too", () => {
  const dir = join(scratch, "folder-import");
  mkdirSync(join(dir, "parts.css"), { recursive: true });
  const sheet = join(dir, "theme.css");
  writeFileSync(sheet, `@import "./parts.css";\n${THEME}\n@layer kit;\n`);
  const { run } = project("folder-import-app", { "ui/pill.tsx": PILL });
  const report = run({}, { ...context, config: { ...context.config, stylesheet: sheet } });
  assert.ok(report.layerOrder.includes("kit"), JSON.stringify(report.layerOrder));
  assert.deepEqual(
    report.notFollowed.filter((row) => row.reason === "import").map((row) => [row.file, row.line, row.detail]),
    [["folder-import/theme.css", 0, `@import "./parts.css" isn't read: ./parts.css names a folder, not a file`]],
  );
  const gone = run({}, { ...context, config: { ...context.config, stylesheet: join(dir, "gone.css") } });
  assert.ok(
    gone.notFollowed.some((row) => row.reason === "import" && row.detail.startsWith("the stylesheet folder-import/gone.css can't be read")),
    JSON.stringify(gone.notFollowed),
  );
});

test("a caller's arbitrary text size drops the component's size and its line height; the cascade keeps the line height", () => {
  const PAGE = `import { Pill } from "../ui/pill";
export function Page() {
  return (
    <>
      <Pill className="text-[10px]">a</Pill>
      <Pill className="mt-2">b</Pill>
      <Pill className="px-4">c</Pill>
    </>
  );
}
`;
  const { run } = project("text-size", { "ui/pill.tsx": PILL, "app/Page.tsx": PAGE });
  const report = run();

  const pill = report.components.find((row) => row.name === "Pill");
  assert.ok(pill);
  assert.equal(pill.layer, "ui");
  assert.equal(pill.exported, true);
  assert.equal(pill.sites[0]?.element, "span");
  assert.deepEqual(pill.sites[0]?.variants, ["inline-flex rounded-full px-2 text-xs {className}"]);
  assert.equal(pill.sites[0]?.converts, true);

  assert.equal(report.pairs, 3);
  assert.equal(report.findings.length, 1, JSON.stringify(report.findings, null, 1));
  const [finding] = report.findings;
  assert.equal(finding?.file, "text-size/app/Page.tsx");
  assert.equal(finding?.line, lineOf(PAGE, `className="text-[10px]"`));
  assert.equal(finding?.component, "Pill");
  assert.deepEqual(finding?.scenarios, ["caller", "component", "both"]);
  const lineHeight = finding?.changes.find((change) => change.scenario === "caller" && change.prop === "line-height");
  assert.ok(lineHeight);
  assert.equal(lineHeight.before, undefined);
  assert.ok(lineHeight.after);
  assert.match(finding!.fix, /line-height: unset/);
});

test("in one file, the component's rule comes later in the Module, so its text size wins", () => {
  const CARD = `${head}
export function Page() {
  return <Tag className="text-[10px]">x</Tag>;
}
function Tag({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <span className={cn("rounded px-2 text-sm", className)}>{children}</span>;
}
`;
  const { run } = project("same-file", { "app/Card.tsx": CARD });
  const report = run();
  const tag = report.components.find((row) => row.name === "Tag");
  assert.equal(tag?.exported, false);
  assert.equal(report.findings.length, 1);
  const size = report.findings[0]?.changes.find((change) => change.scenario === "both" && change.prop === "font-size");
  assert.ok(size, JSON.stringify(report.findings[0]?.changes));
  assert.equal(size.before, "10px");
  assert.notEqual(size.after, "10px");
});

test("a caller's plain radius beats the component's sm: radius at every width once it's a rule", () => {
  const PANEL = `${head}
export function Panel({ className }: { className?: string }) {
  return <div className={cn("p-4 sm:rounded-lg", className)} />;
}
`;
  const SETTINGS = `import { Panel } from "../ui/panel";
export const Settings = () => <Panel className="rounded-2xl" />;
`;
  const { run } = project("radius", { "ui/panel.tsx": PANEL, "app/Settings.tsx": SETTINGS });
  const report = run();
  assert.equal(report.findings.length, 1);
  const finding = report.findings[0]!;
  const corner = finding.changes.find((change) => change.scenario === "caller" && change.prop === "border-top-left-radius");
  assert.ok(corner, JSON.stringify(finding.changes));
  assert.match(corner.condition, /width >= 40rem/);
  assert.equal(corner.before, "8px");
  assert.equal(corner.after, "16px");
  // Every way it ships changes it: the caller's Module is unlayered, the component's in ui.
  assert.deepEqual(finding.scenarios, ["caller", "component", "both"]);
  assert.match(finding.fix, /@media \(width >= 40rem\) \{ border-radius: /);
});

test("a caller's shadow, once a rule, drops the ring the component composed with it", () => {
  const FIELD = `${head}
export function Field({ className }: { className?: string }) {
  return <div className={cn("ring-1 ring-border", className)} />;
}
`;
  const FORM = `import { Field } from "../ui/field";
export const Form = () => <Field className="shadow-md" />;
`;
  const { run } = project("ring", { "ui/field.tsx": FIELD, "app/Form.tsx": FORM });
  const report = run();
  assert.equal(report.findings.length, 1);
  const shadow = report.findings[0]!.changes.find((change) => change.scenario === "caller" && change.prop === "box-shadow");
  assert.ok(shadow);
  assert.match(shadow.before ?? "", /0 0 0 1px/);
  assert.doesNotMatch(shadow.after ?? "", /0 0 0 1px/);
});

test("a cva component: its variants are read, the caller's own picks one, and it never converts", () => {
  const TAG = `import { cva } from "class-variance-authority";
${head}
const tagVariants = cva("inline-flex items-center rounded-full px-2 text-xs", {
  variants: {
    tone: {
      plain: "bg-border",
      loud: "bg-primary text-sm",
    },
  },
  defaultVariants: { tone: "plain" },
});

export function Tag({ className, tone }: { className?: string; tone?: "plain" | "loud" }) {
  return <span className={cn(tagVariants({ tone }), className)} />;
}
`;
  const LIST = `import { Tag } from "../ui/tag";
export function List({ loud }: { loud: boolean }) {
  return (
    <>
      <Tag className="text-[11px]" />
      <Tag tone="loud" className="bg-foreground" />
      <Tag tone="loud" className="text-[11px] font-medium" />
      <Tag tone={loud ? "loud" : "plain"} className="mt-1" />
    </>
  );
}
`;
  const { run } = project("cva", { "ui/tag.tsx": TAG, "app/List.tsx": LIST });
  const report = run();

  const site = report.components.find((row) => row.name === "Tag")?.sites[0];
  assert.ok(site);
  assert.deepEqual(site.variants, [
    "inline-flex items-center rounded-full px-2 text-xs bg-border {className}",
    "inline-flex items-center rounded-full px-2 text-xs bg-primary text-sm {className}",
  ]);
  assert.equal(site.converts, false);
  assert.match(site.refused ?? "", /tagVariants\(\)/);

  assert.equal(report.pairs, 4);
  const lines = report.findings.map((finding) => finding.line).sort((a, b) => a - b);
  assert.deepEqual(lines, [lineOf(LIST, `<Tag className="text-[11px]"`), lineOf(LIST, `className="text-[11px] font-medium"`)]);
  for (const finding of report.findings) assert.deepEqual(finding.scenarios, ["caller"]);
  // The loud caller is replayed against the loud variant, where text-sm set the line height.
  const loud = report.findings.find((finding) => finding.line === lineOf(LIST, `className="text-[11px] font-medium"`));
  assert.match(loud?.classes.component ?? "", /bg-primary text-sm/);
});

test("a held component stays Tailwind, so only its callers converting can ship, and the index says why", () => {
  const MENU = `${head}
export function MenuLabel({ className }: { className?: string }) {
  return <div className={cn("px-2 py-1.5 text-sm font-semibold", className)} />;
}
`;
  const NAV = `import { MenuLabel } from "../ui/menu";
export const Nav = () => <MenuLabel className="px-2 py-1 text-[10px] uppercase" />;
`;
  const held = {
    ...context,
    config: {
      ...context.config,
      refuse: (node: ts.Node, sourceFile: ts.SourceFile) =>
        sourceFile.fileName.replaceAll("\\", "/").endsWith("ui/menu.tsx") && node.getText(sourceFile).includes("font-semibold") ? "held: callers lean on the merge" : undefined,
    },
  };
  const { run } = project("held", { "ui/menu.tsx": MENU, "app/Nav.tsx": NAV });
  const report = run({}, held);
  const site = report.components.find((row) => row.name === "MenuLabel")?.sites[0];
  assert.equal(site?.held, "held: callers lean on the merge");
  assert.equal(site?.converts, false);
  assert.equal(report.findings.length, 1);
  assert.deepEqual(report.findings[0]?.scenarios, ["caller"]);
  assert.ok(report.findings[0]?.changes.some((change) => change.prop === "line-height" && change.before === undefined));
});

test("a prop passed on and a props spread are followed; an argument it can't read is listed", () => {
  const WRAP = `${head}import { Pill } from "../ui/pill";
export function Loud({ className }: { className?: string }) {
  return <Pill className={cn("font-medium", className)} />;
}
export function Box(props: { className?: string }) {
  return <div className="p-4" {...props} />;
}
export function Page({ tone }: { tone: string }) {
  return (
    <>
      <Loud className="text-[10px]" />
      <Box className="p-2" />
      <Pill className={cn("mt-1", tone)} />
    </>
  );
}
`;
  const { run } = project("unfollowed", { "ui/pill.tsx": PILL, "app/Wrap.tsx": WRAP });
  const report = run();
  const reasonAt = (piece: string) => report.notFollowed.filter((row) => row.file === "unfollowed/app/Wrap.tsx" && row.line === lineOf(WRAP, piece)).map((row) => row.reason);
  assert.deepEqual(reasonAt(`<Loud className="text-[10px]"`), []);
  assert.deepEqual(reasonAt(`<Box className="p-2"`), []);
  assert.deepEqual(reasonAt(`<Pill className={cn("mt-1", tone)}`), ["opaque"]);
  assert.equal(report.components.find((row) => row.name === "Loud")?.forwardsTo, "Pill");
  assert.equal(report.components.find((row) => row.name === "Box")?.spread, true);
  // Loud's own site is a caller of Pill, replayed: its medium weight conflicts with nothing there. Its
  // caller's text size, passed on through it, drops Pill's line height as a direct caller's does.
  assert.equal(report.findings.length, 1, JSON.stringify(report.findings, null, 1));
  assert.equal(report.findings[0]!.line, lineOf(WRAP, `<Loud className="text-[10px]"`));
  assert.deepEqual(report.findings[0]!.through?.map((row) => row.component), ["Loud"]);
  assert.ok(report.findings[0]!.changes.some((change) => change.prop === "line-height" && change.before === undefined));
});

test("two Modules in one layer must hold in either chunk order", () => {
  const CHIP = `${head}
export function Chip({ className }: { className?: string }) {
  return <span className={cn("rounded px-2", className)} />;
}
`;
  const BAR = `import { Chip } from "./chip";
export const Bar = () => <Chip className="px-4" />;
`;
  const { run } = project("order", { "ui/chip.tsx": CHIP, "ui/bar.tsx": BAR });
  const report = run();
  assert.equal(report.findings.length, 1);
  const both = report.findings[0]!.changes.filter((change) => change.scenario === "both");
  assert.ok(both.length > 0);
  assert.ok(both.every((change) => change.order === "caller first"), JSON.stringify(both));
  // A caller in ui, converted alone, is below the component's utilities and loses to them.
  assert.ok(report.findings[0]!.changes.some((change) => change.scenario === "caller" && change.prop === "padding-left"));
});

test("findings become a refuse rule that holds those caller sites back, with the reason", () => {
  const PAGE = `import { Pill } from "../ui/pill";
export function Page() {
  return (
    <>
      <Pill className="text-[10px]">a</Pill>
      <Pill className="mt-2">b</Pill>
    </>
  );
}
`;
  const { paths, run } = project("refuse", { "ui/pill.tsx": PILL, "app/Page.tsx": PAGE });
  const report = run();
  assert.equal(report.findings.length, 1);
  const refuse = refuseFindings(report.findings, { root: scratch });
  const withHolds = { ...context, config: { ...context.config, refuse } };
  const draft = translate(withHolds, paths["app/Page.tsx"]!, PAGE);
  const line = lineOf(PAGE, `className="text-[10px]"`);
  assert.deepEqual(draft.refused.map((row) => row.line), [line]);
  assert.match(draft.refused[0]!.reason, /held by the replay: with Pill .* line-height/);
  assert.ok(draft.rules.some((rule) => rule.uses.some((use) => use.classes === "mt-2")));
  // The component's own site isn't held unless asked for.
  assert.deepEqual(translate(withHolds, paths["ui/pill.tsx"]!, PILL).refused, []);
  const both = refuseFindings(report.findings, { root: scratch, sides: ["caller", "component"] });
  const bothHeld = { ...context, config: { ...context.config, refuse: both } };
  assert.equal(translate(bothHeld, paths["ui/pill.tsx"]!, PILL).refused.length, 1);

  // Run again with both held, the caller is still found, as what converting it by hand would do, and
  // nothing a migration ships changes.
  const again = run({}, bothHeld);
  assert.equal(again.findings.length, 1);
  assert.match(again.findings[0]!.heldBack ?? "", /held by the replay/);
  assert.deepEqual(again.findings[0]!.scenarios, ["caller"]);
  assert.equal(ships(again.findings[0]!), false);
  assert.equal(ships(report.findings[0]!), true);
});

test("one list: what tailwind-merge drops from the caller's own classes, its rule keeps", () => {
  const BOX = `${head}
export function Box({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <div className={cn(className)}>{children}</div>;
}
`;
  const PAGE = `import { Box } from "../ui/box";
export function Page() {
  return (
    <>
      <Box className="px-2 p-4">a</Box>
      <Box className="px-2 py-4">b</Box>
    </>
  );
}
`;
  const { run } = project("one-list", { "ui/box.tsx": BOX, "app/Page.tsx": PAGE });
  const report = run();
  // The merge keeps p-4 alone, 1rem all round; the caller's rule says both, and px-2's sides win. Where the
  // merge keeps every class, the element reads as the caller's site, which verify proves.
  assert.equal(report.findings.length, 1, JSON.stringify(report.findings, null, 1));
  const finding = report.findings[0]!;
  assert.equal(finding.line, lineOf(PAGE, `className="px-2 p-4"`));
  assert.deepEqual(finding.scenarios, ["caller"]);
  assert.equal(ships(finding), true);
  const left = finding.changes.find((change) => change.prop === "padding-left");
  assert.ok(left, JSON.stringify(finding.changes));
  assert.equal(left.before, "16px");
  assert.equal(left.after, "8px");
  assert.deepEqual(report.notFollowed, []);
});

test("a component reached through a barrel is followed: export * and export { … } from, in .ts and .js", () => {
  const PAGE = `import { Pill } from "../ui/index.js";
import { Badge } from "../kit";
export function Page() {
  return (
    <>
      <Pill className="text-[10px]">a</Pill>
      <Badge className="text-[11px]">b</Badge>
    </>
  );
}
`;
  const { paths, run } = project("barrel", {
    "ui/pill.tsx": PILL,
    "ui/index.ts": `export * from "./pill";\n`,
    "kit/index.js": `export { Pill as Badge } from "../ui";\n`,
    "app/Page.tsx": PAGE,
  });
  // The .tsx files alone, as the CLI gives them.
  const report = run({ files: [paths["ui/pill.tsx"]!, paths["app/Page.tsx"]!] });
  assert.deepEqual(
    report.findings.map((finding) => [finding.line, finding.component]),
    [
      [lineOf(PAGE, `<Pill className`), "Pill"],
      [lineOf(PAGE, `<Badge className`), "Pill"],
    ],
  );
  assert.deepEqual(report.notFollowed, []);
});

test("a package's component a project file passes on is the package's: re-exported, imported and exported again, or through export *", () => {
  const PAGE = `import { Check, Close, Nowhere } from "../ui/icons";
import * as Icons from "../ui/icons";
import { Star, Pill } from "../ui/more";
export function Page() {
  return (
    <>
      <Check className="size-4" />
      <Close className="size-4" />
      <Icons.Check className="size-4" />
      <Star className="size-4" />
      <Pill className="text-[10px]">a</Pill>
      <Nowhere className="mt-1" />
    </>
  );
}
`;
  const { paths, run } = project("passed-on", {
    "node_modules/@example/glyphs/index.js": `export const Check = () => null;\nexport const Close = () => null;\nexport const Star = () => null;\n`,
    "ui/icons.ts": `export { Check } from "@example/glyphs";\nimport { Close } from "@example/glyphs";\nexport { Close };\n`,
    "ui/more.ts": `export * from "./pill";\nexport * from "@example/glyphs";\n`,
    "ui/pill.tsx": PILL,
    "app/Page.tsx": PAGE,
  });
  const report = run({ files: [paths["ui/pill.tsx"]!, paths["app/Page.tsx"]!] });
  const pill = lineOf(PAGE, `<Pill className`);
  const nowhere = lineOf(PAGE, `<Nowhere`);
  assert.deepEqual(report.findings.map((finding) => [finding.line, finding.component]), [[pill, "Pill"]]);
  // Only the name no file gives is listed: a package's component passed on isn't.
  assert.deepEqual(report.notFollowed.map((row) => [row.reason, row.line]), [["import", nowhere]]);
  assert.match(report.notFollowed[0]!.detail, /no component Nowhere names in passed-on\/ui\/icons\.ts/);

  // The gate holds the finding and the unread import; the package's components convert.
  const refuse = refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed });
  const draft = translate({ ...context, config: { ...context.config, refuse } }, paths["app/Page.tsx"]!, PAGE);
  assert.deepEqual(draft.refused.map((row) => row.line).sort((a, b) => a - b), [pill, nowhere]);
  const converted = draft.rules.flatMap((rule) => rule.uses.filter((use) => use.classes === "size-4").map((use) => use.line));
  assert.deepEqual(converted.sort((a, b) => a - b), [lineOf(PAGE, `<Check`), lineOf(PAGE, `<Close`), lineOf(PAGE, `<Icons.Check`), lineOf(PAGE, `<Star`)]);
});

test("a name past an export * that resolves to nothing is listed, never taken for a package's, the two stars in one file or in two; export * as is read as a namespace", () => {
  const PAGE = `import { Star, Gone, Lost } from "../ui/mixed";
import { Check } from "../ui/marks";
import { Kit, Icons } from "../ui/spaces";
export function Page() {
  return (
    <>
      <Star className="size-4" />
      <Gone className="mt-1" />
      <Lost className="mt-2" />
      <Check className="mt-3" />
      <Kit.Pill className="text-[10px]">a</Kit.Pill>
      <Icons.Check className="size-4" />
    </>
  );
}
`;
  const { paths, run } = project("lost-star", {
    "node_modules/@example/glyphs/index.js": `export const Star = () => null;\nexport const Check = () => null;\n`,
    "ui/mixed.ts": `export * from "@example/glyphs";\nexport * from "./missing";\nexport { Lost } from "./gone";\n`,
    // The package's star in one file, the one that resolves to nothing in the file that passes it on.
    "ui/marks.ts": `export * from "./glyphs";\nexport * from "./missing";\n`,
    "ui/glyphs.ts": `export * from "@example/glyphs";\n`,
    "ui/spaces.ts": `export * as Kit from "./pill";\nexport * as Icons from "@example/glyphs";\n`,
    "ui/pill.tsx": PILL,
    "app/Page.tsx": PAGE,
  });
  const report = run({ files: [paths["ui/pill.tsx"]!, paths["app/Page.tsx"]!] });
  const kit = lineOf(PAGE, `<Kit.Pill`);
  const unread = [lineOf(PAGE, `<Star`), lineOf(PAGE, `<Gone`), lineOf(PAGE, `<Lost`), lineOf(PAGE, `<Check`)];
  // A namespace's member is followed to its file.
  assert.deepEqual(report.findings.map((finding) => [finding.line, finding.component]), [[kit, "Pill"]]);
  // Star may be the package's or the missing file's: neither is assumed, and each is listed with where it's lost.
  assert.deepEqual(report.notFollowed.map((row) => [row.reason, row.line]), unread.map((line) => ["import", line]));
  assert.match(report.notFollowed[0]!.detail, /Star may come from "\.\/missing" in lost-star\/ui\/mixed\.ts, which resolves to no source file/);
  assert.match(report.notFollowed[1]!.detail, /Gone may come from "\.\/missing"/);
  assert.match(report.notFollowed[2]!.detail, /Lost may come from "\.\/gone" in lost-star\/ui\/mixed\.ts/);
  // So may Check, though the file before the package's star says nothing of the missing one.
  assert.match(report.notFollowed[3]!.detail, /Check may come from "\.\/missing" in lost-star\/ui\/marks\.ts, which resolves to no source file/);

  // The gate holds them with the finding; a package's namespace passed on converts.
  const refuse = refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed });
  const draft = translate({ ...context, config: { ...context.config, refuse } }, paths["app/Page.tsx"]!, PAGE);
  assert.deepEqual(draft.refused.map((row) => row.line).sort((a, b) => a - b), [...unread, kit].sort((a, b) => a - b));
  const converted = draft.rules.flatMap((rule) => rule.uses.filter((use) => use.classes === "size-4").map((use) => use.line));
  assert.deepEqual(converted, [lineOf(PAGE, `<Icons.Check`)]);
});

test("an import is followed to a file outside those given; one that resolves to nothing is listed, and held; a package's isn't", () => {
  const TAG = `${head}
export function Tag({ className }: { className?: string }) {
  return <span className={cn("rounded px-2", className)} />;
}
`;
  const PAGE = `import { Pill } from "../ui/pill";
import { Tag } from "@/ui/tag";
import { Gone } from "./gone";
import { Icons } from "../ui/icons";
import { Button } from "@example/widgets";
export function Page() {
  return (
    <>
      <Pill className="text-[10px]">a</Pill>
      <Tag className="mt-2">b</Tag>
      <Gone className="mt-1" />
      <Icons.Logo className="size-4" />
      <Button className="mt-3">c</Button>
      <Tag>d</Tag>
    </>
  );
}
`;
  const { paths, run } = project("imports", {
    "ui/pill.tsx": PILL,
    "ui/tag.tsx": TAG,
    "ui/icons.tsx": `export const Icons = { Logo: () => <svg /> };\n`,
    "node_modules/@example/widgets/index.js": `export const Button = () => null;\n`,
    "app/Page.tsx": PAGE,
  });
  // The page alone, as if the components' files were new and untracked.
  const report = run({ files: [paths["app/Page.tsx"]!] });
  const pill = lineOf(PAGE, `<Pill className`);
  assert.deepEqual(report.findings.map((finding) => finding.line), [pill]);
  const unresolved = [lineOf(PAGE, `<Tag className`), lineOf(PAGE, `<Gone`), lineOf(PAGE, `<Icons.Logo`)];
  assert.deepEqual(
    report.notFollowed.map((row) => [row.reason, row.line, row.site]),
    unresolved.map((line) => ["import", line, { line, attribute: "className" }]),
  );
  assert.match(report.notFollowed[0]!.detail, /"@\/ui\/tag", which resolves to no source file/);
  assert.match(report.notFollowed[1]!.detail, /"\.\/gone", which resolves to no source file/);
  assert.match(report.notFollowed[2]!.detail, /no component Icons\.Logo names in imports\/ui\/icons\.tsx/);

  // The gate holds them with the finding; the package's component converts.
  const refuse = refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed });
  const draft = translate({ ...context, config: { ...context.config, refuse } }, paths["app/Page.tsx"]!, PAGE);
  assert.deepEqual(draft.refused.map((row) => row.line).sort((a, b) => a - b), [pill, ...unresolved]);
  assert.ok(draft.rules.some((rule) => rule.uses.some((use) => use.classes === "mt-3")));

  // With the alias the config was missing, Tag is read.
  const aliased = run({ files: [paths["app/Page.tsx"]!] }, { ...context, config: { ...context.config, aliases: { "@/": "imports/" } } });
  assert.deepEqual(aliased.notFollowed.map((row) => row.line), unresolved.slice(1));
});

test("a caller file named outside the files given is replayed; one that isn't a source file it can read is listed", () => {
  const PAGE = `import { Pill } from "../ui/pill";
export const Page = () => <Pill className="text-[10px]" />;
`;
  const { paths, run } = project("callers", { "ui/pill.tsx": PILL, "app/Page.tsx": PAGE });
  const report = run({ files: [paths["ui/pill.tsx"]!], callers: [paths["app/Page.tsx"]!, "callers/app/Gone.tsx", "callers/app/page.css"] });
  assert.deepEqual(
    report.findings.map((finding) => [finding.file, finding.line]),
    [["callers/app/Page.tsx", lineOf(PAGE, `<Pill`)]],
  );
  assert.deepEqual(
    report.notFollowed.map((row) => [row.reason, row.file, row.site]),
    [
      ["file", "callers/app/Gone.tsx", undefined],
      ["file", "callers/app/page.css", undefined],
    ],
  );
});
