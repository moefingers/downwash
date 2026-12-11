// The shipped CSS keeps the values of what it replaces: every scale that Tailwind's theme also names
// has the installed Tailwind's value, the levers at 1 give the same, the keyframes are Tailwind's,
// and the reset is Tailwind's Preflight rule for rule.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import postcss, { type AtRule, type Root } from "postcss";
import { comparable, mapVars } from "../src/css/values.ts";

const require = createRequire(import.meta.url);
const ours = (name: string) => postcss.parse(readFileSync(new URL(`../css/${name}.css`, import.meta.url), "utf8"));
const theirs = (name: string) => postcss.parse(readFileSync(require.resolve(`tailwindcss/${name}.css`), "utf8"));
const tidy = (value: string) => value.replace(/\s+/g, " ").replace(/'/g, '"').replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();

/** The custom properties a sheet declares on :root. */
function rootTokens(root: Root): Map<string, string> {
  const out = new Map<string, string>();
  root.walkDecls(/^--/, (decl) => {
    if (decl.parent?.type === "rule" && /^:root\b/.test((decl.parent as postcss.Rule).selector)) out.set(decl.prop, tidy(decl.value));
  });
  return out;
}

/** Tailwind's default theme, as the installed version declares it. */
function tailwindTheme(): Map<string, string> {
  const out = new Map<string, string>();
  theirs("theme").walkDecls(/^--/, (decl) => {
    out.set(decl.prop, tidy(decl.value));
  });
  return out;
}

function keyframes(root: Root): Map<string, string> {
  const out = new Map<string, string>();
  root.walkAtRules("keyframes", (rule: AtRule) => {
    out.set(rule.params, tidy(rule.nodes?.map(String).join(";") ?? ""));
  });
  return out;
}

test("each scale that Tailwind's theme also names has the installed Tailwind's value", () => {
  const theme = tailwindTheme();
  let shared = 0;
  for (const sheet of ["scales", "motion"]) {
    for (const [name, value] of rootTokens(ours(sheet))) {
      if (!theme.has(name)) continue;
      shared++;
      assert.equal(value, theme.get(name), `${sheet}.css ${name}`);
    }
  }
  assert.ok(shared > 40, `only ${shared} names shared`);
});

test("at levers of 1, each derived type size is Tailwind's, and so is its leading", () => {
  const theme = tailwindTheme();
  const tokens = new Map([...rootTokens(ours("scales")), ...rootTokens(ours("levers"))]);
  const resolve = (value: string): string => mapVars(value, (name, fallback) => tokens.get(name) ?? fallback ?? null);
  let sizes = 0;
  for (const [name, value] of tokens) {
    const size = /^--text-(\w+)$/.exec(name)?.[1];
    if (!size || !theme.has(name)) continue;
    sizes++;
    assert.equal(comparable(resolve(value)), comparable(theme.get(name)!), name);
    assert.equal(comparable(resolve(tokens.get(`--text-${size}-leading`) ?? "")), comparable(theme.get(`--text-${size}--line-height`)!), `${name} leading`);
  }
  assert.equal(sizes, 13);
});

test("the keyframes are Tailwind's own", () => {
  const theirsByName = keyframes(theirs("theme"));
  const mine = keyframes(ours("motion"));
  assert.deepEqual([...mine.keys()].sort(), ["bounce", "ping", "pulse", "spin"]);
  for (const [name, body] of mine) assert.equal(body, theirsByName.get(name), name);
});

/** Each rule's selector and declarations, Tailwind's theme function read as the var() it compiles to. */
function rules(root: Root): string[] {
  const out: string[] = [];
  root.walkRules((rule) => {
    const at = rule.parent?.type === "atrule" ? `@${(rule.parent as AtRule).name} ${tidy((rule.parent as AtRule).params)} ` : "";
    for (const decl of rule.nodes.filter((n): n is postcss.Declaration => n.type === "decl")) {
      out.push(`${at}${tidy(rule.selector)} { ${decl.prop}: ${tidy(decl.value.replace(/--theme\(/g, "var("))}${decl.important ? " !important" : ""} }`);
    }
  });
  return out;
}

test("the reset is Tailwind's Preflight, rule for rule, less the prefixes a build adds", () => {
  // A build adds what the targets need: Lightning CSS writes -webkit-text-decoration back.
  const preflight = rules(theirs("preflight")).filter((line) => !line.includes("-webkit-text-decoration:"));
  assert.deepEqual(rules(ours("reset")), preflight);
});

test("the reset's fallback faces are the scales' faces", () => {
  const scales = rootTokens(ours("scales"));
  const fallback = (property: string) => {
    let found = "";
    ours("reset").walkDecls("font-family", (decl) => {
      const match = new RegExp(`^var\\(\\s*${property}\\s*,([\\s\\S]*)\\)$`).exec(decl.value.trim());
      if (match) found = tidy(match[1]!);
    });
    return found;
  };
  assert.equal(fallback("--default-font-family"), scales.get("--font-sans"));
  assert.equal(fallback("--default-mono-font-family"), scales.get("--font-mono"));
});
