// Where the proof was blind: each test is a conversion that renders differently, or a rule the proof never
// reached, that the proof must now catch, beside a control that still proves.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { cascade, cascadeWinners, type Entry } from "../src/css/cascade.ts";
import postcss, { type AtRule } from "postcss";
import { readModule, readStylesheet, readTokens, emptyTables, rootFile, withRootImports } from "../src/css/sheet.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate } from "../src/migrate/translate.ts";
import { verify, type VerifyReport } from "../src/migrate/verify.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-soundness-"));
const themeFile = join(root, "test", ".verify-soundness.tmp.css");

// The project's stylesheet: its own layer order, global classes in the components layer and one unlayered.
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
@layer components {
  .callout { padding: 2rem; }
  .frosted { -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); -webkit-background-clip: text; background-clip: text; }
}
.banner { padding: 2rem; }
`;

const NEW_TOKENS = `
:root { --foreground: hsl(0 0% 10%); --primary: hsl(200 80% 40%); --border: hsl(0 0% 90%); }
.dark { --foreground: hsl(0 0% 90%); --primary: hsl(200 80% 60%); --border: hsl(0 0% 20%); }
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  writeFileSync(join(scratch, "tokens.css"), NEW_TOKENS);
  const config: MigrateConfig = {
    root,
    stylesheet: "test/.verify-soundness.tmp.css",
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

/** A context whose Module for files matching `match` goes in `layer`. */
function layered(match: RegExp, layer: string) {
  return { ...context, config: { ...context.config, layers: [{ match, layer }] } };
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

// Reading a Module: what readModule used to drop.

test("a Module's layers, its !important and the selectors it can't pin are kept", () => {
  const rules = readModule(`@layer low, high;
@layer high { .a { color: red !important; padding: 1px; } }
.b { color: blue; }
.wrap .b { color: green; }
:global(.dark) .a { color: black; }
`);
  assert.deepEqual(rules.layers, ["low", "high"]);
  const [a] = rules.byClass.get("a")!;
  assert.equal(a!.layer, "high");
  assert.deepEqual(a!.decls, [{ prop: "color", value: "red", important: true }, { prop: "padding", value: "1px" }]);
  assert.equal(rules.byClass.get("b")![0]!.layer, undefined);
  assert.deepEqual(
    rules.otherRules.map((rule) => [rule.selector, rule.classes, rule.subjectClasses]),
    [
      [".wrap .b", ["wrap", "b"], ["b"]],
      [":global(.dark) .a", ["a"], ["a"]],
    ],
  );
});

test("a stylesheet's @import keeps its layer, its supports() and its media list for the rules it brings", () => {
  const dir = join(scratch, "imports");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "print.css"), ".note { color: red; }\n");
  writeFileSync(join(dir, "grid.css"), ".tiles { display: grid; }\n");
  writeFileSync(join(dir, "plain.css"), ".plain { margin: 0; }\n");
  writeFileSync(join(dir, "options.css"), ".opt { padding: 0; }\n");
  writeFileSync(
    join(dir, "main.css"),
    `@layer base, components;
@import "./print.css" layer(components) print;
@import "./grid.css" supports(display: grid) screen and (min-width: 40rem);
@import "./plain.css" all;
@import "./options.css" layer(base) source(none);
`,
  );
  const sheet = readStylesheet(join(dir, "main.css"), root);
  const read = (name: string) => sheet.byClass.get(name)!.map((entry) => [entry.at, entry.layer]);
  assert.deepEqual(read("note"), [[["@media print"], "components"]]);
  assert.deepEqual(read("tiles"), [[["@supports (display: grid)", "@media screen and (min-width: 40rem)"], undefined]]);
  // `all` is every medium; what isn't a media list, an option the build reads, is no condition.
  assert.deepEqual(read("plain"), [[[], undefined]]);
  assert.deepEqual(read("opt"), [[[], "base"]]);
});

test("a sheet imported under supports() or a media list brings no tokens; one imported plainly or into a layer does", () => {
  const dir = join(scratch, "token-imports");
  mkdirSync(dir, { recursive: true });
  const sheet = (name: string, token: string) => writeFileSync(join(dir, name), `:root { ${token}: 1px; }\n`);
  for (const name of ["wide", "modern", "plain", "layered", "twice", "deep"]) sheet(`${name}.css`, `--${name}`);
  writeFileSync(join(dir, "inner.css"), `@import "./deep.css";\n`);
  writeFileSync(
    join(dir, "tokens.css"),
    `@import "./wide.css" screen and (min-width: 40rem);
@import "./modern.css" supports(color: oklch(0 0 0));
@import "./plain.css" all;
@import "./layered.css" layer(tokens);
@import "./twice.css" print;
@import "./twice.css";
@import "./inner.css" print;
`,
  );
  const tables = readTokens([join(dir, "tokens.css")], root);
  // `all` is every medium, and a layer is no condition. A sheet imported under a condition and again
  // without one is read the second time.
  for (const name of ["--plain", "--layered", "--twice"]) {
    assert.equal(tables.light.get(name), "1px", name);
    assert.equal(tables.dark.get(name), "1px", name);
  }
  // Under a condition, or through a sheet imported under one, a token holds only where that does.
  for (const name of ["--wide", "--modern", "--deep"]) {
    assert.ok(!tables.names.has(name) && !tables.light.has(name) && !tables.dark.has(name), name);
  }
});

test("a token sheet's @import of a sheet that can't be parsed is unread, and the rest of the tokens are read", () => {
  const dir = join(scratch, "token-broken");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "broken.css"), ":root { --broken: 1px;\n");
  writeFileSync(join(dir, "kept.css"), ":root { --kept: 1px; }\n");
  writeFileSync(join(dir, "tokens.css"), `@import "./broken.css";\n@import "./kept.css";\n:root { --own: 1px; }\n`);
  const tables = readTokens([join(dir, "tokens.css")], root);
  assert.deepEqual([tables.light.get("--kept"), tables.light.get("--own"), tables.names.has("--broken")], ["1px", "1px", false]);
  assert.deepEqual(tables.unread?.map((row) => row.spec), ["./broken.css"]);
  assert.match(tables.unread![0]!.reason, /^\.\/broken\.css can't be read: Unclosed block/);
});

