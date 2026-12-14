// Stylesheets as data: the custom properties a token sheet declares per theme, and a CSS Module's
// rules read against each class.

import { readFileSync, statSync, type Stats } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import postcss, { type AtRule, type ChildNode, type Root, type Rule } from "postcss";
import valueParser from "postcss-value-parser";
import { readSelector, writeSelector } from "./selector.ts";
import { closingBracket, closingParen, splitTopLevel } from "./values.ts";
import type { Decl, Entry } from "./cascade.ts";

/** An `@import` a reader didn't follow, and why: the sheet it's in, and the path as written. */
export interface UnreadImport {
  file: string;
  spec: string;
  reason: string;
}

/** What a reader didn't follow: what it couldn't (`unread`), and what the project said not to (`elsewhere`). */
export interface NotRead {
  /**
   * Imports that couldn't be read: one from the root that neither the project's root nor its public folder holds,
   * one that names a folder, one whose file can't be read or parsed, and, in a Module read with its path, any other
   * it can't follow.
   */
  unread?: UnreadImport[];
  /** Imports from the root the site serves from outside the project (servedElsewhere): not followed, by choice. */
  elsewhere?: UnreadImport[];
}

export interface TokenTables extends NotRead {
  names: Set<string>;
  light: Map<string, string>;
  dark: Map<string, string>;
}

export function emptyTables(): TokenTables {
  return { names: new Set(), light: new Map(), dark: new Map() };
}

/** Where a path from the root is looked for, past the project's root. */
export interface RootOptions {
  /**
   * The folder the site serves at its root, from the project's root: a path from the root (`/fonts.css`)
   * that the project's root doesn't hold is looked for here. `public` by default, where it exists.
   */
  publicFolder?: string;
  /**
   * Paths from the root that the site serves from outside the project, such as a sheet another server puts
   * there: `/fonts.css`, or `/vendor/` for every path under it. An `@import` of one isn't followed, by choice:
   * it's in `elsewhere`, never in `unread`, and blocks nothing.
   */
  servedElsewhere?: string[];
}

/** Whether a path is one from the root: `/x.css`, not a URL's `//host/x.css`. */
export function isRootPath(spec: string): boolean {
  return spec.startsWith("/") && !spec.startsWith("//");
}

/** Whether a path from the root is one the project says the site serves from outside it (servedElsewhere). */
export function servedElsewhere(spec: string, options: RootOptions): boolean {
  const path = posix.resolve("/", urlPath(spec));
  return (options.servedElsewhere ?? []).some((entry) => {
    const named = posix.resolve("/", urlPath(entry));
    if (!entry.endsWith("/")) return path === named;
    return named === "/" || path.startsWith(`${named}/`);
  });
}

/**
 * A URL's path as a path on disk, `/` between its parts: its query and fragment (`?v=2`, `#x`) dropped, its
 * escapes (`%20`) decoded, and `\` read as `/`, as a browser reads a URL's.
 */
function urlPath(spec: string): string {
  const path = spec.replace(/[?#][\s\S]*$/, "");
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A `%` that starts no escape stays as written.
  }
  return decoded.replaceAll("\\", "/");
}

/** What a path names on disk: a file, a folder, or nothing, a path through a file (`a.css/b.css`) included. */
export function kindOf(path: string): "file" | "folder" | undefined {
  let found: Stats | undefined;
  try {
    found = statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
  return found?.isFile() ? "file" : found?.isDirectory() ? "folder" : undefined;
}

/** Whether `path` is `folder` or lies inside it. */
function within(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== "..";
}

/**
 * The file a path from the root (`/x.css`) names, read as a URL's path (urlPath): under the project's root, else
 * under its public folder, and never outside the folder it's looked for in, however many `..` it holds. Where
 * neither holds it as a file, `missing` says where it was looked for, or that it names a folder.
 */
export function rootFile(spec: string, root: string, options: RootOptions = {}): { path: string } | { missing: string } {
  const tail = `.${posix.resolve("/", urlPath(spec))}`;
  const named = options.publicFolder ?? "public";
  const served = resolve(root, named);
  const folders = options.publicFolder !== undefined || kindOf(served) === "folder" ? [resolve(root), served] : [resolve(root)];
  let folder = false;
  for (const base of folders) {
    const path = resolve(base, tail);
    if (!within(base, path)) continue;
    const kind = kindOf(path);
    if (kind === "file") return { path };
    folder ||= kind === "folder";
  }
  if (folder) return { missing: `${spec} names a folder, not a file` };
  return {
    missing:
      folders.length > 1
        ? `no ${spec} under the project's root or its public folder (${named})`
        : `no ${spec} under the project's root, and it has no public folder: name one with publicFolder`,
  };
}

/**
 * The file a path in an `@import` names, read as a URL's path (urlPath): `./x.css` from the sheet it's in,
 * `/x.css` from the project's root or its public folder (rootFile). Undefined for a package's name, which
 * each reader resolves its own way; null where the path names no file, a URL's included (`//host/x.css`). A
 * path from the root that neither place holds, and a path that names a folder, go in `unread`; one the site
 * serves from outside the project (servedElsewhere) goes in `elsewhere`; nothing is read in their place.
 */
function importPath(spec: string, from: string, root: string, options: RootOptions, notRead: Required<NotRead>): string | null | undefined {
  if (spec.startsWith("//")) return null;
  if (isRootPath(spec)) {
    if (servedElsewhere(spec, options)) {
      notRead.elsewhere.push({ file: from, spec, reason: "the site serves it from outside the project (servedElsewhere)" });
      return null;
    }
    const found = rootFile(spec, root, options);
    if ("path" in found) return found.path;
    notRead.unread.push({ file: from, spec, reason: found.missing });
    return null;
  }
  if (spec.startsWith(".")) {
    const path = resolve(dirname(from), urlPath(spec));
    const kind = kindOf(path);
    if (kind === "folder") notRead.unread.push({ file: from, spec, reason: `${spec} names a folder, not a file` });
    return kind === "file" ? path : null;
  }
  return undefined;
}

/** Why a sheet an import names couldn't be read: a syntax error, with its line, or what reading it said. */
function unreadable(spec: string, error: unknown): string {
  if (error instanceof Error && error.name === "CssSyntaxError") {
    const { reason, line } = error as Error & { reason?: unknown; line?: unknown };
    if (typeof reason === "string") return `${spec} can't be read: ${reason}${typeof line === "number" ? ` at line ${line}` : ""}`;
  }
  return `${spec} can't be read: ${error instanceof Error ? error.message : String(error)}`;
}

/** What a reader didn't follow, on what it returns: each list only where it holds something. */
function withNotRead<T extends NotRead>(read: T, notRead: Required<NotRead>): T {
  const out = { ...read };
  if (notRead.unread.length > 0) out.unread = [...(read.unread ?? []), ...notRead.unread];
  if (notRead.elsewhere.length > 0) out.elsewhere = [...(read.elsewhere ?? []), ...notRead.elsewhere];
  return out;
}

/** A package's file, as Node resolves a bare import from the project's root. */
function resolvePackage(spec: string, root: string): string | null {
  try {
    return createRequire(join(root, "package.json")).resolve(spec);
  } catch {
    return null;
  }
}

/**
 * The custom properties declared across some sheets, following @import. `:root` and `html` count
 * for both themes, `.light` for the light one and `.dark` for the dark. Later sheets override. What
 * a sheet declares only under a condition, in a `@media` or `@supports` block or in a sheet imported
 * with one, isn't a token everywhere, and isn't read.
 */
export function readTokens(files: string[], root: string, tables: TokenTables = emptyTables(), options: RootOptions = {}): TokenTables {
  const seen = new Set<string>();
  const notRead: Required<NotRead> = { unread: [], elsewhere: [] };
  const readFile = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!file.endsWith(".css")) return;
    visit(postcss.parse(readFileSync(file, "utf8"), { from: file }).nodes, file);
  };
  const visit = (nodes: ChildNode[], file: string) => {
    for (const node of nodes) {
      if (node.type === "atrule") {
        const rule = node as AtRule;
        if (rule.name === "import") {
          const read = readImport(rule.params);
          // Imported under `supports()` or a media list, a sheet's tokens hold only where that does.
          if (!read?.spec || read.at.length > 0 || /^tailwindcss|^tw-animate-css/.test(read.spec)) continue;
          const local = importPath(read.spec, file, root, options, notRead);
          const path = local === undefined ? resolvePackage(read.spec, root) : local;
          if (!path) continue;
          try {
            readFile(path);
          } catch (error) {
            notRead.unread.push({ file, spec: read.spec, reason: unreadable(read.spec, error) });
          }
        } else if (rule.name === "layer" && rule.nodes) visit(rule.nodes, file);
        else if (rule.name === "property") tables.names.add(rule.params.trim());
      } else if (node.type === "rule") {
        const selectors = (node as Rule).selectors.map((s) => s.trim());
        const both = selectors.some((s) => s === ":root" || s === "html");
        const light = both || selectors.includes(".light");
        const dark = both || selectors.includes(".dark");
        const named = light || dark || selectors.includes("[data-scope]");
        if (!named) continue;
        for (const child of node.nodes) {
          if (child.type !== "decl" || !child.prop.startsWith("--")) continue;
          tables.names.add(child.prop);
          if (light) tables.light.set(child.prop, child.value);
          if (dark) tables.dark.set(child.prop, child.value);
        }
      }
    }
  };
  for (const file of files) readFile(resolve(root, file));
  return Object.assign(tables, withNotRead(tables, notRead));
}

