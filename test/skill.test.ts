// skills/downwash/SKILL.md names the package's public names: its stylesheets, custom properties, levers, CLI commands,
// options and checks, config keys and data attributes. A name the guide gives that the package lacks fails, and so does a
// stylesheet, lever, command, option or check the guide leaves out. Its CSS examples, and the README's, pass the package's
// own checks. Each failure names the file to change.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import postcss from "postcss";
import { readSheet as scopeFindings } from "../src/check/scopes.ts";
import { readSheet as tokenFindings } from "../src/check/tokens.ts";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const GUIDE = read("../skills/downwash/SKILL.md");
const PACKAGE = JSON.parse(read("../package.json")) as { exports: Record<string, string> };
const CLI = read("../src/cli.ts");
const CSS_FILES = readdirSync(new URL("../css/", import.meta.url)).filter((file) => file.endsWith(".css")).sort();
const CSS = CSS_FILES.map((file) => read(`../css/${file}`)).join("\n");
const CHECK_SOURCES = [
  CLI,
  ...readdirSync(new URL("../src/check/", import.meta.url))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => read(`../src/check/${file}`)),
];
const FAMILIES = ["brand", "success", "warning", "danger", "info"];
/** The config keys the guide names under ## Checks; each is declared in src/cli.ts or src/check/. */
const CONFIG_KEYS = ["checks", "root", "directories", "globalClasses", "widths", "entry", "pairs", "built", "floor", "exemptions", "key", "reason"];
/** The example's own attribute: a site sets it, the package doesn't read it. */
const EXAMPLE_ATTRIBUTES = ["data-tenant"];

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether `text` names `name` whole: not as the start of a longer name. */
const mentions = (text: string, name: string): boolean => new RegExp(`${escape(name)}(?![\\w-])`).test(text);

/** Every custom property the stylesheets declare: a declaration, or a registered @property. */
function declaredProperties(): Set<string> {
  const out = new Set<string>();
  for (const file of CSS_FILES) {
    const root = postcss.parse(read(`../css/${file}`));
    root.walkDecls((decl) => {
      if (decl.prop.startsWith("--")) out.add(decl.prop);
    });
    root.walkAtRules("property", (rule) => {
      out.add(rule.params.trim());
    });
  }
  return out;
}