test("an @import from the root is read from the project's root; one with no file there is said, and nothing is read for it", () => {
  const project = join(scratch, "rooted");
  mkdirSync(join(project, "styles"), { recursive: true });
  mkdirSync(join(project, "theme"), { recursive: true });
  writeFileSync(join(project, "theme", "extra.css"), ":root { --extra: 1px; }\n.extra { color: red; }\n");
  const main = join(project, "styles", "main.css");
  writeFileSync(main, `@import "/theme/extra.css" layer(theme);\n@import "/nowhere.css";\n@import "//cdn.example.com/remote.css";\n`);
  const sheet = readStylesheet(main, project);
  assert.deepEqual(sheet.byClass.get("extra")?.map((entry) => entry.layer), ["theme"]);
  const tables = readTokens(["styles/main.css"], project);
  assert.equal(tables.light.get("--extra"), "1px");
  // The root it means may be another, such as a site's public folder: unknown here. A URL's is no file.
  for (const unread of [sheet.unread, tables.unread]) {
    assert.deepEqual(unread?.map((row) => [row.file, row.spec]), [[main, "/nowhere.css"]]);
    assert.match(unread![0]!.reason, /^no \/nowhere\.css under the project's root/);
  }

  // verify says so for every file: what that sheet would bring to the cascade isn't compared.
  const lostSheet = join(project, "lost.css");
  writeFileSync(lostSheet, `@import "/nowhere.css";\n${THEME}`);
  const lost = { ...context, config: { ...context.config, stylesheet: lostSheet } };
  const report = convert(`export const a = <div className="p-4" />;\n`, "Lost.tsx", lost).check();
  assert.deepEqual(report.differences, []);
  assert.deepEqual(
    report.unproved.map((row) => [row.line, /^@import "\/nowhere\.css" in .*lost\.css isn't read: no \/nowhere\.css under the project's root/.test(row.reason)]),
    [[0, true]],
    JSON.stringify(report.unproved),
  );
});

test("an @import from the root the project's root doesn't hold is read from its public folder: public by default, or the one named", () => {
  const project = join(scratch, "served");
  mkdirSync(join(project, "public", "fonts"), { recursive: true });
  mkdirSync(join(project, "static"), { recursive: true });
  writeFileSync(join(project, "public", "fonts", "face.css"), ":root { --face: 1px; }\n.face { color: red; }\n");
  writeFileSync(join(project, "static", "other.css"), ":root { --other: 1px; }\n");
  writeFileSync(join(project, "main.css"), `@import "/fonts/face.css";\n@import "/other.css";\n`);
  // By default, `public` under the root, where it exists.
  const sheet = readStylesheet(join(project, "main.css"), project);
  assert.ok(sheet.byClass.has("face"));
  assert.deepEqual(sheet.unread?.map((row) => [row.spec, row.reason]), [["/other.css", "no /other.css under the project's root or its public folder (public)"]]);
  assert.equal(readTokens(["main.css"], project).light.get("--face"), "1px");
  // Named, that folder is looked in instead.
  const named = readTokens(["main.css"], project, emptyTables(), { publicFolder: "static" });
  assert.equal(named.light.get("--other"), "1px");
  assert.equal(named.light.has("--face"), false);
  assert.deepEqual(named.unread?.map((row) => [row.spec, row.reason]), [["/fonts/face.css", "no /fonts/face.css under the project's root or its public folder (static)"]]);
  // The project's root first.
  mkdirSync(join(project, "fonts"), { recursive: true });
  writeFileSync(join(project, "fonts", "face.css"), ":root { --face: 2px; }\n");
  assert.equal(readTokens(["main.css"], project).light.get("--face"), "2px");
});

test("verify reads a stylesheet's import from the public folder, and says one neither place holds on every file", () => {
  const project = join(scratch, "served-app");
  mkdirSync(join(project, "public"), { recursive: true });
  writeFileSync(join(project, "public", "fonts.css"), "@font-face { font-family: Body; src: local(Body); }\n");
  const at = (name: string, imports: string) => {
    writeFileSync(join(project, name), `${imports}${THEME}`);
    return { ...context, config: { ...context.config, root: project, stylesheet: name } };
  };
  // A sheet the site serves at its root blocks nothing once it's found there.
  const served = at("served.css", `@import "/fonts.css";\n`);
  provedClean(convert(`export const a = <div className="p-4" />;\n`, "ServedA.tsx", served).check());
  // One neither place holds is said on each file, its import in no file's Modules: the stylesheet applies to
  // the whole page, so no file can be shown untouched by it.
  const gone = at("lost-app.css", `@import "/gone.css";\n`);
  for (const name of ["GoneA.tsx", "GoneB.tsx"]) {
    const report = convert(`export const a = <div className="m-2" />;\n`, name, gone).check();
    assert.deepEqual(report.differences, [], name);
    assert.deepEqual(
      report.unproved.map((row) => [row.line, row.reason]),
      [[0, `@import "/gone.css" in lost-app.css isn't read: no /gone.css under the project's root or its public folder (public)`]],
      name,
    );
  }
});

test("a Module imported from the root, and one composed from, are found as an @import from the root is", () => {
  const project = join(scratch, "rooted-modules");
  mkdirSync(join(project, "ui"), { recursive: true });
  mkdirSync(join(project, "public", "shared"), { recursive: true });
  writeFileSync(join(project, "ui", "loud.module.css"), ".box {\n  padding: 9rem;\n}\n");
  writeFileSync(join(project, "ui", "even.module.css"), ".box {\n  padding: 1rem;\n}\n");
  writeFileSync(join(project, "public", "shared", "spaced.module.css"), ".base {\n  margin: 9rem;\n}\n.even {\n  margin: 1rem;\n}\n");
  const rooted = { ...context, config: { ...context.config, root: project } };
  const oldSource = `export const a = <div className="m-4 p-4" />;\n`;

  // `import … from "/ui/…"`: the project's root.
  const imported = (sheet: string) =>
    verify(rooted, { file: join(project, "A.tsx"), oldSource: `export const a = <div className="p-4" />;\n`, newSource: `import shared from "/ui/${sheet}";\nexport const a = <div className={shared.box} />;\n`, moduleCss: [] });
  const loud = imported("loud.module.css");
  assert.ok(loud.differences.some((row) => row.prop === "padding-top" && row.before === "16px" && row.after === "144px"), JSON.stringify(loud));
  provedClean(imported("even.module.css"));

  // `composes … from "/shared/…"`: the public folder, the project's root having none.
  const composed = (name: string) =>
    verify(rooted, {
      file: join(project, "B.tsx"),
      oldSource,
      newSource: `import styles from "./B.module.css";\nexport const a = <div className={styles.c0} />;\n`,
      moduleCss: [`.c0 {\n  composes: ${name} from "/shared/spaced.module.css";\n  padding: 1rem;\n}\n`],
    });
  const far = composed("base");
  assert.ok(far.differences.some((row) => row.prop === "margin-top" && row.before === "16px" && row.after === "144px"), JSON.stringify(far));
  provedClean(composed("even"));
  // Neither place holds it: the class that composes from it isn't compared, and says so at its site.
  const missing = verify(rooted, {
    file: join(project, "B.tsx"),
    oldSource,
    newSource: `import styles from "./B.module.css";\nexport const a = <div className={styles.c0} />;\n`,
    moduleCss: [`.c0 {\n  composes: base from "/shared/gone.module.css";\n}\n`],
  });
  assert.ok(missing.unproved.some((row) => row.line === 1 && row.reason === "no rule for .c0"), JSON.stringify(missing));
});

test("a path from the root is read as a URL's: its query and fragment dropped, its escapes decoded, `\\` read as `/`, and no climb out of the root", () => {
  // Two folders above the project's root, a file the climb would reach.
  const above = join(scratch, "climb");
  const project = join(above, "a", "app");
  mkdirSync(join(project, "my theme"), { recursive: true });
  writeFileSync(join(above, "x.module.css"), ".outside { color: red; }\n");
  writeFileSync(join(project, "theme.css"), ":root { --queried: 1px; }\n.queried { color: red; }\n");
  writeFileSync(join(project, "my theme", "spaced.css"), ":root { --spaced: 1px; }\n");
  writeFileSync(join(project, "hashed.css"), ":root { --hashed: 1px; }\n");
  const main = join(project, "main.css");
  writeFileSync(main, `@import "/theme.css?v=2";\n@import "/my%20theme/spaced.css";\n@import "/hashed.css#x";\n`);
  const sheet = readStylesheet(main, project);
  assert.ok(sheet.byClass.has("queried"));
  assert.equal(sheet.unread, undefined, JSON.stringify(sheet.unread));
  const tables = readTokens(["main.css"], project);
  for (const name of ["--queried", "--spaced", "--hashed"]) assert.equal(tables.light.get(name), "1px", name);
  assert.equal(tables.unread, undefined);

  // A climb written the Windows way stays at the root on every platform: the file above it is never found.
  const climb = "/..\\..\\x.module.css";
  const found = rootFile(climb, project);
  assert.ok("missing" in found, JSON.stringify(found));
  assert.equal(found.missing, `no ${climb} under the project's root, and it has no public folder: name one with publicFolder`);
  // A Module imported so is the one at the root, where there is one.
  writeFileSync(join(project, "x.module.css"), ".inside { color: red; }\n");
  assert.deepEqual(rootFile(climb, project), { path: join(project, "x.module.css") });
  const rooted = { ...context, config: { ...context.config, root: project } };
  const report = verify(rooted, {
    file: join(project, "A.tsx"),
    oldSource: `export const a = <div className="p-4" />;\n`,
    newSource: `import s from "${climb.replaceAll("\\", "\\\\")}";\nexport const a = <div className={s.outside} />;\n`,
    moduleCss: [],
  });
  assert.ok(report.unproved.some((row) => row.reason === "no rule for .outside"), JSON.stringify(report.unproved));
});

test("an unquoted @import url(), and a quoted one with spaces inside it, are read as a quoted @import is", () => {
  const project = join(scratch, "unquoted");
  mkdirSync(join(project, "styles"), { recursive: true });
  writeFileSync(join(project, "plain.css"), ":root { --plain: 1px; }\n.plain { color: red; }\n");
  writeFileSync(join(project, "spaced.css"), ":root { --spaced: 1px; }\n.spaced { color: red; }\n");
  writeFileSync(join(project, "styles", "near.css"), ":root { --near: 1px; }\n.near { color: red; }\n");
  const main = join(project, "styles", "main.css");
  writeFileSync(main, `@import url(/plain.css);\n@import url( "/spaced.css" ) layer(theme);\n@import url( './near.css' ) print;\n@import url(/gone.css);\n`);
  const sheet = readStylesheet(main, project);
  const read = (name: string) => sheet.byClass.get(name)?.map((entry) => [entry.at, entry.layer]);
  assert.deepEqual(read("plain"), [[[], undefined]]);
  assert.deepEqual(read("spaced"), [[[], "theme"]]);
  assert.deepEqual(read("near"), [[["@media print"], undefined]]);
  // One that names no file is said, as a quoted one is.
  assert.deepEqual(sheet.unread?.map((row) => row.spec), ["/gone.css"]);
  const tables = readTokens(["styles/main.css"], project);
  assert.deepEqual([tables.light.get("--plain"), tables.light.get("--spaced"), tables.light.has("--near")], ["1px", "1px", false]);
  assert.deepEqual(tables.unread?.map((row) => row.spec), ["/gone.css"]);
});

test("an @import that names a folder is no file: it's said as unread, and verify neither throws nor proves past it", () => {
  const project = join(scratch, "folders");
  mkdirSync(join(project, "folder.css"), { recursive: true });
  mkdirSync(join(project, "styles", "parts"), { recursive: true });
  writeFileSync(join(project, "kept.css"), ":root { --kept: 1px; }\n");
  const main = join(project, "styles", "main.css");
  writeFileSync(main, `@import "/folder.css";\n@import "./parts";\n@import "/kept.css";\n`);
  const sheet = readStylesheet(main, project);
  assert.deepEqual(
    sheet.unread?.map((row) => [row.spec, row.reason]),
    [
      ["/folder.css", "/folder.css names a folder, not a file"],
      ["./parts", "./parts names a folder, not a file"],
    ],
  );
  const tables = readTokens(["styles/main.css"], project);
  assert.equal(tables.light.get("--kept"), "1px");
  assert.deepEqual(tables.unread?.map((row) => row.spec), ["/folder.css", "./parts"]);

  // verify reads the stylesheet past them, and says each on the file.
  writeFileSync(join(project, "theme.css"), `@import "/folder.css";\n${THEME}`);
  const at = { ...context, config: { ...context.config, root: project, stylesheet: "theme.css" } };
  const report = convert(`export const a = <div className="p-4" />;\n`, "Folder.tsx", at).check();
  assert.deepEqual(report.differences, []);
  assert.deepEqual(
    report.unproved.map((row) => [row.line, row.reason.endsWith(`isn't read: /folder.css names a folder, not a file`)]),
    [[0, true]],
    JSON.stringify(report.unproved),
  );
});

test("withRootImports hands a reader that resolves from the sheet's folder each import from the root as the file found, leaves out what isn't followed, and inlines a local sheet that holds one", () => {
  const project = join(scratch, "pointed");
  mkdirSync(join(project, "styles", "parts"), { recursive: true });
  mkdirSync(join(project, "public"), { recursive: true });
  writeFileSync(join(project, "theme.css"), ":root { --theme: 1px; }\n");
  writeFileSync(join(project, "public", "fonts.css"), "@font-face { font-family: Body; src: local(Body); }\n");
  // A local sheet that imports from the root itself, with paths Tailwind reads from its folder, and one that only
  // imports another local sheet.
  writeFileSync(
    join(project, "styles", "parts", "deep.css"),
    [
      `@import "/theme.css";`,
      `@import "/cdn/x.css";`,
      `@import "./near.css";`,
      `@import "./missing.css";`,
      `@plugin "./plug.js";`,
      `@plugin "@example/plugin";`,
      `@config "../tw.config.js";`,
      `@source "../src/**/*.tsx";`,
      `@source not "./skip";`,
      `.deep { color: red; }`,
      "",
    ].join("\n"),
  );
  writeFileSync(join(project, "styles", "parts", "near.css"), ".near { color: red; }\n");
  writeFileSync(join(project, "styles", "plain.css"), ".plain { color: red; }\n");
  const entry = join(project, "styles", "main.css");
  const text = [
    `@import "/theme.css" layer(theme);`,
    `@import url(/fonts.css) print;`,
    `@import "/public/fonts.css" print;`,
    `@import "/cdn/x.css";`,
    `@import "/gone.css";`,
    `@import "tailwindcss";`,
    `@import "./plain.css";`,
    `@import "./parts/deep.css" layer(parts) supports(display: grid) theme(inline) print;`,
    `.main { color: red; }`,
    "",
  ].join("\n");
  const out = withRootImports(text, entry, project, { servedElsewhere: ["/cdn/"] });
  const lines = out.split("\n");
  // From the root, as the file found, from the sheet's folder, keeping what follows the path.
  assert.ok(lines.includes(`@import "../theme.css" layer(theme);`), out);
  assert.ok(lines.includes(`@import "../public/fonts.css" print;`), out);
  // A `url()` Tailwind's loader leaves alone, so it's left as written.
  assert.ok(lines.includes(`@import url(/fonts.css) print;`), out);
  // Served from elsewhere, or held by no file: left out.
  assert.doesNotMatch(out, /cdn|gone/);
  // A package's, and a local sheet with nothing from the root in it, as written.
  assert.ok(lines.includes(`@import "tailwindcss";`) && lines.includes(`@import "./plain.css";`), out);
  // A local sheet that imports from the root is written in place as Tailwind's loader writes an import: its layer
  // inside `@media` with the rest of the import's text, Tailwind's own options included, inside `@supports`. Its own
  // paths are pointed from the entry's folder; a package's stays as written.
  assert.doesNotMatch(out, /deep\.css/);
  const inlined = postcss.parse(out);
  const supports = inlined.nodes.find((node): node is AtRule => node.type === "atrule" && node.name === "supports");
  assert.equal(supports?.params, "(display: grid)", out);
  const media = supports?.nodes?.[0] as AtRule | undefined;
  assert.deepEqual([media?.name, media?.params], ["media", "theme(inline) print"], out);
  const layer = media?.nodes?.[0] as AtRule | undefined;
  assert.deepEqual([layer?.name, layer?.params], ["layer", "parts"], out);
  const held = (layer?.nodes ?? []).map((node) => node.toString());
  assert.deepEqual(
    held,
    [
      `@import "../theme.css"`,
      `@import "./parts/near.css"`,
      `@import "./parts/missing.css"`,
      `@plugin "./parts/plug.js"`,
      `@plugin "@example/plugin"`,
      `@config "./tw.config.js"`,
      `@source "src/**/*.tsx"`,
      `@source not "parts/skip"`,
      ".deep { color: red; }",
    ],
    out,
  );
  assert.ok(lines.includes(".main { color: red; }"), out);
  /** The top of what one line comes to: each node's at-rule name and params. */
  const shapes = (line: string) =>
    postcss.parse(withRootImports(`${line}\n`, entry, project)).nodes.map((node) => (node.type === "atrule" ? [node.name, node.params] : [node.type]));
  // An `@reference` is loaded as an import is, under `@media reference`.
  assert.deepEqual(shapes(`@reference "./parts/deep.css";`), [["media", "reference"]]);
  // An empty `layer` or `supports()` counts as none where the loader checks for a second, so these load, wrapped as
  // the loader wraps them, an empty `supports()` included.
  assert.deepEqual(shapes(`@import "./parts/deep.css" layer layer(x);`), [["layer", "x"]]);
  assert.deepEqual(shapes(`@import "./parts/deep.css" supports() layer(y);`), [["supports", "()"]]);
  // A second named `layer`, or a second `supports()`, the loader leaves alone, so they stay as written.
  assert.deepEqual(shapes(`@import "/theme.css" layer(a) layer(b);`), [["import", `"/theme.css" layer(a) layer(b)`]]);
  // The loader loads `@import` and `@reference` named exactly so: one named in another case stays as written.
  assert.deepEqual(shapes(`@IMPORT "/theme.css";`), [["IMPORT", `"/theme.css"`]]);
  assert.deepEqual(shapes(`@Reference "./parts/deep.css";`), [["Reference", `"./parts/deep.css"`]]);
  // A sheet with no import from the root anywhere comes back as it was.
  assert.equal(withRootImports(`@import "./plain.css";\n.a { color: red; }\n`, entry, project), `@import "./plain.css";\n.a { color: red; }\n`);
});

test("a sheet imported with Tailwind's own options, written in place for an import from the root it holds, gives the oracle what Tailwind gives loading it itself", async () => {
  // Inside the package, so the stylesheet's Tailwind resolves from its node_modules.
  const project = mkdtempSync(join(root, "test", ".oracle-options-"));
  try {
    mkdirSync(join(project, "public"), { recursive: true });
    writeFileSync(join(project, "public", "fonts.css"), "@font-face { font-family: Body; src: local(Body); }\n");
    const brand = "@theme {\n  --color-brand: #f00;\n}\n";
    // The same sheet, once importing the public folder's file from the root, which Tailwind can't resolve itself, and
    // once by the relative path it resolves on its own; and a sheet of `@theme` alone.
    writeFileSync(join(project, "brand-rooted.css"), `@import "/fonts.css";\n${brand}`);
    writeFileSync(join(project, "brand-relative.css"), `@import "./public/fonts.css";\n${brand}`);
    writeFileSync(join(project, "brand-plain.css"), brand);
    /** What the oracle reads of the brand colour through one import line, or the error its load stops with. */
    const read = async (line: string, name: string) => {
      writeFileSync(join(project, name), `@import "tailwindcss";\n${line}\n`);
      try {
        const oracle = await loadOracle({ root: project, stylesheet: name });
        return JSON.stringify([oracle.classCss("text-brand"), oracle.theme("--color-brand")]);
      } catch (error) {
        return `error: ${error instanceof Error ? error.message : String(error)}`;
      }
    };
    // Each import line, and the wrapper the sheet written in its place must carry: what the loader makes of the rest.
    const lines = (sheet: string): [string, string | null][] => [
      [`@import "./${sheet}.css";`, null],
      [`@import "./${sheet}.css" theme(inline);`, "theme(inline)"],
      [`@import "./${sheet}.css" theme(reference);`, "theme(reference)"],
      [`@import "./${sheet}.css" prefix(tw);`, "prefix(tw)"],
      [`@import "./${sheet}.css" important;`, "important"],
      [`@reference "./${sheet}.css";`, "reference"],
    ];
    const rooted = lines("brand-rooted");
    const relative = lines("brand-relative");
    for (const [index, [line, media]] of rooted.entries()) {
      // What the oracle is handed: the sheet in place, under `@media` with what the loader reads from the line.
      const handed = postcss.parse(withRootImports(`${line}\n`, join(project, `rooted-${index}.css`), project));
      const wrapper = handed.nodes[0];
      if (media === null) assert.notEqual(wrapper?.type === "atrule" ? wrapper.name : wrapper?.type, "media", line);
      else assert.deepEqual(wrapper?.type === "atrule" ? [wrapper.name, wrapper.params] : [wrapper?.type], ["media", media], line);
      // And what it reads through it: as Tailwind reads the same sheet it loads itself, a refusal included.
      const written = await read(line, `rooted-${index}.css`);
      assert.equal(written, await read(relative[index]![0], `relative-${index}.css`), line);
      // A sheet that holds more than `@theme` imported with theme(reference): Tailwind refuses it either way, and the
      // load stops, never passes in silence.
      if (media === "theme(reference)") assert.match(written, /^error: [\s\S]*must only contain `@theme` blocks/, line);
      else if (media === null || media === "theme(inline)" || media === "reference") assert.doesNotMatch(written, /^error: /, line);
    }
    // A sheet of `@theme` alone takes theme(reference), and the options count: inline writes the value where a plain
    // import reads the variable.
    assert.doesNotMatch(await read(`@import "./brand-plain.css" theme(reference);`, "plain-reference.css"), /^error: /);
    assert.notEqual(await read(`@import "./brand-plain.css" theme(inline);`, "inline.css"), await read(`@import "./brand-plain.css";`, "bare.css"));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("a path from the root the config says the site serves from elsewhere isn't followed, by choice: it's no unread import, and blocks nothing", () => {
  const project = join(scratch, "elsewhere");
  mkdirSync(project, { recursive: true });
  const main = join(project, "main.css");
  writeFileSync(main, `@import "/cdn/fonts.css";\n@import "/vendor/a/b.css?v=1";\n@import "/gone.css";\n`);
  const options = { servedElsewhere: ["/cdn/fonts.css", "/vendor/"] };
  const sheet = readStylesheet(main, project, options);
  assert.deepEqual(sheet.elsewhere?.map((row) => row.spec), ["/cdn/fonts.css", "/vendor/a/b.css?v=1"]);
  assert.deepEqual(sheet.unread?.map((row) => row.spec), ["/gone.css"]);
  const tables = readTokens(["main.css"], project, emptyTables(), options);
  assert.deepEqual([tables.elsewhere?.length, tables.unread?.length], [2, 1]);
  // A path that only starts the same, outside the folder named, is no path under it.
  assert.equal(readStylesheet(main, project, { servedElsewhere: ["/vend/"] }).elsewhere, undefined);

  // verify proves past them: only the one neither named nor found is said.
  writeFileSync(join(project, "theme.css"), `@import "/cdn/fonts.css";\n${THEME}`);
  const served = { ...context, config: { ...context.config, root: project, stylesheet: "theme.css", servedElsewhere: ["/cdn/"] } };
  provedClean(convert(`export const a = <div className="p-4" />;\n`, "Served.tsx", served).check());
  const unnamed = { ...context, config: { ...context.config, root: project, stylesheet: "theme.css" } };
  assert.equal(convert(`export const a = <div className="p-4" />;\n`, "Unnamed.tsx", unnamed).check().unproved.length, 1);
});

test("the cascade ranks importance, then layer, then specificity, then order", () => {
  const rule = (layer: string | undefined, value: string, important = false, order = 0): Entry => ({
    at: [],
    states: [],
    subject: "",
    order,
    decls: [{ prop: "color", value, ...(important ? { important } : {}) }],
    ...(layer ? { layer } : {}),
  });
  const order = ["low", "high"];
  const when = { at: [], states: [] };
  // Normal: unlayered above every layer, a later layer above an earlier one, whatever the order of appearance.
  assert.equal(cascade([rule(undefined, "a", false, 0), rule("high", "b", false, 1)], when, order).get("color"), "a");
  assert.equal(cascade([rule("high", "b", false, 0), rule("low", "c", false, 1)], when, order).get("color"), "b");
  // Important: the reverse. An earlier layer's beats a later one's, and both beat an unlayered one's.
  assert.equal(cascade([rule("low", "c", true, 0), rule("high", "b", true, 1), rule(undefined, "a", true, 2)], when, order).get("color"), "c");
  assert.deepEqual(cascadeWinners([rule(undefined, "a", false, 5), rule("low", "c", true, 0)], when, order).get("color"), { value: "c", important: true });
});

// 1.2: layers, the classes a file's Module already holds, and kept classes.

test("a class the file's Module already holds is compared beside the new rule", () => {
  writeFileSync(file("Existing.module.css"), ".box {\n  padding: 2rem;\n}\n");
  const head = `import { cn } from "./cn";\nimport styles from "./Existing.module.css";\n`;
  // Unlayered, the Module's .box beat the utility; the new rule lands after it in the same sheet and wins.
  const { check } = convert(`${head}export const a = <div className={cn(styles.box, "p-4")} />;\n`, "Existing.tsx");
  const report = check();
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.before === "32px" && row.after === "16px"), JSON.stringify(report));
  // Control: nothing the two say overlaps.
  provedClean(convert(`${head}export const a = <div className={cn(styles.box, "m-4")} />;\n`, "Existing.tsx").check());
});

test("a kept global class in a layer is compared, so a Module below its layer is caught", () => {
  const source = `export const a = <div className="callout p-4" />;\n`;
  // The utility beat .callout (components); a Module in base loses to it.
  const low = convert(source, "Low.tsx", layered(/Low\.tsx$/, "base"));
  assert.match(low.draft.moduleCss, /^@layer base \{/);
  const report = low.check();
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.before === "16px" && row.after === "32px"), JSON.stringify(report));
  // Control: unlayered, the Module's rule is above every layer, as the utility was above .callout.
  provedClean(convert(source, "Low.tsx").check());
});

test("a kept global class's prefixes the build writes read alike on both sides; what they stand beside is compared", () => {
  // .frosted says -webkit-backdrop-filter and -webkit-background-clip, as the build would: on the element before
  // and after alike, they aren't a difference.
  provedClean(convert(`export const a = <div className="frosted md:hidden" />;\n`, "Frosted.tsx").check());
  // The blur itself is still compared: changed in the new rule, it's caught.
  const blurred = convert(`export const a = <div className="frosted backdrop-blur-sm" />;\n`, "Blurred.tsx");
  provedClean(blurred.check());
  const changed = blurred.draft.moduleCss.replace(/backdrop-filter: [^;]+;/, "backdrop-filter: blur(1px);");
  assert.notEqual(changed, blurred.draft.moduleCss);
  const report = blurred.check(changed);
  assert.ok(report.differences.some((row) => row.prop === "backdrop-filter" && row.after === "blur(1px)"), JSON.stringify(report));
});

test("a kept unlayered global class is compared, so a later unlayered Module is caught", () => {
  const source = `export const a = <div className="banner p-4" />;\n`;
  // The unlayered .banner beat the utility; an unlayered Module, later in the document, beats .banner.
  const report = convert(source, "Banner.tsx").check();
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.before === "32px" && row.after === "16px"), JSON.stringify(report));
  // Control: in a layer, the Module stays below .banner, as the utility did.
  provedClean(convert(source, "Banner.tsx", layered(/Banner\.tsx$/, "ui")).check());
});

