// How the oracle reads a class's CSS: a nested rule's selector joined with the one it nests in, as CSS nesting does, and
// a `--tw-*` name told from a custom property the elements inside inherit. Beside it, what reads those rules: how one is
// followed to the element it styles, and how rules past the element are written in an order that keeps who wins.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { entrySpecificity, type Entry } from "../src/css/cascade.ts";
import { writeSelector } from "../src/css/selector.ts";
import { emptyTables, readTokens } from "../src/css/sheet.ts";
import { resolveCompositions, writeRules, type Compositions } from "../src/migrate/compose.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";
import { loadOracle, readClassCss } from "../src/migrate/oracle.ts";
import { readReach } from "../src/migrate/reach.ts";
import { sameOrder, translate } from "../src/migrate/translate.ts";
import { verify } from "../src/migrate/verify.ts";

const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "downwash-oracle-"));
// Its own name: the other test files run at the same time and write theirs.
const themeFile = join(root, "test", ".oracle.tmp.css");

const THEME = `
@layer theme, base, components, utilities;
@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
@utility note {
  --tw-note-link: #123456;
  --tw-note-dark-link: #fedcba;
  color: #234567;
  :where(a):not(:where([class~="bare"] *)) { color: var(--tw-note-link); }
  > :first-child { margin-top: 0; }
}
@utility note-dark {
  --tw-note-link: var(--tw-note-dark-link);
}
@utility note-named {
  color: #345678;
  :where(.note-named > :first-child) { margin-top: 0; }
}
`;

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  writeFileSync(themeFile, THEME);
  const config: MigrateConfig = { root, stylesheet: "test/.oracle.tmp.css", tokens: ["css/tokens.css"], scales: false, iconModules: [], ledger: [] };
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

/** Each rule's selector as the oracle writes it, in `&` form. */
const selectors = (css: string, token = "x") => readClassCss(css, token).entries.map((entry) => writeSelector(entry.states, entry.subject));

// The join.

test("a nested selector with no `&` is a descendant's; a combinator it starts with is kept", () => {
  assert.deepEqual(selectors(`.x { color: red; :where(p) { margin: 0; } }`), ["&", "& :where(p)"]);
  assert.deepEqual(selectors(`.x { color: red; + p { margin: 0; } }`), ["&", "& + p"]);
  assert.deepEqual(selectors(`.x { color: red; > li, a { margin: 0; } }`), ["&", "& > li", "& a"]);
});

test("one that names the class inside `:where()` writes no `&`: a descendant's too, of the class's weight", () => {
  const { entries, refused } = readClassCss(`.x { color: red; :where(.x > :first-child) { margin-top: 0; } }`, "x");
  assert.equal(refused, undefined);
  assert.equal(writeSelector(entries[1]!.states, entries[1]!.subject), "& :where(& > :first-child)");
  assert.equal(entrySpecificity(entries[1]!), 1000);
  // The same selector outside any rule stands as written, with no weight and no second ancestor.
  const flat = readClassCss(`.x > :first-child { margin-top: 0; } :where(.x > :last-child) { margin-top: 0; }`, "x").entries;
  assert.deepEqual(flat.map((entry) => writeSelector(entry.states, entry.subject)), ["& > :first-child", ":where(& > :last-child)"]);
  assert.equal(entrySpecificity(flat[1]!), 0);
});

test("the state a rule nests in is kept, with a `&` and without", () => {
  const dark = ":where(.dark, .dark *)";
  assert.deepEqual(selectors(`.dark\\:x { &${dark} { color: red; :where(p) { margin: 0; } &:hover { color: blue; } } }`, "dark:x"), [`&${dark}`, `&${dark} :where(p)`, `&${dark}:hover`]);
  assert.deepEqual(selectors(`.x { @media (width >= 48rem) { &:hover { color: red; p { margin: 0; } } } }`), ["&:hover", "&:hover p"]);
});

