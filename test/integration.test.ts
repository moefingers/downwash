// The verify hardening and the merge replay together: the replay reads the Module rules already on an
// element with their layers, follows more of the paths classes take, gates what it can't follow, and
// replays values a migration leaves as utilities. Synthetic projects in a scratch folder.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { readTokens } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate } from "../src/migrate/translate.ts";
import { verify } from "../src/migrate/verify.ts";
import { refuseFindings, replay, type ReplayOptions, type ReplayReport } from "../src/migrate/replay.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const repo = resolve(import.meta.dirname, "..");
// Its own name: the other test files run at the same time and write theirs.
const themeFile = join(repo, "test", ".integration-theme.tmp.css");
const scratch = mkdtempSync(join(tmpdir(), "downwash-integration-"));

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

/** A project of its own under the scratch folder: its files, and a replay over its source files. */
function project(name: string, files: Record<string, string>) {
  const dir = join(scratch, name);
  const paths: Record<string, string> = {};
  for (const [path, source] of Object.entries(files)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    paths[path] = file;
  }
  const sources = Object.entries(paths).filter(([path]) => /\.[jt]sx$/.test(path)).map(([, file]) => file);
  const run = (options: Partial<ReplayOptions> = {}, with_ = context): ReplayReport => replay(with_, { files: sources, ...options });
  return { dir, paths, run };
}

/** The line a piece of a file's text starts on. */
function lineOf(source: string, piece: string): number {
  const at = source.indexOf(piece);
  assert.ok(at >= 0, `${piece} isn't in the source`);
  return source.slice(0, at).split("\n").length;
}

const show = (value: unknown) => JSON.stringify(value, null, 1);
const head = `import { cn } from "../lib";\n`;

const PILL = `${head}
export function Pill({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <span className={cn("inline-flex rounded-full px-2 text-xs", className)}>{children}</span>;
}
`;

const CAPTION = `${head}import styles from "./caption.module.css";

export function Caption({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <span className={cn(styles.caption, className)}>{children}</span>;
}
`;
const CAPTION_CSS = ".caption {\n  font-size: 0.75rem;\n  line-height: 1rem;\n}\n";
const STATUS = `import { Caption } from "../ui/caption";
export function Status() {
  return (
    <>
      <Caption className="text-sm">a</Caption>
      <Caption className="mt-2">b</Caption>
    </>
  );
}
`;

test("a Module class on the component's element takes part, so an unlayered rule that beat the caller's utility now ties", () => {
  const { run } = project("module-class", { "ui/caption.tsx": CAPTION, "ui/caption.module.css": CAPTION_CSS, "app/Status.tsx": STATUS });
  const report = run();

  // No Tailwind on the element: indexed and replayed all the same.
  const caption = report.components.find((row) => row.name === "Caption");
  assert.deepEqual(caption?.sites[0]?.variants, ["{className}"]);
  assert.deepEqual(caption?.sites[0]?.modules, ["styles.caption"]);
  assert.equal(caption?.sites[0]?.converts, false);
  assert.deepEqual(report.notFollowed, []);

  assert.equal(report.findings.length, 1, show(report.findings));
  const finding = report.findings[0]!;
  assert.equal(finding.line, lineOf(STATUS, `className="text-sm"`));
  assert.deepEqual(finding.scenarios, ["caller"]);
  // .caption, unlayered, beat text-sm's utility. The caller's Module is unlayered too: where the bundler
  // puts it after Caption's, its rule wins.
  const size = finding.changes.find((change) => change.prop === "font-size");
  assert.ok(size, show(finding.changes));
  assert.equal(size.before, "12px");
  assert.equal(size.after, "14px");
  assert.equal(size.order, "component first");
  assert.deepEqual(size.themes, ["light", "dark"]);
  assert.ok(finding.changes.every((change) => change.order === "component first"));
});