// 1.5: what was skipped or misread.

test("!important in a Module is compared as important", () => {
  const { draft, check } = convert(`export const a = <div className="p-4" />;\n`, "Strong.tsx");
  const strong = draft.moduleCss.replace("padding: 1rem;", "padding: 1rem !important;");
  assert.notEqual(strong, draft.moduleCss);
  const report = check(strong);
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.after === "16px !important"), JSON.stringify(report));
  provedClean(check());
});

test("a joining call standing alone is compared", () => {
  const source = `import { cn } from "./cn";
export function Page() {
  const label = cn("p-4 font-semibold");
  return <Foo labelClass={label} />;
}
`;
  const { draft, check } = convert(source, "Lone.tsx");
  assert.match(draft.output, /const label = styles\.c0;/);
  const altered = draft.moduleCss.replace("padding: 1rem;", "padding: 9rem;");
  assert.notEqual(altered, draft.moduleCss);
  const report = check(altered);
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.after === "144px"), JSON.stringify(report));
  provedClean(check());
});

test("a class is looked up in the sheet its binding reads, not by name alone", () => {
  const oldSource = `export const a = <div className="p-4" />;\n`;
  const read = (binding: string) => `import styles from "./Two.module.css";\nimport motion from "./motion.module.css";\nexport const a = <div className={${binding}.pop} />;\n`;
  const sheets = [".pop { padding: 1rem; }\n", ".pop { padding: 9rem; }\n"];
  // One text per Module imported by a relative path, in import order: motion's .pop is 9rem.
  const report = verify(context, { file: file("Two.tsx"), oldSource, newSource: read("motion"), moduleCss: sheets });
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.after === "144px"), JSON.stringify(report));
  provedClean(verify(context, { file: file("Two.tsx"), oldSource, newSource: read("styles"), moduleCss: sheets }));
  // Only the file's own Module given: the other is read from its file.
  writeFileSync(file("motion.module.css"), sheets[1]!);
  const fromDisk = verify(context, { file: file("Two.tsx"), oldSource, newSource: read("motion"), moduleCss: [sheets[0]!] });
  assert.ok(fromDisk.differences.some((row) => row.prop === "padding-top" && row.after === "144px"), JSON.stringify(fromDisk));
});