/** A rule whose selector this reader can't pin to a single class, such as `.a .b`. */
export interface OtherRule {
  selector: string;
  at: string[];
  layer?: string;
  /** Every class the selector, or a rule nested in it, names outside `:global(…)`. */
  classes: string[];
  /**
   * The classes of the box it styles: its last compound's (`.b` in `.a > .b`). Every class, when rules
   * nest in it. One named only before that is an ancestor's or a sibling's, a condition on another box.
   */
  subjectClasses: string[];
  /**
   * An at-rule this reader doesn't read, as written (`@scope (.list)`, `@apply p-4`): what it gives the
   * classes it names, or the class it sits in, can't be compared. Each of them is a subject.
   */
  unread?: string;
}

/**
 * A rule whose selector names no class (`h1`, `[data-open]`, `*`, `article p`, `:where(h1)`): it styles whatever
 * element it matches, wherever that is.
 */
export interface ElementRule {
  /** The selector as written. */
  selector: string;
  /**
   * The selector as the proof matches it, where that's not as written: in a Module, each of its own classes marked as
   * that sheet's (moduleClass: `.lead` is `.lead\@m3`), as the bundler writes a name of its own for it, and in a sheet
   * the Module `@import`s marked so with a `~` after (`.lead\@m3~`: the Module's under one bundler's reading, that
   * sheet's own under another's); what's global (`:global(…)`, and after a bare `:global` up to a `:local`) as it reads
   * there, the `:global` and `:local` words themselves taken out.
   */
  matched?: string;
  at: string[];
  layer?: string;
  decls: Decl[];
  /** Its place among the sheet's rules, counted with its classes' entries. */
  order: number;
  /** An at-rule in it the reader doesn't read (`@apply` it can't expand, a preprocessor's): what it gives can't be compared. */
  unread?: string;
}

/**
 * A CSS Module's rules, per class: every rule whose selector starts at that one class. Where it's read with
 * its path, a sheet it imports is read in it; one it can't follow is in `unread`.
 */
export interface ModuleRules extends NotRead {
  byClass: Map<string, Entry[]>;
  /** Selectors this reader can't pin to a single class, such as `.a .b`. */
  other: string[];
  /** The same rules, with their conditions, their layer and the classes they name. */
  otherRules: OtherRule[];
  /** Every class name the file defines. */
  classes: Set<string>;
  /** What each class composes: a class here, or `from` another sheet. */
  composes: Map<string, { name: string; from?: string }[]>;
  /** Cascade layers in the order the sheet first names them, by statement or by block: `a`, then `a.b`. */
  layers: string[];
  /**
   * Every class any selector in the sheet names, nested, inside an at-rule or `:global(…)` too, in a `@scope` or a
   * `@custom-variant`, or as `[class~="…"]`, as written (escapes kept): what a new class's name must stay clear of,
   * and what makes a class the project's. readModule and readStylesheet fill it.
   */
  mentioned?: Set<string>;
  /** Each attribute the sheet's selectors select on (`data-open` in `[data-open]`), with those selectors. readModule and readStylesheet fill it. */
  attributes?: Map<string, string[]>;
  /** The rules whose selector names no class, in the sheet's order, a nested one as its own selector. readModule and readStylesheet fill it. */
  elementRules?: ElementRule[];
  /**
   * Where Tailwind writes its utilities in the sheet's order (`@tailwind utilities`, or an import of `tailwindcss` that
   * can't be read): a block of UTILITY_PLACES places, in Tailwind's own order.
   */
  utilitiesAt?: number;
  /**
   * Where the rules after Tailwind's reset start in the sheet's order: right after the file that holds it (the
   * package's stylesheet, which writes the reset in its base layer, or its preflight), at any depth it's imported, or
   * after an import of it that can't be read. Undefined where the sheet brings no reset.
   */
  afterReset?: number;
  /** Each `@plugin` and `@config` the sheet names, where: what they add to the base layer isn't read. readStylesheet fills it. */
  plugins?: { text: string; file: string; line: number }[];
}

/** The places Tailwind's utilities take in a sheet's order (ModuleRules.utilitiesAt). */
export const UTILITY_PLACES = 100_000;
/** An import that brings Tailwind's reset: the package, its stylesheet, or its preflight. */
const RESET_IMPORT = /^tailwindcss(?:\/(?:index|preflight)(?:\.css)?)?$/;
/**
 * A file of the tailwindcss package's own that holds its reset: its stylesheet (`index.css`, the reset written in it), or
 * its preflight; never a project's folder of that name.
 */
const RESET_FILE = /[\\/]node_modules[\\/]tailwindcss[\\/](?:index|preflight)\.css$/;