test("a Module class read with a string key takes part as one read by name, in each form", () => {
  for (const [index, read] of [`styles["caption"]`, `styles['caption']`, "styles[`caption`]"].entries()) {
    const component = CAPTION.replace("styles.caption", read);
    assert.notEqual(component, CAPTION);
    const { run } = project(`module-keyed-${index}`, { "ui/caption.tsx": component, "ui/caption.module.css": CAPTION_CSS, "app/Status.tsx": STATUS });
    const report = run();
    assert.deepEqual(report.components.find((row) => row.name === "Caption")?.sites[0]?.modules, [read]);
    assert.deepEqual(report.notFollowed, [], read);
    assert.equal(report.findings.length, 1, `${read}: ${show(report.findings)}`);
    const size = report.findings[0]!.changes.find((change) => change.prop === "font-size");
    assert.deepEqual([size?.before, size?.after], ["12px", "14px"], read);
  }
});

test("a Module imported from the root, and a class it composes from one, take part as relative ones do", () => {
  const component = CAPTION.replace(`"./caption.module.css"`, `"/module-rooted/ui/caption.module.css"`);
  assert.notEqual(component, CAPTION);
  const { run } = project("module-rooted", {
    "ui/caption.tsx": component,
    "ui/caption.module.css": `.caption {\n  composes: small from "/module-rooted/ui/type.module.css";\n}\n`,
    "ui/type.module.css": ".small {\n  font-size: 0.75rem;\n  line-height: 1rem;\n}\n",
    "app/Status.tsx": STATUS,
  });
  const report = run();
  assert.deepEqual(report.components.find((row) => row.name === "Caption")?.sites[0]?.modules, ["styles.caption"]);
  assert.deepEqual(report.notFollowed, []);
  assert.equal(report.findings.length, 1, show(report.findings));
  const size = report.findings[0]!.changes.find((change) => change.prop === "font-size");
  assert.deepEqual([size?.before, size?.after], ["12px", "14px"]);
});

test("a Module class keeps its own layer: below the utilities it never won, and a layered caller never reaches it", () => {
  const layered = project("module-layered", {
    "ui/caption.tsx": CAPTION,
    "ui/caption.module.css": `@layer components {\n${CAPTION_CSS}}\n`,
    "app/Status.tsx": STATUS,
  });
  assert.deepEqual(layered.run().findings, []);
  // The same unlayered rule, against a caller whose own Module goes in the ui layer: below it either way.
  const below = project("module-below", { "ui/caption.tsx": CAPTION, "ui/caption.module.css": CAPTION_CSS, "ui/status.tsx": STATUS.replace("../ui/caption", "./caption") });
  assert.deepEqual(below.run().findings, []);
});

test("the replay as a gate: a caller site whose classes it can't follow is held, with the reason", () => {
  const PAGE = `${head}import { Pill } from "../ui/pill";
export function Page({ tone }: { tone: string }) {
  return (
    <>
      <Pill className={cn("mt-1", tone)} />
      <Pill className="mt-2" />
    </>
  );
}
`;
  const { paths, run } = project("gate", { "ui/pill.tsx": PILL, "app/Page.tsx": PAGE });
  const report = run();
  const line = lineOf(PAGE, `className={cn("mt-1", tone)}`);
  const open = report.notFollowed.filter((row) => row.file === "gate/app/Page.tsx");
  assert.deepEqual(open.map((row) => [row.reason, row.site]), [["opaque", { line, attribute: "className" }]]);

  // Findings alone hold nothing here; with what wasn't followed, that site is held and the other converts.
  assert.deepEqual(translate({ ...context, config: { ...context.config, refuse: refuseFindings(report.findings, { root: scratch }) } }, paths["app/Page.tsx"]!, PAGE).refused, []);
  const refuse = refuseFindings(report.findings, { root: scratch, unresolved: report.notFollowed });
  const draft = translate({ ...context, config: { ...context.config, refuse } }, paths["app/Page.tsx"]!, PAGE);
  assert.deepEqual(draft.refused.map((row) => row.line), [line]);
  assert.match(draft.refused[0]!.reason, /held by the replay: not followed \(opaque\): .*passes tone/);
  assert.ok(draft.rules.some((rule) => rule.uses.some((use) => use.classes === "mt-2")));
});