test("a selector that names a compared class but can't be pinned to one element is unproved", () => {
  const { draft, check } = convert(`export const a = <div className="p-4" />;\n`, "Other.tsx");
  const report = check(`${draft.moduleCss}\n.wrap .c0 {\n  padding: 9rem;\n}\n`);
  assert.ok(report.unproved.some((row) => /\.wrap \.c0/.test(row.reason)), JSON.stringify(report));
  assert.equal(report.proved, 0);
  // Control: one that names no compared class.
  provedClean(check(`${draft.moduleCss}\n.wrap .elsewhere {\n  padding: 9rem;\n}\n`));
  // One that names .c0 only as the parent of the box it styles leaves the element's own box compared in full...
  const parent = `\n.c0[data-open] > .inner {\n  margin: 9rem;\n}\n`;
  provedClean(check(`${draft.moduleCss}${parent}`));
  // ...unless the site's own rules reach the boxes inside it too.
  const spaced = convert(`export const a = <div className="space-y-2" />;\n`, "Spaced.tsx");
  const reaching = spaced.check(`${spaced.draft.moduleCss}${parent}`);
  assert.ok(reaching.unproved.some((row) => /\.c0\[data-open\] > \.inner names \.c0 on a box beside or around/.test(row.reason)), JSON.stringify(reaching));
  provedClean(spaced.check());
});