const SINGLE = /^\.(-?[_a-zA-Z][\w-]*)(.*)$/s;
const CLASS = /\.(-?(?:[_a-zA-Z]|\\.)(?:[\w-]|\\.)*)/g;
/** A quoted value, or an escaped character, which is a name's and no quote's (`.a\"b`). */
const QUOTED = /\\.|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g;
/** A quoted value, an attribute selector (its quoted values in it), or an escaped character, which is a name's (`.w-\[10px\]`). */
const VALUES = /\\.|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\[(?:\\.|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\]\\'"])*\]/g;
/** A `[class~="…"]` (`[*|class~=…]` and `[|class~=…]` too, as HTML's class attribute has no namespace), its word quoted or bare, escapes kept (`w-\[10px\]`). */
const CLASS_WORD = /\[\s*(?:\*?\|(?!=))?class\s*~=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^\s\]\\])+))\s*(?:[is]\s*)?\]/g;

/** What a pattern finds taken out of a text, an escaped character it finds kept. */
const outside = (text: string, pattern: RegExp) => text.replace(pattern, (match) => (match.startsWith("\\") ? match : ""));

/**
 * A selector with its quoted values and attribute selectors taken out, as what names a class reads it: an escaped
 * character is part of a name, kept, so `.w-\[10px\] .lead` keeps both classes.
 */
export function valuesOut(selector: string): string {
  return outside(selector, VALUES);
}

/** At-rules whose rules hold for the element whenever their condition does: read as that condition. */
const CONDITIONS = new Set(["media", "supports", "container", "starting-style"]);
/** At-rules that define something by name and style no element where they stand. */
const INERT = new Set([
  "charset",
  "counter-style",
  "font-face",
  "font-feature-values",
  "font-palette-values",
  "import",
  "keyframes",
  "namespace",
  "page",
  "position-try",
  "property",
  "view-transition",
]);

/** Tailwind's at-rules that style no element where they stand: they define, configure or load. */
const DIRECTIVES = new Set(["theme", "tailwind", "custom-variant", "utility", "source", "plugin", "config", "reference"]);

/** A number for each sheet, the same for one path at every read: what an anonymous layer's name is unique by. */
const sheetIds = new Map<string, number>();
let pathless = 0;
function sheetId(file: string | undefined): string {
  if (file === undefined) return `t${pathless++}`;
  let id = sheetIds.get(file);
  if (id === undefined) sheetIds.set(file, (id = sheetIds.size));
  return String(id);
}

/**
 * A Module's own class as an element rule's selector names it, marked as that sheet's (ElementRule.matched): what an
 * element reading that class from that sheet carries (verify reads it so), never one of the project's words.
 */
export function moduleClass(file: string | undefined, name: string): string {
  return `${name}@m${file === undefined ? "?" : sheetId(file)}`;
}

/** A selector of the Module at `file` as the proof matches it (markedLocal): its own classes marked as that sheet's (moduleClass), what's global read through. */
export function matchedIn(file: string | undefined, selector: string): string {
  return markedLocal(selector, file === undefined ? "?" : sheetId(file));
}

/**
 * On a class's entry in a Module, from a sheet the Module `@import`s: a bundler that inlines that sheet gives its rules
 * to the Module's class, one that scopes the sheet on its own gives the Module's class none of them.
 */
export const IMPORTED = Symbol("imported");

/** Whether a class's entry came from a sheet its Module `@import`s (IMPORTED); object spreads carry the mark. */
export function isImported(entry: Entry): boolean {
  return (entry as Entry & { [IMPORTED]?: true })[IMPORTED] === true;
}

/**
 * A Module's selector as the proof matches it (ElementRule.matched): each of its own classes marked `id` (moduleClass's
 * mark, `~` after it for a sheet the Module imports), what's global left as written, as withoutGlobals reads it
 * (`:global(…)`, and after a bare `:global` up to a `:local`), and the `:global` and `:local` words themselves taken
 * out; attribute values left alone.
 */