test("followed: a template join, a list joined with spaces, a component's spread object, a caller's spreads and an imported constant", () => {
  const NAME = `export function Name({ className }: { className?: string }) {
  return <span className={\`\${className ?? ""} capitalize\`.trim()} />;
}
`;
  const CHIP = `import styles from "./chip.module.css";
export function Chip({ className }: { className?: string }) {
  return <span className={[styles.chip, className].filter(Boolean).join(" ")} />;
}
`;
  const CLIP = `${head}import styles from "./clip.module.css";
export function Clip({ className, text }: { className?: string; text: string }) {
  const attrs = { className: cn(styles.clip, className), title: text };
  return <span {...attrs}>{text}</span>;
}
`;
  const MARK = `export function mark(id: string): { "data-mark": string } {
  return { "data-mark": id };
}
`;
  const WORDS = `export const MUTED = "text-xs text-foreground";\n`;
  const PAGE = `${head}import { Name } from "../ui/name";
import { Chip } from "../ui/chip";
import { Clip } from "../ui/clip";
import { Pill } from "../ui/pill";
import { mark } from "../lib/mark";
import { MUTED } from "./words";

const QUIET = { "data-quiet": true };
const LOUD = { className: "text-lg" };

export function Page() {
  return (
    <>
      <Name className="text-sm" />
      <Chip className="p-3" />
      <Clip text="x" className="whitespace-normal" />
      <Pill {...QUIET} className="mt-1" />
      <Pill {...LOUD} />
      <Pill {...mark("opened")} className="mt-2" />
      <Pill className={cn("mt-3", MUTED)} />
    </>
  );
}
`;
  const { run } = project("followed", {
    "ui/name.tsx": NAME,
    "ui/chip.tsx": CHIP,
    "ui/chip.module.css": ".chip {\n  padding: 0.25rem;\n}\n",
    "ui/clip.tsx": CLIP,
    "ui/clip.module.css": ".clip {\n  overflow: hidden;\n  white-space: nowrap;\n}\n",
    "ui/pill.tsx": PILL,
    "lib/mark.ts": MARK,
    "app/words.ts": WORDS,
    "app/Page.tsx": PAGE,
  });
  const report = run();
  // Nothing on the page is left unfollowed.
  assert.deepEqual(report.notFollowed, []);
  assert.equal(report.components.find((row) => row.name === "Name")?.sites[0]?.element, "span");
  assert.equal(report.components.find((row) => row.name === "Clip")?.sites[0]?.element, "span");

  const at = (piece: string) => report.findings.find((finding) => finding.line === lineOf(PAGE, piece));
  // The list join and the spread object put a Module class on the element, which the caller's rule now ties with.
  const chip = at(`<Chip className="p-3"`);
  assert.ok(chip?.changes.some((change) => change.prop === "padding-left" && change.before === "4px" && change.after === "12px" && change.order === "component first"), show(chip));
  const clip = at(`<Clip text="x"`);
  assert.ok(clip?.changes.some((change) => change.prop === "white-space" && change.before === "nowrap" && change.after === "normal"), show(clip));
  assert.equal(report.findings.length, 2, show(report.findings));
});

test("a value a migration leaves as a utility, beside a site's converted literals, can flip the winner", () => {
  const STATUS_TONE = `${head}
const TONES = [
  { id: "ok", className: "text-primary" },
  { id: "off", className: "text-border" },
];

export function Status({ id }: { id: string }) {
  const tone = TONES.find((row) => row.id === id);
  return <span className={cn("text-sm text-foreground", tone?.className)}>{id}</span>;
}
`;
  const { paths, run } = project("stays", { "app/Status.tsx": STATUS_TONE, "ui/status.tsx": STATUS_TONE });
  const report = run();
  // In the ui layer the site's rule stays below the utility it lost to: only the unlayered file changes.
  assert.equal(report.findings.length, 1, show(report.findings));
  const finding = report.findings[0]!;
  assert.equal(finding.file, "stays/app/Status.tsx");
  assert.equal(finding.line, lineOf(STATUS_TONE, `className={cn(`));
  assert.equal(finding.component, "span");
  assert.deepEqual(finding.scenarios, ["caller"]);
  assert.deepEqual(finding.stays?.map((row) => [row.line, row.text]), [
    [lineOf(STATUS_TONE, `"text-primary"`), "text-primary"],
    [lineOf(STATUS_TONE, `"text-border"`), "text-border"],
  ]);
  // tailwind-merge dropped text-foreground for the map's colour; the Module's colour now beats the utility.
  const colour = finding.changes.find((change) => change.prop === "color");
  assert.ok(colour, show(finding.changes));
  assert.notEqual(colour.before, colour.after);
  assert.deepEqual(report.notFollowed, []);

  const refuse = refuseFindings(report.findings, { root: scratch });
  const draft = translate({ ...context, config: { ...context.config, refuse } }, paths["app/Status.tsx"]!, STATUS_TONE);
  assert.deepEqual(draft.refused.map((row) => row.line), [finding.line]);
});