test("a class read where no compared site reaches it is unproved", () => {
  const css = [".c0 {\n  padding: 9rem;\n}\n"];
  // A site with no class before is compared all the same: the class it reads now is new to the element.
  const oldSource = `export const a = (on: boolean, x: string) => <p className={on ? x : ""} />;\n`;
  const newSource = `import styles from "./Reach.module.css";\nexport const a = (on: boolean, x: string) => <p className={on ? x : styles.c0} />;\n`;
  const report = verify(context, { file: file("Reach.tsx"), oldSource, newSource, moduleCss: css });
  assert.deepEqual(report.structure, []);
  assert.ok(report.differences.some((row) => row.prop === "padding-top" && row.after === "144px"), JSON.stringify(report));
  // A site the old file doesn't have is paired with nothing, so what it reads is reached by no comparison.
  const added = `import styles from "./Reach.module.css";\nexport const a = (on: boolean, x: string) => <p className={on ? x : ""} />;\nexport const b = <i className={styles.c0} />;\n`;
  const unpaired = verify(context, { file: file("Reach.tsx"), oldSource, newSource: added, moduleCss: css });
  assert.ok(unpaired.unproved.some((row) => row.line === 3 && /\.c0 is read here, and no compared site reaches it/.test(row.reason)), JSON.stringify(unpaired));
  // Control: the same shape with classes on the old side converts and proves.
  provedClean(convert(`export const a = (on: boolean, x: string) => <p className={on ? x : "p-1"} />;\n`, "Reach.tsx").check());
});