/** The option names in the options object src/cli.ts passes to parseArgs. */
function cliOptions(): string[] {
  const call = CLI.indexOf("parseArgs({");
  const open = CLI.indexOf("options: {", call);
  assert.ok(call >= 0 && open >= 0, "src/cli.ts passes an options object to parseArgs");
  let depth = 0;
  let close = open + "options: ".length;
  for (; close < CLI.length; close++) {
    if (CLI[close] === "{") depth++;
    if (CLI[close] === "}" && --depth === 0) break;
  }
  const body = CLI.slice(open + "options: {".length, close);
  return [...body.matchAll(/^ {6}(?:"([\w-]+)"|(\w+)): \{/gm)].map((m) => m[1] ?? m[2] ?? "");
}

/** The `--name` tokens the guide names, placeholders included, with any trailing dash dropped. */
function namedTokens(): string[] {
  return [...GUIDE.matchAll(/--[A-Za-z0-9_<>*][A-Za-z0-9_<>*-]*/g)].map((m) => (m[0] ?? "").replace(/-+$/, ""));
}

function segmentPattern(segment: string): string {
  if (segment === "*") return "[a-z0-9_-]+";
  if (segment === "N") return "[0-9_]+";
  if (segment.startsWith("<")) return "[a-z0-9]+";
  return escape(segment);
}

/**
 * The names a guide token stands for that the package lacks: none when the token is a CLI option, or a declared name, or a
 * placeholder that a declared name matches. An X stands for each family, so each family's name must be declared.
 */
function missingFor(token: string, declared: ReadonlySet<string>, options: readonly string[]): string[] {
  const segments = token.slice(2).split("-");
  if (options.includes(token.slice(2))) return [];
  if (segments.includes("X")) {
    return FAMILIES.flatMap((family) =>
      missingFor(`--${segments.map((segment) => (segment === "X" ? family : segment)).join("-")}`, declared, options),
    );
  }
  if (!segments.some((segment) => segment === "*" || segment === "N" || segment.startsWith("<"))) {
    return declared.has(token) ? [] : [token];
  }
  const pattern = new RegExp(`^--${segments.map(segmentPattern).join("-")}$`);
  return [...declared].some((name) => pattern.test(name)) ? [] : [token];
}

test("SKILL.md's frontmatter holds exactly name and description: name is the folder's, and the description is 1 to 1024 characters", () => {
  assert.ok(GUIDE.startsWith("---\n"), "skills/downwash/SKILL.md opens with a --- line: start its frontmatter there");
  const end = GUIDE.indexOf("\n---\n", 4);
  assert.ok(end > 0, "skills/downwash/SKILL.md closes its frontmatter with a --- line");
  const frontmatter = GUIDE.slice(4, end);
  assert.deepEqual(
    [...frontmatter.matchAll(/^([\w-]+):/gm)].map((m) => m[1] ?? ""),
    ["name", "description"],
    "the frontmatter of skills/downwash/SKILL.md holds exactly name and description: remove any other key from it",
  );
  assert.equal(
    frontmatter.match(/^name: (.+)$/m)?.[1]?.trim(),
    "downwash",
    "the name in skills/downwash/SKILL.md's frontmatter is the folder's name, downwash",
  );
  const description = frontmatter.match(/^description: (.+)$/m)?.[1]?.trim() ?? "";
  assert.ok(
    description.length > 0 && description.length <= 1024,
    `the description in skills/downwash/SKILL.md's frontmatter is 1 to 1024 characters, not ${description.length}: shorten it there`,
  );
});

test("every stylesheet the guide names is a ./<file>.css export of package.json, and every exported stylesheet is named in the guide", () => {
  const exported = Object.keys(PACKAGE.exports)
    .filter((key) => key.endsWith(".css"))
    .map((key) => key.slice(2));
  const named = [...new Set([...GUIDE.matchAll(/downwash\/([\w.-]+\.css)/g)].map((m) => m[1] ?? ""))];
  const notExported = named.filter((file) => !exported.includes(file));
  const notNamed = exported.filter((file) => !named.includes(file));
  assert.deepEqual(
    notExported,
    [],
    notExported.map((file) => `downwash/${file} is named in SKILL.md but package.json exports no ./${file}: add it to exports in package.json, or fix the name in skills/downwash/SKILL.md`).join("\n"),
  );
  assert.deepEqual(
    notNamed,
    [],
    notNamed.map((file) => `./${file} is exported by package.json but SKILL.md never names downwash/${file}: add it to the import table in skills/downwash/SKILL.md`).join("\n"),
  );
});

test("every custom property and CLI option the guide names is declared in css/ or is a placeholder that a declared name matches", () => {
  const declared = declaredProperties();
  const options = cliOptions();
  const missing = [...new Set(namedTokens().flatMap((token) => missingFor(token, declared, options)))];
  assert.deepEqual(
    missing,
    [],
    missing.map((name) => `${name} is named in SKILL.md but no css/*.css declares it: declare it in css/, or fix the name in skills/downwash/SKILL.md`).join("\n"),
  );
});

test("every lever the stylesheets declare, --app-*, --scope-*, --reader-contrast and --neutral-tint, is named literally in the guide", () => {
  const levers = [...declaredProperties()].filter(
    (name) => /^--(app|scope)-/.test(name) || name === "--reader-contrast" || name === "--neutral-tint",
  );
  assert.ok(levers.length > 0, "css/ declares levers");
  const unnamed = levers.filter((name) => !mentions(GUIDE, name));
  assert.deepEqual(
    unnamed,
    [],
    unnamed.map((name) => `${name} is declared in css/ but SKILL.md never names it: add it to skills/downwash/SKILL.md`).join("\n"),
  );
});

test("every CLI option src/cli.ts parses is named in the guide as --<name>", () => {
  const unnamed = cliOptions().filter((name) => !mentions(GUIDE, `--${name}`));
  assert.deepEqual(
    unnamed,
    [],
    unnamed.map((name) => `--${name} is parsed by src/cli.ts but SKILL.md never names it: add it to skills/downwash/SKILL.md`).join("\n"),
  );
});

test("the commands src/cli.ts dispatches are the commands the guide names, and migrate runs tailwind in both", () => {
  const dispatched = [...CLI.matchAll(/command === "(\w+)"/g)].map((m) => m[1] ?? "");
  const named = [...GUIDE.matchAll(/`downwash (\w+)/g)].map((m) => m[1] ?? "");
  assert.deepEqual(
    [...new Set(named)].sort(),
    [...new Set(dispatched)].sort(),
    "the commands src/cli.ts dispatches and those skills/downwash/SKILL.md names as `downwash <command>` differ: add the missing one to whichever file lacks it",
  );
  assert.ok(CLI.includes('rest[0] !== "tailwind"'), 'src/cli.ts checks that migrate is followed by "tailwind"');
  assert.ok(GUIDE.includes("`downwash migrate tailwind"), "skills/downwash/SKILL.md names `downwash migrate tailwind`");
});

test("the default checks, the guide's check line and its ## Checks bullets agree in order, and each check has a case in src/cli.ts", () => {
  const defaults = CLI.match(/names\.length > 0 \? names : \[([^\]]*)\]/)?.[1];
  assert.ok(defaults !== undefined, "src/cli.ts runs a default list of checks when none is named");
  const order = [...defaults.matchAll(/"([\w-]+)"/g)].map((m) => m[1] ?? "");
  const line = GUIDE.split("\n").find((text) => text.startsWith("`downwash check <names...>`"));
  assert.ok(line !== undefined, "skills/downwash/SKILL.md has a line starting `downwash check <names...>`");
  const onLine = [...line.slice(line.indexOf(":") + 1).matchAll(/`([\w-]+)`/g)].map((m) => m[1] ?? "");
  const section = GUIDE.split("\n## Checks\n")[1]?.split("\n## ")[0];
  assert.ok(section !== undefined, "skills/downwash/SKILL.md has a ## Checks section");
  const bullets = [...section.matchAll(/^- `([\w-]+)`:/gm)].map((m) => m[1] ?? "");
  assert.deepEqual(onLine, order, "the names on the `downwash check <names...>` line in skills/downwash/SKILL.md differ from the default list in src/cli.ts: make them match, in order");
  assert.deepEqual(bullets, order, "the - `<name>`: bullets under ## Checks in skills/downwash/SKILL.md differ from the default list in src/cli.ts: make them match, in order");
  for (const name of order) {
    assert.ok(CLI.includes(`case "${name}":`), `src/cli.ts has no case "${name}" for the check ${name}: add one to the switch in src/cli.ts`);
  }
});

test("the config file is downwash.config.mjs, and each config key the guide names is declared in src/cli.ts or src/check/", () => {
  assert.equal(
    CLI.match(/config: \{ type: "string", default: "([^"]+)" \}/)?.[1],
    "downwash.config.mjs",
    "the default of the config option in src/cli.ts is downwash.config.mjs, as the guide names it",
  );
  assert.ok(GUIDE.includes("downwash.config.mjs"), "skills/downwash/SKILL.md names the config file downwash.config.mjs");
  const section = GUIDE.split("\n## Checks\n")[1]?.split("\n## ")[0];
  assert.ok(section !== undefined, "skills/downwash/SKILL.md has a ## Checks section");
  for (const key of CONFIG_KEYS) {
    assert.ok(mentions(section, key), `${key} is a config key the guide's ## Checks section should name: name it there, or drop it from CONFIG_KEYS in test/skill.test.ts`);
    const declared = CHECK_SOURCES.some((source) => new RegExp(`\\b${key}\\??:`).test(source));
    assert.ok(declared, `the config key ${key} is named in SKILL.md but no property ${key} is declared in src/cli.ts or src/check/: declare it there, or fix the name in skills/downwash/SKILL.md`);
  }
});

test("every data attribute the guide names is read as [data-...] by a stylesheet in css/, bar the example's own", () => {
  const attributes = [...new Set([...GUIDE.matchAll(/data-[a-z-]+/g)].map((m) => m[0]))].filter(
    (attribute) => !EXAMPLE_ATTRIBUTES.includes(attribute),
  );
  const unread = attributes.filter((attribute) => !CSS.includes(`[${attribute}`));
  assert.deepEqual(
    unread,
    [],
    unread.map((attribute) => `${attribute} is named in SKILL.md but no css/*.css reads [${attribute}: add its selector to css/, or fix the name in skills/downwash/SKILL.md`).join("\n"),
  );
});

test("every CSS example in the guide and the README passes downwash's own scopes and tokens checks", () => {
  for (const [file, text] of [
    ["skills/downwash/SKILL.md", GUIDE],
    ["README.md", read("../README.md")],
  ] as const) {
    const examples = [...text.matchAll(/^```css\n([\s\S]*?)^```$/gm)].map((m) => m[1] ?? "");
    const tokens = examples.map((css) => tokenFindings(css, file));
    assert.ok(examples.some((css) => css.includes("--scope-")), `${file} holds a CSS example that sets a --scope-* lever`);
    assert.ok(tokens.some((result) => result.read > 0), `${file} holds a CSS example that sets padding, margin, gap or font-size`);
    const findings = [...examples.flatMap((css) => scopeFindings(css, file)), ...tokens.flatMap((result) => result.findings)].map((finding) => finding.message);
    assert.deepEqual(findings, [], `an example in ${file} fails \`downwash check\`: write it as the check wants it`);
  }
});