test("both themes are compared: a change only the dark theme sees is reported as the dark theme's", () => {
  const SWATCH = `${head}
export function Swatch({ className }: { className?: string }) {
  return <div className={cn("dark:bg-border", className)} />;
}
`;
  const PAGE = `import { Swatch } from "../ui/swatch";
export const Page = () => <Swatch className="bg-primary" />;
`;
  const { run } = project("themes", { "ui/swatch.tsx": SWATCH, "app/Page.tsx": PAGE });
  const report = run();
  assert.equal(report.findings.length, 1, show(report.findings));
  const changes = report.findings[0]!.changes;
  assert.ok(changes.some((change) => change.scenario === "caller" && change.prop === "background-color"), show(changes));
  assert.ok(changes.every((change) => change.themes.length === 1 && change.themes[0] === "dark"), show(changes));
});

test("a pair cut by a combination cap is reported, never passed", () => {
  const BUSY = `${head}
export function Busy({ className }: { className?: string }) {
  return <div className={cn("hover:bg-border focus:bg-border active:bg-border disabled:opacity-50 focus-visible:underline first:mt-0 last:mb-0 odd:bg-border even:bg-border sm:px-2 md:px-3 lg:px-4 xl:px-5", className)} />;
}
`;
  const PAGE = `import { Busy } from "../ui/busy";
export const Page = ({ wide }: { wide: boolean }) => (
  <>
    <Busy className="px-1" />
    <Busy className={wide ? "mt-1" : "mt-2"} />
  </>
);
`;
  const { paths, run } = project("cut", { "ui/busy.tsx": BUSY, "app/Page.tsx": PAGE });
  const report = run();
  const cut = report.notFollowed.filter((row) => row.reason === "combinations" && /more than 10 conditions on one box/.test(row.detail));
  const line = lineOf(PAGE, `className="px-1"`);
  assert.ok(cut.some((row) => row.line === line && row.site?.line === line), show(report.notFollowed));
  // Past maxCombinations, the site is listed too, with the site to hold.
  const capped = run({ maxCombinations: 1 });
  const conditional = lineOf(PAGE, `className={wide`);
  assert.ok(capped.notFollowed.some((row) => row.line === conditional && row.reason === "combinations" && row.site?.line === conditional), show(capped.notFollowed));
  // Neither passes: the gate holds both.
  const refuse = refuseFindings(capped.findings, { root: scratch, unresolved: [...report.notFollowed, ...capped.notFollowed] });
  const draft = translate({ ...context, config: { ...context.config, refuse } }, paths["app/Page.tsx"]!, PAGE);
  assert.deepEqual(draft.refused.map((row) => row.line).sort((a, b) => a - b), [line, conditional]);
});