// 1.6: combined conditions past the tenth.

test("an element with more than ten conditions reports the ones never combined", () => {
  const many = "p-1 first:p-2 last:p-3 odd:p-4 even:p-5 visited:p-6 open:p-7 checked:p-8 required:p-9 invalid:p-10 sm:p-11 md:p-12 ring-1 hover:ring-2 focus:ring-primary";
  const { check } = convert(`export const a = <a className="${many}" />;\n`, "Many.tsx");
  const report = check();
  assert.ok(report.unproved.some((row) => /more than 10 conditions/.test(row.reason)), JSON.stringify(report.unproved));
  // Control: at ten or fewer, every pair and three is worked out, and it proves.
  provedClean(convert(`export const a = <a className="ring-1 hover:ring-2 focus:ring-primary" />;\n`, "Few.tsx").check());
});

// 1.4: the transition shorthand.

test("a transition shorthand's reset of an earlier delay is modelled, and not written", () => {
  const source = `export const a = <div className="transition-colors delay-150 md:transition-opacity md:duration-300 md:ease-in" />;\n`;
  const { draft, check } = convert(source, "Delay.tsx");
  // The md rule doesn't say the delay, so it keeps its longhands and the base delay holds there.
  const md = /@media \(width >= 48rem\) \{([^}]*)\}/.exec(draft.moduleCss)?.[1] ?? "";
  assert.doesNotMatch(md, /transition:/, draft.moduleCss);
  provedClean(check());
  // What 0.2.2 printed at md: one line, which puts the delay back to 0s from 48rem.
  const said = (prop: string) => new RegExp(`${prop}: ([^;]+);`).exec(md)?.[1];
  const line = `transition: ${said("transition-property")} ${said("transition-duration")} ${said("transition-timing-function")};`;
  assert.doesNotMatch(line, /undefined/, draft.moduleCss);
  const folded = draft.moduleCss.replace(md, `\n      ${line}\n    `);
  const report = check(folded);
  assert.ok(report.differences.some((row) => row.prop === "transition-delay" && row.before === "150ms" && row.after === "0"), JSON.stringify(report));
});