test("`&` written twice stands for the parent each time; one of several compounds stands in `:is()`", () => {
  assert.deepEqual(selectors(`.x { &:hover { color: red; & + & { margin: 0; } } }`), ["&:hover", "&:hover + &:hover"]);
  assert.deepEqual(selectors(`.x { & > li { color: red; .on & { margin: 0; } &:hover { margin: 1px; } } }`), ["& > li", ".on :is(& > li)", "& > li:hover"]);
});

test("a parent that lists several selectors gives each its own; ones that don't weigh the same are refused", () => {
  assert.deepEqual(selectors(`.x { &:hover, &:focus { color: red; p { margin: 0; } } }`), ["&:hover", "&:focus", "&:hover p", "&:focus p"]);
  assert.match(readClassCss(`.x { &, &:hover { color: red; p { margin: 0; } } }`, "x").refused!, /don't weigh the same/);
});

test("a rule nested in a pseudo-element's is refused", () => {
  assert.match(readClassCss(`.x { &::before { content: ""; &:hover { color: red; } } }`, "x").refused!, /in a pseudo-element's rule/);
  assert.equal(readClassCss(`.x { &:hover { &::before { content: ""; } } }`, "x").refused, undefined);
});

test("a top-level rule that never names the class is refused, a longer name's and one in quotes too", () => {
  for (const css of [`p { margin: 0; }`, `.x-lg { margin: 0; }`, `[title=".x"] { margin: 0; }`, `.y { color: red; p { margin: 0; } }`]) {
    assert.match(readClassCss(css, "x").refused ?? "", /selector doesn't name the class/, css);
  }
});

test("a marker class on another element is refused, nested or not", () => {
  assert.match(readClassCss(`.x { &:is(:where(.group):hover *) { color: red; } }`, "x").refused!, /marker class \(group\)/);
  assert.match(readClassCss(`.x { &:is(:where(.peer):hover ~ *) { color: red; p { margin: 0; } } }`, "x").refused!, /marker class \(peer\)/);
});

// Following a rule to the element it styles.

test("a nested rule that names its class again is followed from the one element; a state goes along only where it passes down", () => {
  const read = (states: string[], subject: string) => {
    const reach = readReach({ states, subject });
    assert.ok(reach && reach !== "own", subject);
    return [reach.above, reach.states, reach.hops.map((hop) => `${hop.combinator}${hop.compound}`)];
  };
  const dark = ":where(.dark, .dark *)";
  assert.deepEqual(read([], " :where(& > :first-child)"), ["", [], [">:first-child"]]);
  assert.deepEqual(read([], " :where(& > ul > li)"), ["", [], [">ul", ">li"]]);
  assert.deepEqual(read([dark], " :where(& > :first-child)"), ["", [dark], [">:first-child"]]);
  // A hovered element further out isn't the one the first child is in, and with two steps in, the dark one may be between.
  assert.equal(read([":hover"], " :where(& > p)")[0], "&:hover");
  assert.equal(read([dark], " :where(& > ul > li)")[0], `&${dark}`);
});

// `--tw-*` names.

test("a composition is worked out; a `--tw-*` name the elements inside inherit is kept, and read as written", () => {
  const { oracle } = context;
  for (const name of ["--tw-ring-color", "--tw-leading", "--tw-gradient-position", "--tw-shadow"]) assert.ok(oracle.composed(name), name);
  assert.ok(!oracle.composed("--tw-note-link"));
  const values = new Map([
    ["--tw-leading", "1"],
    ["line-height", "var(--tw-leading, 2)"],
    ["--tw-note-link", "red"],
    ["color", "var(--tw-note-link, blue)"],
  ]);
  assert.deepEqual([...resolveCompositions(values, oracle)], [["line-height", "1"], ["--tw-note-link", "red"], ["color", "var(--tw-note-link, blue)"]]);
});

test("a utility's inherited `--tw-*` colours are written to the Module, and one left out is caught", () => {
  const file = join(scratch, "Note.tsx");
  const source = `export const a = <div className="note"><a href="/x">x</a></div>;\n`;
  const draft = translate(context, file, source);
  assert.deepEqual(draft.refused, []);
  assert.match(draft.moduleCss, /--tw-note-link: #123456/);
  assert.match(draft.moduleCss, /:where\(a\)[^{]*\{\s*color: var\(--tw-note-link\)/);
  const check = (moduleCss: string) => verify(context, { file, oldSource: source, newSource: draft.output, moduleCss: [moduleCss], oldModuleCss: "" });
  const whole = check(draft.moduleCss);
  assert.deepEqual(whole.differences, [], JSON.stringify(whole.differences));
  for (const gone of [/[ \t]*--tw-note-link: [^;]*;\r?\n/, /[ \t]*color: var\(--tw-note-link\);\r?\n/]) {
    const without = draft.moduleCss.replace(gone, "");
    assert.notEqual(without, draft.moduleCss);
    assert.ok(check(without).differences.length > 0, without);
  }
});

test("a class that sets only inherited `--tw-*` names converts to them", () => {
  const draft = translate(context, join(scratch, "Dark.tsx"), `export const a = <div className="note-dark" />;\n`);
  assert.deepEqual(draft.refused, []);
  assert.match(draft.moduleCss, /--tw-note-link: var\(--tw-note-dark-link\)/);
});

test("a utility whose body names its class in the project's stylesheet is the project's own: kept as written, nothing dropped", () => {
  const draft = translate(context, join(scratch, "Named.tsx"), `export const a = <div className="note-named"><p>x</p></div>;\n`);
  assert.match(draft.output, /className="note-named"/);
  assert.doesNotMatch(draft.moduleCss, /#345678/);
});

// The order rules past the element are written in.

const compositions: Compositions = { initial: () => undefined, composed: () => false };
const rule = (subject: string, value: string, order: number, at: string[] = []): Entry => ({ at, states: [], subject, decls: [{ prop: "margin-top", value }], order });
const written = (entries: Entry[]) => writeRules(entries, compositions, (_prop, value) => value).map((entry) => [entry.at.join(" "), entry.subject, entry.decls.map((decl) => decl.value).join(" ")]);
const WIDE = "@media (width >= 48rem)";

test("rules of two subjects that may name one element keep the order they came in", () => {
  const p = " :where(p)";
  const next = " :where(h2 + *)";
  // A p after an h2: 0 at first, 2em once wide.
  assert.deepEqual(written([rule(p, "1em", 0), rule(next, "0", 1), rule(p, "2em", 2, [WIDE])]), [["", p, "1em"], ["", next, "0"], [WIDE, p, "2em"]]);
  // The wide rule says again what its own subject has: without it, the 0 between would win.
  assert.deepEqual(written([rule(p, "1em", 0), rule(next, "0", 1), rule(p, "1em", 2, [WIDE])]), [["", p, "1em"], ["", next, "0"], [WIDE, p, "1em"]]);
  // Control: with nothing between, it isn't needed.
  assert.deepEqual(written([rule(p, "1em", 0), rule(p, "1em", 1, [WIDE]), rule(next, "0", 2)]), [["", p, "1em"], ["", next, "0"]]);
});

test("a printing that swaps two subjects' rules isn't the same order", () => {
  const p = rule(" :where(p)", "1em", 0);
  const next = rule(" :where(h2 + *)", "0", 1);
  assert.ok(sameOrder([p, next], [p, next]));
  assert.ok(!sameOrder([p, next], [next, p]));
  // One value, or two weights: the order decides nothing.
  assert.ok(sameOrder([p, rule(" :where(li)", "1em", 1)], [rule(" :where(li)", "1em", 1), p]));
  assert.ok(sameOrder([p, rule(" li", "0", 1)], [rule(" li", "0", 1), p]));
});