function markedLocal(selector: string, id: string, global = false): string {
  let out = "";
  let inGlobal = global;
  for (let i = 0; i < selector.length; ) {
    const rest = selector.slice(i);
    const wrapped = /^:(global|local)\(/i.exec(rest);
    if (wrapped) {
      const open = i + wrapped[0].length - 1;
      const close = closingParen(selector, open);
      const inner = selector.slice(open + 1, close < 0 ? selector.length : close);
      out += markedLocal(inner, id, wrapped[1]!.toLowerCase() === "global");
      i = close < 0 ? selector.length : close + 1;
      continue;
    }
    const bare = /^:(global|local)(?![\w(-])\s*/i.exec(rest);
    if (bare) {
      inGlobal = bare[1]!.toLowerCase() === "global";
      i += bare[0].length;
      continue;
    }
    // An escaped character is a name's (`#a\[1\]`), never the start of an attribute selector.
    if (rest.startsWith("\\")) {
      out += selector.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (rest.startsWith("[")) {
      const close = closingBracket(selector, i);
      const stop = close < 0 ? selector.length : close + 1;
      out += selector.slice(i, stop);
      i = stop;
      continue;
    }
    const name = inGlobal ? null : /^\.(-?(?:[_a-zA-Z]|\\.)(?:[\w-]|\\.)*)/.exec(rest);
    if (name) {
      out += `${name[0]}\\@m${id.replace("~", "\\~")}`;
      i += name[0].length;
      continue;
    }
    out += selector[i];
    i++;
  }
  return out;
}

/**
 * A selector with each alternative of an `:is()`, `:where()` or `:matches()` that names a class taken out, where one
 * that names none stays, and each `:not()` and `:has()` taken out whole: what it must match on an element that has none
 * of those classes. A class a rule rules out, or asks of another element, is one an element without it matches it with.
 */
function withoutClassAlternatives(selector: string, named: (text: string) => string[]): string {
  let out = "";
  for (let i = 0; i < selector.length; ) {
    const head = /^:(?:is|where|matches|not|has)\(/i.exec(selector.slice(i));
    if (!head) {
      out += selector[i];
      i++;
      continue;
    }
    const open = i + head[0].length - 1;
    const close = closingParen(selector, open);
    if (close < 0) return out + selector.slice(i);
    if (/^:(?:not|has)\(/i.test(head[0])) {
      i = close + 1;
      continue;
    }
    const kept = splitTopLevel(selector.slice(open + 1, close), ",")
      .map((alternative) => withoutClassAlternatives(alternative, named))
      .filter((alternative) => named(alternative).length === 0);
    out += kept.length > 0 ? `${head[0]}${kept.join(", ")})` : selector.slice(i, close + 1);
    i = close + 1;
  }
  return out;
}

/**
 * A selector with what it says is global taken out: `:global(…)`, parentheses nested in it included, and, after a
 * bare `:global`, the rest of the selector up to a `:local`.
 */
export function withoutGlobals(selector: string): string {
  let out = "";
  let global = false;
  for (let i = 0; i < selector.length; ) {
    if (selector.startsWith(":global(", i)) {
      const close = closingParen(selector, i + ":global".length);
      if (close < 0) return out;
      i = close + 1;
      continue;
    }
    if (/^:global(?![\w(-])/.test(selector.slice(i))) {
      global = true;
      i += ":global".length;
      continue;
    }
    if (/^:local(?![\w(-])/.test(selector.slice(i))) {
      global = false;
      i += ":local".length;
      continue;
    }
    if (!global) out += selector[i];
    i++;
  }
  return out;
}

/**
 * A global sheet's selector as it reads, every class in it global: `:global(…)` and `:local(…)` are what they
 * hold, parentheses nested in them included, and a bare `:global` or `:local` is no word of its own.
 */
export function globalsUnwrapped(selector: string): string {
  let out = "";
  for (let i = 0; i < selector.length; ) {
    if (selector.startsWith(":global(", i) || selector.startsWith(":local(", i)) {
      const open = selector.indexOf("(", i);
      const close = closingParen(selector, open);
      if (close < 0) return out + selector.slice(i);
      out += globalsUnwrapped(selector.slice(open + 1, close));
      i = close + 1;
      continue;
    }
    const bare = /^:(?:global|local)(?![\w(-])\s*/.exec(selector.slice(i));
    if (bare) {
      i += bare[0].length;
      continue;
    }
    out += selector[i];
    i++;
  }
  return out;
}

/** The classes a selector names outside `:global(…)`, leaving quoted values and attribute brackets aside. */
export function localClasses(selector: string): string[] {
  const bare = withoutGlobals(valuesOut(selector));
  return [...bare.matchAll(/\.(-?(?:[_a-zA-Z]|\\.)(?:[\w-]|\\.)*)/g)].map((match) => match[1]!);
}

/** Every class a Module's selectors name outside `:global(…)`, nested and in a `@scope` too: its own, local names. */
export function localMentions(text: string): Set<string> {
  const out = new Set<string>();
  const root = postcss.parse(text);
  root.walkRules((rule) => {
    for (const name of localClasses(rule.selector)) out.add(name);
  });
  root.walkAtRules("scope", (rule) => {
    for (const name of localClasses(rule.params)) out.add(name);
  });
  return out;
}

/** A selector's last compound: what follows its last combinator outside brackets, parentheses and quotes. */
function lastCompound(selector: string): string {
  return selector.slice(subjectStart(selector)).trim();
}

/** The functional pseudo-class a place in a selector sits inside, innermost (`not` in `p:not(&)`); undefined outside any. */
function enclosingFunction(selector: string, offset: number): string | undefined {
  const open: string[] = [];
  let quote = "";
  for (let i = 0; i < offset; i++) {
    const ch = selector[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "\\") i++;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") open.push(/:([\w-]+)$/.exec(selector.slice(0, i))?.[1]?.toLowerCase() ?? "");
    else if (ch === ")") open.pop();
  }
  return open.at(-1);
}

/** Where a selector's last compound, the element it styles, starts. */
function subjectStart(selector: string): number {
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "\\") i++;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (depth === 0 && /[\s>+~]/.test(ch)) start = i + 1;
  }
  return start;
}

/** Tailwind's own layers, in its order: what `@import "tailwindcss"` declares. */
const TAILWIND_LAYERS = ["theme", "base", "components", "utilities"];

const MEDIA_WORDS = new Set(["all", "print", "screen", "not", "only", "and", "or"]);

/** Whether text reads as a media query list: media types and keywords, commas, and conditions in parentheses. */
function isMediaList(text: string): boolean {
  let depth = 0;
  let bare = "";
  for (const ch of text) {
    if (ch === "(") {
      // `name(` is a function, which no media query holds.
      if (depth === 0 && /[\w-]$/.test(bare)) return false;
      depth++;
    } else if (ch === ")") {
      if (--depth < 0) return false;
      if (depth === 0) bare += " ";
    } else if (depth === 0) bare += ch;
  }
  return depth === 0 && bare.split(/[\s,]+/).every((word) => !word || MEDIA_WORDS.has(word.toLowerCase()));
}

/**
 * What follows an `@import`'s URL: `layer` or `layer(name)` (null for an anonymous layer), then the
 * conditions its rules apply under, as at-rules: `supports(…)` and a media query list. What's left that
 * doesn't read as a media query list (an option the build reads itself) is no condition. Undefined where
 * `supports(` doesn't close, which makes the whole import invalid.
 */
function importTail(tail: string): { layer: string | null | undefined; at: string[] } | undefined {
  let rest = tail.trim();
  let layer: string | null | undefined;
  const named = /^layer\(\s*([\w.-]+)\s*\)/.exec(rest);
  if (named) {
    layer = named[1]!;
    rest = rest.slice(named[0].length).trim();
  } else if (/^layer(?![\w(-])/.test(rest)) {
    layer = null;
    rest = rest.slice("layer".length).trim();
  }
  const at: string[] = [];
  if (/^supports\(/.test(rest)) {
    let depth = 0;
    let end = -1;
    for (let i = "supports".length; i < rest.length && end < 0; i++) {
      if (rest[i] === "(") depth++;
      else if (rest[i] === ")" && --depth === 0) end = i;
    }
    if (end < 0) return undefined;
    // `supports(display: grid)` is `@supports (display: grid)`: its own parentheses are the condition's.
    at.push(`@supports ${rest.slice("supports".length, end + 1)}`);
    rest = rest.slice(end + 1).trim();
  }
  if (rest && rest.toLowerCase() !== "all" && isMediaList(rest)) at.push(`@media ${rest}`);
  return { layer, at };
}

/**
 * An `@import`'s path as written, and the length of the text that writes it: a string, or a `url()` holding one,
 * quoted or not, with any space inside its parentheses. Undefined where it starts with neither.
 */
function importHead(params: string): { spec: string; length: number } | undefined {
  const head = /^\s*(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s"'()]+))\s*\)|"([^"]+)"|'([^']+)')/i.exec(params);
  const spec = head?.slice(1).find((part) => part !== undefined);
  return head && spec !== undefined ? { spec, length: head[0].length } : undefined;
}

/** An `@import`'s path (importHead), and what follows it (importTail); undefined where the import is invalid. */
function readImport(params: string): { spec: string | undefined; layer: string | null | undefined; at: string[] } | undefined {
  const head = importHead(params);
  const tail = importTail(head ? params.slice(head.length) : "");
  return tail && { spec: head?.spec, ...tail };
}

/**
 * A sheet's text for Tailwind's own loader, which resolves each `@import` and `@reference` it loads as a path on disk
 * from the folder of the sheet it's in: each one from the root (`/x.css`) points at the file rootFile finds for it, and
 * one the site serves from elsewhere (servedElsewhere), or that no file holds, is taken out, as the readers here leave
 * it unread. The loader resolves an imported sheet's own imports itself, so a local sheet that holds one from the root,
 * itself or in a sheet it imports, is written in place of its import as the loader would write it (tailwindImport,
 * underImport), with its own paths pointed from the stylesheet's folder (rebase). An import the loader leaves alone
 * or refuses, and every other import, is left as written, so the loader does with it what it would.
 */
export function withRootImports(text: string, file: string, root: string, options: RootOptions = {}): string {
  const sheet = postcss.parse(text, { from: file });
  pointImports(sheet, file, dirname(file), root, options, new Set([resolve(file)]));
  return sheet.toString();
}

/** An import as Tailwind's loader reads it (tailwindImport). */
interface TailwindImport {
  uri: string;
  layer: string | null;
  media: string | null;
  supports: string | null;
}

/** The nodes between an import's parts: what Tailwind's loader passes over. */
const BETWEEN = new Set(["space", "div", "comment"]);

/**
 * An `@import`'s or `@reference`'s parts as Tailwind 4's loader reads them: a quoted path first, then `layer` or
 * `layer(x)`, then `supports(x)`, and the rest, whatever it is, as media text, which also carries Tailwind's own
 * options (`theme(…)`, `prefix(…)`, `important`, `source(…)`); a `@reference`'s media is `reference`. An empty
 * `layer` or `supports()` counts as none where the loader checks for a second one, as the loader's own checks do.
 * Undefined where the loader leaves the import alone (no quoted path first, or an empty one, a `url()` after it, a
 * second `layer` or `supports()`) or refuses it (a `layer` after `supports()`).
 */
function tailwindImport(rule: AtRule): TailwindImport | undefined {
  const nodes = valueParser(rule.params).nodes;
  let uri: string | undefined;
  let layer: string | null = null;
  let supports: string | null = null;
  let media: string | null = null;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (BETWEEN.has(node.type)) continue;
    if (uri === undefined) {
      if (node.type !== "string") return undefined;
      uri = node.value;
      continue;
    }
    const name = node.value.toLowerCase();
    if (node.type === "function" && name === "url") return undefined;
    if ((node.type === "word" || node.type === "function") && name === "layer") {
      if (layer || supports) return undefined;
      layer = node.type === "function" ? valueParser.stringify(node.nodes) : "";
      continue;
    }
    if (node.type === "function" && name === "supports") {
      if (supports) return undefined;
      supports = valueParser.stringify(node.nodes);
      continue;
    }
    media = valueParser.stringify(nodes.slice(i));
    break;
  }
  if (!uri) return undefined;
  return { uri, layer, media: rule.name === "reference" ? "reference" : media, supports };
}

/** An import's text with its quoted path written as `uri`, the rest as it was. */
function withUri(rule: AtRule, uri: string): string {
  const parsed = valueParser(rule.params);
  const path = parsed.nodes.find((node) => !BETWEEN.has(node.type));
  if (path?.type === "string") path.value = uri;
  return valueParser.stringify(parsed.nodes);
}

/** Whether an at-rule is one Tailwind's loader loads a sheet by: `@import` or `@reference`, named exactly so. */
const loads = (rule: AtRule) => rule.name === "import" || rule.name === "reference";

/** A sheet on disk, parsed; undefined where it can't be read or parsed, for the reader to say so itself. */
function parsedSheet(path: string): Root | undefined {
  try {
    return postcss.parse(readFileSync(path, "utf8"), { from: path });
  } catch {
    return undefined;
  }
}

/** A path from `folder`, as an `@import` writes it: `./x.css`, or `../x.css`. */
function fromFolder(folder: string, path: string): string {
  const local = relative(folder, path).split(/[\\/]/).join("/");
  return local.startsWith("../") ? local : `./${local}`;
}

/** Whether a sheet on disk holds an import from the root that Tailwind's loader loads, itself or in a local sheet it imports. */
function holdsRootImport(path: string, seen: Set<string>): boolean {
  const sheet = parsedSheet(path);
  if (sheet === undefined) return false;
  let holds = false;
  sheet.walkAtRules((rule) => {
    const uri = loads(rule) ? tailwindImport(rule)?.uri : undefined;
    if (holds || uri === undefined) return;
    if (isRootPath(uri)) holds = true;
    else if (uri.startsWith(".")) {
      const next = resolve(dirname(path), urlPath(uri));
      if (!seen.has(next) && kindOf(next) === "file") holds = holdsRootImport(next, new Set([...seen, next]));
    }
  });
  return holds;
}

/**
 * What an imported sheet holds, wrapped as Tailwind's loader wraps it: in its import's layer, then in `@media` with the
 * rest of the import's text, Tailwind's own options included, then in `@supports`.
 */
function underImport(nodes: ChildNode[], parts: TailwindImport): ChildNode[] {
  let out = nodes;
  if (parts.layer !== null) out = [postcss.atRule({ name: "layer", params: parts.layer, nodes: out })];
  if (parts.media !== null) out = [postcss.atRule({ name: "media", params: parts.media, nodes: out })];
  if (parts.supports !== null) out = [postcss.atRule({ name: "supports", params: parts.supports.startsWith("(") ? parts.supports : `(${parts.supports})`, nodes: out })];
  return out;
}

/**
 * Points the paths a sheet inlined from `file` gives its `@plugin`, `@config` and `@source`, which Tailwind reads from
 * that sheet's folder, from `folder` instead, where the sheet now stands. A package's name stays as written.
 */
function rebase(sheet: Root, file: string, folder: string): void {
  const from = dirname(file);
  if (from === folder) return;
  const step = relative(folder, from).split(/[\\/]/).join("/");
  sheet.walkAtRules((rule) => {
    const name = rule.name;
    if (name !== "plugin" && name !== "config" && name !== "source") return;
    const parsed = valueParser(rule.params);
    for (const node of parsed.nodes) {
      if (node.type !== "string" || isAbsolute(node.value) || node.value.startsWith("/")) continue;
      // `@plugin` and `@config` take a path where it starts with `.`, else a package's name; `@source` always a path.
      if (name !== "source" && !node.value.startsWith(".")) continue;
      node.value = name === "source" ? posix.normalize(posix.join(step, node.value)) : fromFolder(folder, resolve(from, node.value));
      if (name !== "source") break;
    }
    rule.params = valueParser.stringify(parsed.nodes);
  });
}

/**
 * Points each import of a sheet read from `file` for Tailwind's loader reading from `folder` (withRootImports). The
 * stylesheet's own local imports stand as written; an inlined sheet's, which the loader would read from its own
 * folder, are pointed from `folder`, as are its `@plugin`, `@config` and `@source` paths (rebase).
 */
function pointImports(sheet: Root, file: string, folder: string, root: string, options: RootOptions, seen: Set<string>): void {
  const imports: AtRule[] = [];
  sheet.walkAtRules((rule) => {
    if (loads(rule)) imports.push(rule);
  });
  const inlined = dirname(file) !== folder;
  for (const rule of imports) {
    const parts = tailwindImport(rule);
    if (parts === undefined) continue;
    let path: string;
    if (isRootPath(parts.uri)) {
      const found = servedElsewhere(parts.uri, options) ? undefined : rootFile(parts.uri, root, options);
      if (found === undefined || !("path" in found)) {
        rule.remove();
        continue;
      }
      path = found.path;
    } else if (parts.uri.startsWith(".")) {
      path = resolve(dirname(file), urlPath(parts.uri));
    } else continue;
    const inner = !seen.has(path) && kindOf(path) === "file" && holdsRootImport(path, new Set([...seen, path])) ? parsedSheet(path) : undefined;
    if (inner !== undefined) {
      // Its own paths first, before the sheets it inlines in turn bring theirs, already pointed.
      rebase(inner, path, folder);
      pointImports(inner, path, folder, root, options, new Set([...seen, path]));
      rule.replaceWith(...underImport(inner.nodes, parts));
      continue;
    }
    if (isRootPath(parts.uri) || inlined) rule.params = withUri(rule, fromFolder(folder, path));
  }
}

interface SheetOptions {
  /** Follow `@import`: the file an import names, from the file it's in. */
  importFrom?: (spec: string, from: string) => string | null;
  /** Told of a file an import names that can't be read or parsed: nothing is read in its place. */
  unread?: (row: UnreadImport) => void;
  /** A global sheet: no class is renamed, so `:global(.x)` is just `.x`. */
  global?: boolean;
  /**
   * What `@apply` writes in a class's rule: the rules of the classes it names, in `&` form, in the order
   * Tailwind writes them; undefined where it can't say, and the `@apply` is then reported as unread.
   */
  apply?: Apply;
}

/** What an `@apply` of these classes writes in a class's rule (SheetOptions.apply). */
export type Apply = (classes: string) => Omit<Entry, "order" | "layer">[] | undefined;

function readSheet(text: string, file: string | undefined, options: SheetOptions): ModuleRules {
  const byClass = new Map<string, Entry[]>();
  const other: string[] = [];
  const otherRules: OtherRule[] = [];
  const classes = new Set<string>();
  const composes = new Map<string, { name: string; from?: string }[]>();
  const layers: string[] = [];
  const mentioned = new Set<string>();
  const attributes = new Map<string, string[]>();
  const elementRules: ElementRule[] = [];
  const read = new Set<string>(file ? [file] : []);
  let order = 0;
  /** Where Tailwind writes its utilities, and where the rules after the reset start (ModuleRules). */
  const places: Pick<ModuleRules, "utilitiesAt" | "afterReset"> = {};
  /** Each `@plugin` and `@config` the sheet names (ModuleRules.plugins). */
  const plugins: NonNullable<ModuleRules["plugins"]> = [];
  /** Tailwind's utilities take their places here, once. */
  const placeUtilities = () => {
    if (places.utilitiesAt !== undefined) return;
    places.utilitiesAt = order;
    order += UTILITY_PLACES;
  };
  let anonymous = 0;
  /** An anonymous layer's name: its sheet's, and its place there, so no two sheets' meet. */
  const anonymousLayer = (from: string | undefined) => `<anonymous ${sheetId(from)}-${anonymous++}>`;

  /** What a selector names: its classes, wherever they sit, a word `[class~="…"]` selects, and the attributes it selects on. */
  const mention = (text: string) => {
    for (const match of text.matchAll(CLASS_WORD)) mentioned.add((match[1] ?? match[2] ?? match[3])!);
    const bare = outside(text, QUOTED);
    for (const match of valuesOut(text).matchAll(CLASS)) mentioned.add(match[1]!);
    for (const match of bare.matchAll(/\[\s*(?:[\w-]*\|)?(-?[_a-zA-Z][\w-]*)/g)) {
      const list = attributes.get(match[1]!) ?? [];
      if (!list.includes(text)) list.push(text);
      attributes.set(match[1]!, list);
    }
  };
  /** A sheet's nodes, every selector in it noted first, however deep. */
  const parse = (css: string, from: string | undefined): ChildNode[] => {
    const root = postcss.parse(css, from ? { from } : {});
    root.walkRules((rule) => mention(rule.selector));
    // A variant's selector names its classes as a rule's does: `dark` in `@custom-variant dark (&:where(.dark, .dark *))`.
    root.walkAtRules((rule) => {
      if (rule.name === "scope" || rule.name === "custom-variant") mention(rule.params);
    });
    return root.nodes;
  };

  const noteLayer = (full: string) => {
    const parts = full.split(".");
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join(".");
      if (!layers.includes(name)) layers.push(name);
    }
  };
  const within = (layer: string | undefined, name: string) => (layer ? `${layer}.${name}` : name);
  const named = (selector: string) => localClasses(options.global ? globalsUnwrapped(selector) : selector);
  /** Whether a selector can match an element that has no class it names: it names none outside a `:is()` alternative. */
  const namesNone = (selector: string) => named(withoutClassAlternatives(selector, named)).length === 0;
  /**
   * A rule that names no class, with its selector as the proof matches it where that's not as written
   * (ElementRule.matched): in a Module, each of its own classes marked as the sheet's (moduleClass), and in a sheet it
   * `@import`s, marked as either reading (`~`).
   */
  const moduleId = file === undefined ? "?" : sheetId(file);
  const element = (rule: ElementRule, from: string | undefined) => {
    const matched = options.global ? rule.selector : markedLocal(rule.selector, from === file ? moduleId : `${moduleId}~`);
    elementRules.push(matched === rule.selector ? rule : { ...rule, matched });
  };

  /** A class's rule, from the sheet `from`: in a Module, one from a sheet it `@import`s is marked IMPORTED. */
  const add = (name: string, at: string[], layer: string | undefined, selector: string, decls: Decl[], from: string | undefined) => {
    if (decls.length === 0) return;
    const { states, subject } = readSelector(selector);
    const list = byClass.get(name) ?? [];
    const entry: Entry & { [IMPORTED]?: true } = { at, states, subject, decls, order: order++, ...(layer ? { layer } : {}) };
    if (!options.global && from !== file) entry[IMPORTED] = true;
    list.push(entry);
    byClass.set(name, list);
  };

  /**
   * Whether a selector in `&` form styles a box other than the element and names it by a class: `& .b`,
   * `& > :is(.b)`. That box can't be pinned to the class the rule is read under. One whose last compound is
   * the element (`.a &`, `.a + &:hover`) styles the element itself, under an ancestor or after a sibling: it
   * stays the class's own, and the proof reads what comes before as a state of the element.
   */
  const namesAnother = (selector: string): boolean => {
    if (lastCompound(selector).startsWith("&")) return false;
    if (/[\s>+~]\./.test(selector)) return true;
    const { subject } = readSelector(selector);
    return subject !== "" && !subject.startsWith("::") && named(subject).length > 0;
  };

  /** A rule that can't be pinned to one class: `owners` are the classes it nests in. */
  const addOther = (rule: Rule, text: string, at: string[], layer: string | undefined, owners: string[]) => {
    other.push(text);
    const names = new Set([...owners, ...named(text)]);
    let nests = false;
    rule.walkRules((inner) => {
      nests = true;
      for (const each of named(inner.selector)) names.add(each);
    });
    const subjectClasses = nests ? [...names] : named(lastCompound(text));
    otherRules.push({ selector: text, at, ...(layer ? { layer } : {}), classes: [...names], subjectClasses });
  };

  /**
   * A rule whose selector names no class: its declarations, under its layer and conditions, as an element rule; a
   * nested rule that names none too, as its own selector. One nested in it that names a class is read with the
   * classes (addOther took its names).
   */
  const visitElement = (nodes: ChildNode[], at: string[], layer: string | undefined, selector: string, from: string | undefined) => {
    const decls: Decl[] = [];
    const flush = () => {
      if (decls.length > 0) element({ selector, at, ...(layer ? { layer } : {}), decls: decls.splice(0), order: order++ }, from);
    };
    for (const node of nodes) {
      if (node.type === "decl") {
        if (node.prop !== "composes") decls.push(node.important ? { prop: node.prop, value: node.value, important: true } : { prop: node.prop, value: node.value });
      } else if (node.type === "rule") {
        flush();
        for (const raw of (node as Rule).selectors) {
          const part = raw.trim();
          const full = (part.includes("&") ? part : `& ${part}`).replaceAll("&", selector);
          if (namesNone(full)) visitElement(node.nodes, at, layer, full, from);
        }
      } else if (node.type === "atrule") {
        const rule = node as AtRule;
        if (rule.name === "layer") {
          flush();
          if (!rule.nodes) {
            for (const listed of rule.params.split(",").map((entry) => entry.trim()).filter(Boolean)) noteLayer(within(layer, listed));
          } else {
            const full = within(layer, rule.params.trim() || anonymousLayer(from));
            noteLayer(full);
            visitElement(rule.nodes, at, full, selector, from);
          }
        } else if (CONDITIONS.has(rule.name)) {
          flush();
          visitElement(rule.nodes ?? [], [...at, `@${rule.name} ${rule.params}`], layer, selector, from);
        } else if (rule.name === "apply" && options.apply?.(rule.params)) {
          // Tailwind writes the classes' rules in place, under this rule's selector, in its layer.
          flush();
          for (const entry of options.apply(rule.params)!) {
            const written = writeSelector(entry.states, entry.subject).replaceAll("&", selector);
            element({ selector: written, at: [...at, ...entry.at], ...(layer ? { layer } : {}), decls: entry.decls, order: order++ }, from);
          }
        } else if (!INERT.has(rule.name)) {
          flush();
          element({ selector, at, ...(layer ? { layer } : {}), decls: [], order: order++, unread: `@${rule.name}${rule.params ? ` ${rule.params}` : ""}` }, from);
        }
      }
    }
    flush();
  };

  const visit = (nodes: ChildNode[], at: string[], layer: string | undefined, name: string | null, selector: string, from: string | undefined) => {
    const decls: Decl[] = [];
    const flush = () => {
      if (name) add(name, at, layer, selector, decls.splice(0), from);
    };
    for (const node of nodes) {
      if (node.type === "decl") {
        if (node.prop === "composes" && name) {
          const match = /^(.+?)(?:\s+from\s+["']([^"']+)["'])?$/.exec(node.value.trim());
          const list = composes.get(name) ?? [];
          for (const composed of (match?.[1] ?? "").split(/\s+/)) {
            list.push(match?.[2] ? { name: composed, from: match[2] } : { name: composed });
          }
          composes.set(name, list);
        } else decls.push(node.important ? { prop: node.prop, value: node.value, important: true } : { prop: node.prop, value: node.value });
      } else if (node.type === "rule") {
        flush();
        for (const raw of (node as Rule).selectors) {
          const part = raw.trim();
          if (name) {
            const nested = part.includes("&") ? part : `& ${part}`;
            const full = selector === "&" ? nested : nested.replaceAll("&", selector);
            // Nested, it can name another box as a top-level selector can: then it's read the same way.
            if (namesAnother(full)) addOther(node as Rule, full.replaceAll("&", `.${name}`), at, layer, [name]);
            else visit(node.nodes, at, layer, name, full, from);
          } else {
            for (const match of part.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) classes.add(match[1]!);
            const single = SINGLE.exec(part);
            if (single && !namesAnother(`&${single[2]}`)) visit(node.nodes, at, layer, single[1]!, `&${single[2]}`, from);
            else {
              addOther(node as Rule, part, at, layer, []);
              if (namesNone(part)) visitElement(node.nodes, at, layer, part, from);
            }
          }
        }
      } else if (node.type === "atrule") {
        const rule = node as AtRule;
        if (rule.name === "layer") {
          flush();
          if (!rule.nodes) {
            for (const listed of rule.params.split(",").map((entry) => entry.trim()).filter(Boolean)) noteLayer(within(layer, listed));
          } else {
            const full = within(layer, rule.params.trim() || anonymousLayer(from));
            noteLayer(full);
            visit(rule.nodes, at, full, name, selector, from);
          }
        } else if (CONDITIONS.has(rule.name)) {
          flush();
          visit(rule.nodes ?? [], [...at, `@${rule.name} ${rule.params}`], layer, name, selector, from);
        } else if (rule.name === "import" && !name && from && options.importFrom) {
          const tail = readImport(rule.params);
          if (!tail) continue;
          const spec = tail.spec;
          const into = tail.layer === undefined ? layer : within(layer, tail.layer ?? anonymousLayer(from));
          if (into) noteLayer(into);
          const path = spec ? options.importFrom(spec, from) : null;
          if (path && !read.has(path)) {
            read.add(path);
            let nodes: ChildNode[] | undefined;
            try {
              nodes = parse(readFileSync(path, "utf8"), path);
            } catch (error) {
              options.unread?.({ file: from, spec: spec!, reason: unreadable(spec!, error) });
            }
            // Its rules hold only where its media and supports conditions do.
            if (nodes) visit(nodes, [...at, ...tail.at], into, null, "&", path);
            // Whatever comes after the reset's own rules follows them on the page, at any depth it's imported.
            if (RESET_FILE.test(path) && places.afterReset === undefined) places.afterReset = order;
          } else if (!path && spec && RESET_IMPORT.test(spec)) {
            // Unread, Tailwind still writes its reset here, and with the package its utilities.
            if (spec === "tailwindcss") {
              for (const listed of TAILWIND_LAYERS) noteLayer(within(into, listed));
              placeUtilities();
            }
            if (places.afterReset === undefined) places.afterReset = order;
          }
        } else if ((rule.name === "plugin" || rule.name === "config") && !name) {
          // What a plugin, or a JS config's plugins, add to the base layer isn't in any sheet read here.
          plugins.push({ text: `@${rule.name} ${rule.params}`, file: from ?? file ?? "", line: rule.source?.start?.line ?? 0 });
        } else if (rule.name === "tailwind" && /^utilities\b/.test(rule.params.trim())) {
          // Where Tailwind writes its utilities, in its own order.
          placeUtilities();
        } else if (rule.name === "apply" && name && options.apply?.(rule.params)) {
          // Tailwind writes the classes' rules in place, under this rule's selector, in its layer.
          flush();
          for (const entry of options.apply(rule.params)!) {
            add(name, [...at, ...entry.at], layer, writeSelector(entry.states, entry.subject).replaceAll("&", selector), entry.decls, from);
          }
        } else if (!INERT.has(rule.name) && (name || !DIRECTIVES.has(rule.name))) {
          // One this reader doesn't read (`@scope`, an `@apply` it can't expand, a preprocessor's): never
          // dropped. Inside a class's rule it can give that class anything; outside, whatever class it names,
          // and, through each rule in it that names none, whatever element that rule's selector matches.
          flush();
          const head = `@${rule.name}${rule.params ? ` ${rule.params}` : ""}`;
          const names = new Set(name ? [name] : []);
          if (rule.name === "scope") for (const each of named(rule.params)) names.add(each);
          rule.walkRules((inner) => {
            for (const each of named(inner.selector)) names.add(each);
          });
          if (names.size > 0) {
            const text = name ? `${selector.replaceAll("&", `.${name}`)} { ${head} }` : head;
            other.push(text);
            otherRules.push({ selector: text, at, ...(layer ? { layer } : {}), classes: [...names], subjectClasses: [...names], unread: head });
          }
          if (!name) {
            // Every rule in it, however deep, nested in another or in an at-rule, as its own selector. `:scope`, and
            // `&` outside a rule, is the scope's root: what `@scope` names first (any element where it names none),
            // else the page's root. What stands outside any rule styles the scope's root in `@scope`, and in an
            // at-rule this reader can't read, any element.
            const scope = rule.name === "scope";
            const root = scope ? /^\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/.exec(rule.params)?.[1]?.trim() || "*" : ":root";
            const loose = scope ? root : "*";
            // A selector put where `&` or `:scope` stands: one compound that starts one stands for itself; anything
            // else inside `:is()`, as `&` stands for it. Around or beside the element, one that names a class stands
            // for any element: the rule lands on elements without that class. Only as the element itself, in the
            // selector's last compound and outside any parentheses, does it name the class, and then the rule is that
            // class's. Inside `:not()` it's what the rule rules out; inside another function (`:is(:scope > p)`,
            // `:has(…)`) an element around or beside the one that function matches.
            const put = (text: string, token: RegExp, selector: string) => {
              const subject = subjectStart(text);
              const around = namesNone(selector) ? selector : "*";
              return text.replace(token, (_match, offset: number) => {
                const inside = enclosingFunction(text, offset);
                const stands = inside === undefined ? (offset >= subject ? selector : around) : inside === "not" ? selector : around;
                return (offset === 0 || /[\s>+~(,]/.test(text[offset - 1]!)) && /^[^\s>+~,]+$/.test(stands) ? stands : `:is(${stands})`;
              });
            };
            const selectors = new Set<string>();
            const collect = (nodes: ChildNode[], parent: string | undefined) => {
              for (const child of nodes) {
                if (child.type === "rule") {
                  for (const raw of child.selectors) {
                    const part = put(raw.trim(), /:scope\b/g, root);
                    const full = parent === undefined ? put(part, /&/g, root) : put(part.includes("&") ? part : `& ${part}`, /&/g, parent);
                    if (namesNone(full)) selectors.add(full);
                    collect(child.nodes, full);
                  }
                } else if (child.type === "atrule" && INERT.has(child.name)) continue;
                else if (child.type === "atrule" && child.nodes) collect(child.nodes, parent);
                else if ((child.type === "decl" || child.type === "atrule") && parent === undefined && namesNone(loose)) selectors.add(loose);
              }
            };
            collect(rule.nodes ?? [], undefined);
            for (const each of selectors) element({ selector: each, at, ...(layer ? { layer } : {}), decls: [], order: order++, unread: head }, from);
          }
        }
      }
    }
    flush();
  };
  visit(parse(text, file), [], undefined, null, "&", file);
  return { byClass, other, otherRules, classes, composes, layers, mentioned, attributes, elementRules, ...places, ...(plugins.length > 0 ? { plugins } : {}) };
}

/** Where a Module's file is, so the sheets it imports are read with it: its path, the project's root, and RootOptions. */
export interface ModuleAt {
  file: string;
  root: string;
  options?: RootOptions;
}

/**
 * A CSS Module's rules. Given where it is (`at`), each sheet it imports is read in it, with that import's
 * layer and conditions, as the bundler inlines it: `./x.css`, `/x.css` (rootFile), or a package's `style`
 * entry. One it can't follow, a URL's, one that names no file, or one that can't be read or parsed, is in `unread`,
 * never skipped in silence, and never stops the read.
 */
export function readModule(text: string, at?: ModuleAt): ModuleRules {
  if (at === undefined) return readSheet(text, undefined, {});
  const notRead: Required<NotRead> = { unread: [], elsewhere: [] };
  const importFrom = importer(at.root, at.options ?? {}, notRead, true);
  return withNotRead(readSheet(text, at.file, { importFrom, unread: (row) => notRead.unread.push(row) }), notRead);
}

/**
 * How a reader follows `@import`: the file a path names (importPath), else a package's stylesheet. Where `tell`, one it
 * can't follow that importPath didn't already say (a URL, a path that names no file, a package with no stylesheet)
 * goes in `unread` too.
 */
function importer(root: string, options: RootOptions, notRead: Required<NotRead>, tell: boolean): (spec: string, from: string) => string | null {
  return (spec, from) => {
    const said = notRead.unread.length + notRead.elsewhere.length;
    const local = importPath(spec, from, root, options, notRead);
    const path = local === undefined ? resolveStyle(spec, root) : local;
    if (tell && path === null && notRead.unread.length + notRead.elsewhere.length === said) {
      const url = /^(?:\/\/|[a-z][a-z\d+.-]*:)/i.test(spec);
      const reason = url ? `${spec} is a URL, not a file in the project` : local === undefined ? `no package's stylesheet is ${spec}` : `no ${spec} beside it`;
      notRead.unread.push({ file: from, spec, reason });
    }
    return path;
  };
}

/**
 * A package's stylesheet a script imports (`import "@example/carousel/css"`, `import "@example/kit/theme.css"`), as its
 * import resolves from the project's root: the file, where it's a CSS file; null where it's no CSS file, or no such
 * package is installed (the build can't load it); undefined where the package is there but this can't resolve the
 * path, so can't tell.
 */
export function packageSheet(spec: string, root: string): string | null | undefined {
  const require = createRequire(join(root, "package.json"));
  try {
    const path = require.resolve(spec);
    return path.endsWith(".css") ? path : null;
  } catch {
    const name = /^(?:@[^/]+\/[^/]+|[^/]+)/.exec(spec)?.[0];
    const installed = name !== undefined && (require.resolve.paths(name) ?? []).some((folder) => kindOf(join(folder, name)) === "folder");
    return installed ? undefined : null;
  }
}

/** A package's stylesheet, as a CSS bundler resolves a bare import: the package's `style` entry. */
function resolveStyle(spec: string, root: string): string | null {
  const require = createRequire(join(root, "package.json"));
  const name = /^(?:@[^/]+\/[^/]+|[^/]+)/.exec(spec)?.[0];
  try {
    if (name === spec) {
      const manifest = require.resolve(`${name}/package.json`);
      const read = JSON.parse(readFileSync(manifest, "utf8")) as { style?: string; exports?: Record<string, unknown> };
      const main = read.exports?.["."];
      const style = (main && typeof main === "object" ? (main as { style?: unknown }).style : undefined) ?? read.style;
      return typeof style === "string" ? resolve(dirname(manifest), style) : null;
    }
    const path = require.resolve(spec);
    return path.endsWith(".css") ? path : null;
  } catch {
    return null;
  }
}

/**
 * A project's global stylesheet, read as a Module is but with every class global, following `@import`
 * (a package's by its `style` entry, a path from the root as rootFile finds it), so the layer order its
 * statements give is read with the rest. Given `apply`, an `@apply` in a class's rule is written out as
 * Tailwind writes it; without, or where it can't say, the `@apply` is an unread rule (OtherRule.unread). With `tell`,
 * as for a plain sheet a file imports, an `@import` it can't follow is in `unread` as readModule says it.
 */
export function readStylesheet(file: string, root: string, options: RootOptions = {}, apply?: Apply, tell = false): ModuleRules {
  const notRead: Required<NotRead> = { unread: [], elsewhere: [] };
  const importFrom = importer(root, options, notRead, tell);
  return withNotRead(
    readSheet(readFileSync(file, "utf8"), file, { importFrom, global: true, unread: (row) => notRead.unread.push(row), ...(apply ? { apply } : {}) }),
    notRead,
  );
}