test("a transition shorthand's second time is its delay", () => {
  const { draft, check } = convert(`export const a = <div className="transition-opacity duration-300" />;\n`, "Second.tsx");
  assert.match(draft.moduleCss, /transition: opacity 300ms ([^;]+);/);
  const late = draft.moduleCss.replace(/transition: opacity 300ms ([^;]+);/, "transition: opacity 300ms $1 2s;");
  const report = check(late);
  assert.ok(report.differences.some((row) => row.prop === "transition-delay" && row.after === "2s"), JSON.stringify(report));
  provedClean(check());
  // Control: a delay said as the shorthand's second time proves equal to the delay utility.
  const delayed = convert(`export const a = <div className="transition-opacity duration-300 delay-150" />;\n`, "Second.tsx");
  const inline = delayed.draft.moduleCss.replace(/transition: opacity 300ms ([^;]+);\s*transition-delay: 150ms;/, "transition: opacity 300ms $1 150ms;");
  assert.notEqual(inline, delayed.draft.moduleCss, delayed.draft.moduleCss);
  provedClean(delayed.check(inline));
});

// A site whose new declarations join a class the element already has from its own Module.

test("declarations joined to a class the element already has prove against the Module as it was", () => {
  const oldModuleCss = ".box {\n  color: red;\n}\n";
  const head = `import styles from "./Merged.module.css";\n`;
  const oldSource = `import { cn } from "./cn";\n${head}export const a = <div className={cn(styles.box, "m-4")} />;\n`;
  const newSource = `${head}export const a = <div className={styles.box} />;\n`;
  const merged = ".box {\n  color: red;\n  margin: 1rem;\n}\n";
  const check = (moduleCss: string) => verify(context, { file: file("Merged.tsx"), oldSource, newSource, moduleCss: [moduleCss], oldModuleCss });
  provedClean(check(merged));
  const report = check(merged.replace("margin: 1rem;", "margin: 9rem;"));
  assert.ok(report.differences.some((row) => row.prop === "margin-top" && row.before === "16px" && row.after === "144px"), JSON.stringify(report));
  // Where the class beat the utility before, it still has to: unlayered, .box's own margin held.
  const firm = ".box {\n  margin: 2rem;\n}\n";
  const kept = verify(context, { file: file("Merged.tsx"), oldSource, newSource, moduleCss: [firm], oldModuleCss: firm });
  provedClean(kept);
  const lost = verify(context, { file: file("Merged.tsx"), oldSource, newSource, moduleCss: [".box {\n  margin: 2rem;\n  margin: 1rem;\n}\n"], oldModuleCss: firm });
  assert.ok(lost.differences.some((row) => row.prop === "margin-top" && row.before === "32px" && row.after === "16px"), JSON.stringify(lost));
});

test("a Module class is compared at every site that reads it, whatever Tailwind text the site has", () => {
  const was = ".box {\n  color: red;\n}\n";
  const head = `import { cn } from "./cn";\nimport styles from "./Shared.module.css";\n`;
  const check = (oldSource: string, newSource: string, moduleCss: string, oldModuleCss = was) =>
    verify(context, { file: file("Shared.tsx"), oldSource, newSource, moduleCss: [moduleCss], oldModuleCss });

  // m-4's margin joined to .box: the div proves, and the p, which carries .box alone, gains the margin.
  const oldSource = `${head}export const a = <div className={cn(styles.box, "m-4")} />;\nexport const b = <p className={styles.box} />;\n`;
  const newSource = `${head}export const a = <div className={styles.box} />;\nexport const b = <p className={styles.box} />;\n`;
  const joined = ".box {\n  color: red;\n  margin: 1rem;\n}\n";
  const report = check(oldSource, newSource, joined);
  assert.ok(report.differences.some((row) => row.line === 4 && row.prop === "margin-top" && row.after === "16px"), JSON.stringify(report));
  assert.deepEqual([...new Set(report.differences.map((row) => row.line))], [4]);
  assert.equal(report.proved, 1);
  // Control: where .box said the margin before, the p had it too.
  provedClean(check(oldSource, newSource, joined, joined));

  // Each combination is compared, the one with no Tailwind text too: without p-4, .box's new padding shows.
  const sometimes = (piece: string) => `${head}export const c = (on: boolean) => <div className={cn(styles.box, on && ${piece})} />;\n`;
  const padded = check(sometimes(`"p-4"`), sometimes("styles.c0"), ".box {\n  color: red;\n  padding: 1rem;\n}\n\n.c0 {\n  padding: 1rem;\n}\n");
  assert.ok(padded.differences.some((row) => row.line === 3 && row.classes === "" && row.prop === "padding-top" && row.after === "16px"), JSON.stringify(padded));
  assert.ok(padded.differences.every((row) => row.classes === ""), JSON.stringify(padded.differences));
  provedClean(check(sometimes(`"p-4"`), sometimes("styles.c0"), `${was}\n.c0 {\n  padding: 1rem;\n}\n`));

  // A site no class is on, on either side, has nothing to compare and isn't counted.
  const bare = `${head}export const d = (x: string) => [<div className={cn(styles.box, "m-4")} />, <i className={x} />];\n`;
  const counted = check(bare, `${head}export const d = (x: string) => [<div className={styles.box} />, <i className={x} />];\n`, joined);
  provedClean(counted);
  assert.equal(counted.proved, 1);
});