test("verify --base proves against the file's own Module as the base had it", () => {
  // Inside the package, so the project resolves Tailwind and TypeScript from its node_modules.
  const dir = mkdtempSync(join(repo, "test", ".cli-verify-"));
  try {
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    write("theme.css", `@import "tailwindcss";\n`);
    write("downwash.config.mjs", `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"] } };\n`);
    const OLD_BOX = `import { cn } from "./cn";\nimport styles from "./Box.module.css";\nexport const a = <div className={cn(styles.box, "m-4")} />;\n`;
    const NEW_BOX = `import styles from "./Box.module.css";\nexport const a = <div className={styles.box} />;\n`;
    write("Box.tsx", OLD_BOX);
    write("Box.module.css", ".box {\n  margin: 2rem;\n}\n");
    write("Fresh.tsx", `export const b = <div className="m-4" />;\n`);
    // .box is on the p too, which has no Tailwind text of its own.
    write("Shared.tsx", `import { cn } from "./cn";\nimport styles from "./Shared.module.css";\nexport const a = <div className={cn(styles.box, "m-4")} />;\nexport const b = <p className={styles.box} />;\n`);
    write("Shared.module.css", ".box {\n  color: red;\n}\n");
    git("init", "-q");
    git("add", "-A");
    // A tree, not a commit: --base takes any tree-ish, and no identity is needed.
    const base = git("write-tree");
    // The conversion joined m-4's margin to .box, after .box's own: .box beat the utility before, and now says 1rem.
    const joined = ".box {\n  margin: 2rem;\n  margin: 1rem;\n}\n";
    write("Box.tsx", NEW_BOX);
    write("Box.module.css", joined);
    write("Fresh.tsx", `import styles from "./Fresh.module.css";\nexport const b = <div className={styles.a} />;\n`);
    write("Fresh.module.css", ".a {\n  margin: 1rem;\n}\n");
    // m-4's margin joined to .box: the div proves, and the p, which carries .box alone, gains the margin.
    write("Shared.tsx", `import styles from "./Shared.module.css";\nexport const a = <div className={styles.box} />;\nexport const b = <p className={styles.box} />;\n`);
    write("Shared.module.css", ".box {\n  color: red;\n  margin: 1rem;\n}\n");

    const cli = spawnSync(process.execPath, [join(repo, "src", "cli.ts"), "verify", "Box.tsx", "Fresh.tsx", "--base", base, "--config", join(dir, "downwash.config.mjs")], { cwd: dir, encoding: "utf8" });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    assert.match(cli.stdout, /FAIL Box\.tsx/);
    assert.match(cli.stdout, /margin-top: 32px -> 16px/);
    // A file with no Module at the base reads "" for it, and proves.
    assert.match(cli.stdout, /ok {3}Fresh\.tsx/);
    // The p is compared though it has no Tailwind text: alone, the file fails.
    const shared = spawnSync(process.execPath, [join(repo, "src", "cli.ts"), "verify", "Shared.tsx", "--base", base, "--config", join(dir, "downwash.config.mjs")], { cwd: dir, encoding: "utf8" });
    assert.equal(shared.status, 1, shared.stdout + shared.stderr);
    assert.match(shared.stdout, /FAIL Shared\.tsx: 1 sites proved/);
    // The reset's margin 0 is what the p had: the proof reads an unset margin as nothing, so the reset ranks.
    assert.match(shared.stdout, /line 4 \[light\] \(always\) margin-top: 0 -> 16px/);
    // Without the base text, the old side could read .box only from the new one, where the join proves
    // against itself: no difference shows, so the site is unproved instead of passed.
    const blind = verify(context, { file: join(dir, "Box.tsx"), oldSource: OLD_BOX, newSource: NEW_BOX, moduleCss: [joined] });
    assert.deepEqual(blind.differences, []);
    assert.deepEqual(blind.unproved.map((row) => row.line), [3]);
    assert.match(blind.unproved[0]!.reason, /\.box is read from the file's own Module, given only as it is now/);
    assert.equal(blind.proved, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrate --one-class proves each draft against the Module as it was, writes it, and verify --base agrees", () => {
  const dir = mkdtempSync(join(repo, "test", ".cli-migrate-"));
  try {
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    const read = (path: string) => readFileSync(join(dir, path), "utf8");
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [join(repo, "src", "cli.ts"), ...args, "--config", join(dir, "downwash.config.mjs")], { cwd: dir, encoding: "utf8" });
    write("theme.css", `@import "tailwindcss";\n`);
    write("downwash.config.mjs", `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"] } };\n`);
    const PANEL_CSS = ".panel {\n  overflow: clip;\n}\n";
    write("Panel.tsx", `import { cn } from "./cn";\nimport styles from "./Panel.module.css";\nexport const a = <div className={cn("flex p-2", styles.panel)} />;\n`);
    write("Panel.module.css", PANEL_CSS);
    git("init", "-q");
    git("add", "-A");
    const base = git("write-tree");

    const migrated = cli("migrate", "tailwind", "Panel.tsx", "--one-class", "--write", "--report", join(dir, "report.json"));
    assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);
    assert.match(migrated.stdout, /Panel\.tsx: 0 rules, 1 joined, 0 refused, 0 kept, 0 to read; 1 sites proved/);
    assert.match(read("Panel.tsx"), /<div className=\{styles\.panel\} \/>/);
    assert.ok(read("Panel.module.css").startsWith(PANEL_CSS));
    assert.match(read("Panel.module.css").slice(PANEL_CSS.length), /\.panel \{\n {2}display: flex;\n {2}padding: 0\.5rem;\n\}/);
    const [row] = JSON.parse(read("report.json")) as { joined: { name: string }[]; proof: { proved: number; unproved: unknown[] } }[];
    assert.deepEqual([row!.joined.map((rule) => rule.name), row!.proof.proved, row!.proof.unproved], [["panel"], 1, []]);

    // What it wrote proves against the base, which holds the Module as it was.
    const verified = cli("verify", "Panel.tsx", "--base", base);
    assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    assert.match(verified.stdout, /ok {3}Panel\.tsx: 1 sites proved/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replay fails what a merge drops from one list, and --strict what it can't follow: an import that resolves to nothing, a file named that isn't there", () => {
  const dir = mkdtempSync(join(repo, "test", ".cli-replay-"));
  try {
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [join(repo, "src", "cli.ts"), ...args, "--config", join(dir, "downwash.config.mjs")], { cwd: dir, encoding: "utf8" });
    write("theme.css", `@import "tailwindcss";\n`);
    write("downwash.config.mjs", `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"] } };\n`);
    write("Box.tsx", `import { cn } from "./cn";\nexport function Box({ className }: { className?: string }) {\n  return <div className={cn(className)} />;\n}\n`);
    write("Page.tsx", `import { Box } from "./Box";\nexport const a = <Box className="px-2 p-4" />;\n`);
    write("Other.tsx", `import { Tag } from "@/Tag";\nexport const b = <Tag className="mt-2" />;\n`);
    git("init", "-q");
    git("add", "-A");

    // tailwind-merge keeps p-4 alone; the caller's rule keeps px-2's sides.
    const merged = cli("replay", "Page.tsx");
    assert.equal(merged.status, 1, merged.stdout + merged.stderr);
    assert.match(merged.stdout, /FAIL Page\.tsx:2 <Box>/);
    assert.match(merged.stdout, /padding-left: 16px -> 8px/);

    // An import that resolves to nothing is listed, and fails the run with --strict, as a file named that isn't there does.
    const listed = cli("replay", "Other.tsx");
    assert.equal(listed.status, 0, listed.stdout + listed.stderr);
    assert.match(listed.stdout, /not followed: 1 import/);
    const strict = cli("replay", "Other.tsx", "Gone.tsx", "--strict");
    assert.equal(strict.status, 1, strict.stdout + strict.stderr);
    assert.match(strict.stdout, /OPEN Other\.tsx:2 \(import\) .*"@\/Tag", which resolves to no source file/);
    assert.match(strict.stdout, /OPEN Gone\.tsx \(file\) Gone\.tsx doesn't exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stylesheet @import of a path the config says the site serves from elsewhere is said once a run, not followed by choice, and fails nothing, --strict included", () => {
  const dir = mkdtempSync(join(repo, "test", ".cli-elsewhere-"));
  try {
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [join(repo, "src", "cli.ts"), ...args, "--config", join(dir, "downwash.config.mjs")], { cwd: dir, encoding: "utf8" });
    const config = (more: string) =>
      write("downwash.config.mjs", `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"]${more} } };\n`);
    write("theme.css", `@import "/cdn/fonts.css";\n@import "tailwindcss";\n`);
    write("Box.tsx", `export const a = <div className="p-4" />;\n`);
    const git = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
    assert.equal(git.status, 0, git.stderr);
    spawnSync("git", ["add", "-A"], { cwd: dir });

    // Named, it's said once, though the stylesheet and the token sheet both import it, and nothing is open.
    config(`, servedElsewhere: ["/cdn/"]`);
    const named = cli("replay", "Box.tsx", "--strict");
    assert.equal(named.status, 0, named.stdout + named.stderr);
    const said = named.stdout.split("\n").filter((line) => line.startsWith("not followed, by choice:"));
    assert.deepEqual(said, [`not followed, by choice: @import "/cdn/fonts.css" in theme.css: the site serves it from outside the project (servedElsewhere)`]);
    assert.doesNotMatch(named.stdout, /OPEN /);

    // Not named, it's an import the run couldn't follow, and --strict fails on it.
    config("");
    const unnamed = cli("replay", "Box.tsx", "--strict");
    assert.equal(unnamed.status, 1, unnamed.stdout + unnamed.stderr);
    assert.match(unnamed.stdout, /OPEN theme\.css \(import\) @import "\/cdn\/fonts\.css" isn't read/);
    assert.doesNotMatch(unnamed.stdout, /not followed, by choice/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Module's @import of a path the config says the site serves from elsewhere is said once a run, though two files verified read it, and proves", () => {
  const dir = mkdtempSync(join(repo, "test", ".cli-module-elsewhere-"));
  try {
    const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    write("theme.css", `@import "tailwindcss";\n`);
    write(
      "downwash.config.mjs",
      `export default { migrate: { root: ${JSON.stringify(dir)}, stylesheet: "theme.css", tokens: ["theme.css"], scales: false, mergeFunctions: ["cn"], joinFunctions: ["clsx"], servedElsewhere: ["/cdn/"] } };\n`,
    );
    write("Card.tsx", `export const a = <div className="p-4" />;\n`);
    write("Other.tsx", `export const b = <p className="p-4" />;\n`);
    git("init", "-q");
    git("add", "-A");
    const base = git("write-tree");
    write("Card.module.css", `@import "/cdn/icons.css";\n.card {\n  padding: 1rem;\n}\n`);
    write("Card.tsx", `import styles from "./Card.module.css";\nexport const a = <div className={styles.card} />;\n`);
    write("Other.tsx", `import styles from "./Card.module.css";\nexport const b = <p className={styles.card} />;\n`);

    const cli = spawnSync(process.execPath, [join(repo, "src", "cli.ts"), "verify", "Card.tsx", "Other.tsx", "--base", base, "--config", join(dir, "downwash.config.mjs")], { cwd: dir, encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    const said = cli.stdout.split("\n").filter((line) => line.startsWith("not followed, by choice:"));
    assert.deepEqual(said, [`not followed, by choice: @import "/cdn/icons.css" in Card.module.css: the site serves it from outside the project (servedElsewhere)`]);
    assert.match(cli.stdout, /ok {3}Card\.tsx/);
    assert.match(cli.stdout, /ok {3}Other\.tsx/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const TRAY = `${head}import styles from "./tray.module.css";

export function Tray({ className, children }: { className?: string; children?: React.ReactNode }) {
  return <div className={cn("rounded-md px-2 text-xs", styles.tray, className)}>{children}</div>;
}
`;
const TRAY_CSS = ".tray {\n  overflow: clip;\n}\n";
const SHELF = `import { Tray } from "../ui/tray";
export function Shelf() {
  return (
    <>
      <Tray className="text-[10px]">a</Tray>
      <Tray className="rounded-sm px-4">b</Tray>
      <Tray className="mt-2">c</Tray>
    </>
  );
}
`;

test("with oneClass, a component whose element took a joined rule replays the same findings as with it off", () => {
  const { paths, run } = project("one-class", { "ui/tray.tsx": TRAY, "ui/tray.module.css": TRAY_CSS, "app/Shelf.tsx": SHELF });
  // The component's string goes under .tray, the class its element already has: no rule of its own.
  const draft = translate(context, paths["ui/tray.tsx"]!, TRAY, { oneClass: true });
  assert.deepEqual([draft.joined.map((rule) => rule.name), draft.rules.length], [["tray"], 0]);

  const off = run();
  const on = run({ oneClass: true });
  assert.ok(off.findings.some((finding) => finding.scenarios.some((scenario) => scenario !== "caller")), show(off.findings));
  assert.deepEqual(on.findings, off.findings);
  assert.deepEqual([on.pairs, on.notFollowed], [off.pairs, off.notFollowed]);
});