test("a Module class read with a string key is compared as one read by name, in each form", () => {
  const was = ".box {\n  color: red;\n}\n";
  const joined = ".box {\n  color: red;\n  margin: 1rem;\n}\n";
  const head = `import { cn } from "./cn";\nimport styles from "./Keyed.module.css";\n`;
  for (const read of [`styles["box"]`, `styles['box']`, "styles[`box`]"]) {
    const oldSource = `${head}export const a = <div className={cn(${read}, "m-4")} />;\nexport const b = <p className={${read}} />;\n`;
    const newSource = `${head}export const a = <div className={${read}} />;\nexport const b = <p className={${read}} />;\n`;
    const check = (oldModuleCss: string) => verify(context, { file: file("Keyed.tsx"), oldSource, newSource, moduleCss: [joined], oldModuleCss });
    // m-4's margin joined to .box: the div proves, and the p, which carries .box alone, gains the margin.
    const report = check(was);
    assert.ok(report.differences.some((row) => row.line === 4 && row.prop === "margin-top" && row.after === "16px"), `${read}: ${JSON.stringify(report)}`);
    assert.deepEqual([...new Set(report.differences.map((row) => row.line))], [4], read);
    assert.equal(report.proved, 1, read);
    // Control: where .box said the margin before, the p had it too.
    provedClean(check(joined));
  }
  // A read the conversion adds, where no compared site reaches it, is unproved as one by name is.
  const oldSource = `export const a = (on: boolean, x: string) => <p className={on ? x : ""} />;\n`;
  const added = `import styles from "./KeyedReach.module.css";\nexport const a = (on: boolean, x: string) => <p className={on ? x : ""} />;\nexport const b = <i className={styles["c0"]} />;\n`;
  const unpaired = verify(context, { file: file("KeyedReach.tsx"), oldSource, newSource: added, moduleCss: [".c0 {\n  padding: 9rem;\n}\n"] });
  assert.ok(unpaired.unproved.some((row) => row.line === 3 && row.reason === ".c0 is read here, and no compared site reaches it"), JSON.stringify(unpaired));
});

test("a Module class read by a computed key is unproved where the site or its Module changed, never passed over", () => {
  writeFileSync(file("PickedShared.module.css"), ".big {\n  padding: 2rem;\n}\n");
  const head = `import { cn } from "./cn";\nimport styles from "./Picked.module.css";\nimport shared from "./PickedShared.module.css";\n`;
  const was = ".big {\n  margin: 2rem;\n}\n";
  const now = `${was}\n.c0 {\n  margin: 1rem;\n}\n`;
  const sites = (a: string) =>
    `${head}export const a = (size: string) => <div className={${a}} />;\n` +
    `export const b = (size: string) => <p className={shared[size]} />;\n` +
    `export const c = (size: string) => <i className={styles[size]} />;\n`;
  const oldSource = sites(`cn(styles[size], "m-4")`);
  const newSource = sites("cn(styles[size], styles.c0)");
  const reason = "styles[size] reads a class by a key that can't be read here, so what it gives can't be compared";
  // Line 4 converted beside it; line 6 is as it was, but its Module now holds .c0, which the key may read.
  // Line 5 reads a Module that's the same on both sides, from a site that's the same: as it was.
  const report = verify(context, { file: file("Picked.tsx"), oldSource, newSource, moduleCss: [now], oldModuleCss: was });
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(report.unproved.map((row) => [row.line, row.reason]), [[4, reason], [6, reason]]);
  // Control: nothing converted and the Module as it was, every read by a key is as it was.
  assert.deepEqual(verify(context, { file: file("Picked.tsx"), oldSource, newSource: oldSource, moduleCss: [was], oldModuleCss: was }).unproved, []);
  // A read by a key the conversion adds where no compared site reaches it is unproved too.
  const reading = verify(context, { file: file("Picked.tsx"), oldSource, newSource: `${newSource}export const pick = (tone: string) => styles[tone];\n`, moduleCss: [now], oldModuleCss: was });
  assert.ok(reading.unproved.some((row) => row.line === 7 && row.reason === "styles[tone] is read here, and no compared site reaches it"), JSON.stringify(reading.unproved));
});

test("a read into a Module's class is unproved where the site or its Module changed, never passed over", () => {
  const head = `import { cn } from "./cn";\nimport styles from "./Deep.module.css";\n`;
  const was = ".box {\n  margin: 2rem;\n}\n";
  const now = `${was}\n.c0 {\n  margin: 1rem;\n}\n`;
  const site = (rest: string) => `${head}export const a = <div className={cn(styles.box.on, ${rest})} />;\n`;
  const oldSource = site(`"m-4"`);
  const report = verify(context, { file: file("Deep.tsx"), oldSource, newSource: site("styles.c0"), moduleCss: [now], oldModuleCss: was });
  assert.deepEqual(report.structure, []);
  assert.deepEqual(report.differences, []);
  assert.deepEqual(
    report.unproved.map((row) => [row.line, row.kind, row.reason]),
    [[3, "unread", "styles.box.on reads into a Module's class, which can't be read here, so what it gives can't be compared"]],
  );
  assert.equal(report.proved, 0);
  // Control: nothing converted and the Module as it was, the read gives what it gave.
  assert.deepEqual(verify(context, { file: file("Deep.tsx"), oldSource, newSource: oldSource, moduleCss: [was], oldModuleCss: was }).unproved, []);
});

test("each side ranks its Modules by its own file's imports, so two in one layer that swap places are compared", () => {
  writeFileSync(file("OrderA.module.css"), ".box {\n  color: red;\n}\n");
  writeFileSync(file("OrderB.module.css"), ".box {\n  color: blue;\n}\n");
  const a = `import a from "./OrderA.module.css";\n`;
  const b = `import b from "./OrderB.module.css";\n`;
  const body = `import { cn } from "./cn";\nexport const x = <div className={cn(a.box, b.box)} />;\n`;
  const check = (newSource: string) => verify(context, { file: file("Order.tsx"), oldSource: `${a}${b}${body}`, newSource, moduleCss: [] });
  // Before, b's .box came last and the text was blue; with the imports swapped, a's does and it's red.
  const swapped = check(`${b}${a}${body}`);
  assert.deepEqual(swapped.structure, []);
  assert.ok(swapped.differences.some((row) => row.prop === "color" && row.before !== row.after), JSON.stringify(swapped));
  // Control: the same order on both sides.
  const same = check(`${a}${b}${body}`);
  assert.deepEqual([same.differences, same.unproved], [[], []]);
});
