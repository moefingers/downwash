// Tailwind's own design system, asked what each class compiles to. Nothing here guesses at what a
// class means: the project's own Tailwind and theme say.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import postcss, { type AtRule, type ChildNode, type Rule } from "postcss";
import { escapeClass, readSelector, specificity } from "../css/selector.ts";
import { withRootImports, type RootOptions } from "../css/sheet.ts";
import type { Decl, Entry } from "../css/cascade.ts";

export interface ClassCss {
  entries: Omit<Entry, "order">[];
  /** A reason this class can't be written as a rule on its own element. */
  refused?: string;
}

export interface Oracle {
  /** What a class compiles to, or null if Tailwind doesn't know it. */
  classCss(token: string): ClassCss | null;
  /** Classes in the order Tailwind's stylesheet would hold them. Unknown classes are left out. */
  sorted(tokens: string[]): string[];
  /** A registered property's initial value; undefined for one with none. */
  initial(name: string): string | undefined;
  /**
   * Whether a `--tw-*` name is one a value is composed from on the element that sets it, so that nothing inside inherits
   * it: Tailwind's own (`--tw-ring-shadow`), and one a class registers with `inherits: false`. Any other is a custom
   * property the elements inside read (a typography plugin's `--tw-prose-links`).
   */
  composed(name: string): boolean;
  /** A theme variable's value, as the theme declares it. */
  theme(name: string): string | undefined;
  /**
   * The merge a merging function runs: the config's `merge` where it gives one (the project's own, such as
   * one built with `extendTailwindMerge`), else plain `twMerge` from the project's tailwind-merge. Plain
   * `twMerge` is the project's `cn` only when that `cn` doesn't extend or configure it.
   */
  merge(classes: string): string;
}

interface DesignSystem {
  candidatesToCss(candidates: string[]): (string | null)[];
  getClassOrder(classes: string[]): [string, bigint | null][];
  theme: { get(names: string[]): string | null };
}

/** The custom properties the classes read so far register. */
interface Names {
  /** Each registered property's initial value; undefined for one with none. */
  initials: Map<string, string | undefined>;
  /** Those registered with `inherits: false`. */
  composed: Set<string>;
}

const newNames = (): Names => ({ initials: new Map(), composed: new Set() });

/** The names Tailwind composes with: a class that only sets or reads one (`ring-red-500`, `text-sm`) doesn't register it. */
const COMPOSED = new RegExp(
  `^--tw-(?:${[
    "(?:translate|scale|rotate|skew|pan|contain|numeric|gradient|mask|backdrop|drop-shadow|text-shadow|inset-shadow|inset-ring|ring|shadow)-[\\w-]+",
    "(?:border-spacing-[xy]|(?:space|divide)-[xy]-reverse|scrollbar-(?:thumb|track)|scroll-snap-strictness|pinch-zoom)",
    "(?:border-style|outline-style|font-weight|leading|tracking|duration|ease|content|ordinal|slashed-zero|sort)",
    "(?:blur|brightness|contrast|grayscale|hue-rotate|invert|opacity|saturate|sepia|drop-shadow|inset-shadow|shadow)",
  ].join("|")})$`,
);

/** A rule's selector with the class written `&`, and whether it, or a rule it nests in, names the class. */
interface Joined {
  text: string;
  named: boolean;
}

/** A selector's text outside parentheses, brackets, quotes and escapes. */
function outside(selector: string): string {
  let out = "";
  let depth = 0;
  let quote = "";
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (ch === "\\") i++;
    else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (depth === 0) out += ch;
  }
  return out;
}

const isComplex = (selector: string) => /[\s>+~]/.test(outside(selector).trim());
const endsInPseudoElement = (selector: string) => /::|:(?:before|after|first-line|first-letter)\b/.test(outside(selector));

/** A selector cut at each place it writes the class, and each `&` it writes itself; one in quotes or escaped is text. */
function cut(selector: string, className: string): (string | { is: "class" | "parent" })[] {
  const out: (string | { is: "class" | "parent" })[] = [];
  let text = "";
  let quote = "";
  const mark = (is: "class" | "parent") => {
    if (text) out.push(text);
    text = "";
    out.push({ is });
  };
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (ch === "\\") {
      text += ch + (selector[++i] ?? "");
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "&") {
      mark("parent");
      continue;
    } else if (selector.startsWith(className, i) && !/^(?:[\w\\-]|[^\x00-\x7f])/.test(selector.slice(i + className.length))) {
      // The whole name: `.prose` isn't in `.prose-lg`.
      mark("class");
      i += className.length - 1;
      continue;
    }
    text += ch;
  }
  if (text) out.push(text);
  return out;
}

/**
 * A rule's selector as CSS nesting reads it under the rules it nests in, the class written `&`; one for each of their
 * selectors where they list several, and for each pair where it writes `&` twice (`& + &`). Whether it writes `&` is
 * read on the text Tailwind gives, where the class is still its name: `:where(.prose > p)` writes none, so it's a
 * descendant, `& :where(& > p)`. Its own `&` stands for the whole selector it nests in, state included.
 */
function joinSelector(raw: string, className: string, parents: Joined[] | null): Joined[] {
  const own = cut(raw.trim(), className);
  const says = own.some((piece) => typeof piece !== "string" && piece.is === "class");
  if (!parents) {
    // Outside any rule, `&` is the page's root.
    return [{ text: own.map((piece) => (typeof piece === "string" ? piece : piece.is === "class" ? "&" : ":scope")).join(""), named: says }];
  }
  const nests = own.some((piece) => typeof piece !== "string" && piece.is === "parent");
  const pieces = nests ? own : [{ is: "parent" as const }, " ", ...own];
  let out: Joined[] = [{ text: "", named: says }];
  for (const piece of pieces) {
    if (typeof piece === "string" || piece.is === "class") {
      out = out.map((row) => ({ ...row, text: row.text + (typeof piece === "string" ? piece : "&") }));
    } else {
      // Anywhere but at the start, a selector of several compounds stands in `:is()`, as `&` does.
      out = out.flatMap((row) =>
        parents.map((parent) => ({
          text: row.text + (row.text === "" || (parent.text.startsWith("&") && !isComplex(parent.text)) ? parent.text : `:is(${parent.text})`),
          named: row.named || parent.named,
        })),
      );
    }
  }
  return out;
}

/** What a class's CSS, as Tailwind compiles it, says: its rules read against the class, or why it can't be one's own. */
export function readClassCss(css: string, token: string, names: Names = newNames()): ClassCss {
  const entries: Omit<Entry, "order">[] = [];
  let refused: string | undefined;
  const className = `.${escapeClass(token)}`;

  const visit = (nodes: ChildNode[], at: string[], selectors: Joined[] | null, blocked?: string) => {
    const decls: Decl[] = [];
    const flush = () => {
      if (decls.length === 0 || selectors === null) return;
      const said = decls.splice(0);
      if (blocked) refused = blocked;
      for (const { text, named } of selectors) {
        const inMarker = /:where\(\.(group|peer)\b/.exec(text);
        if (inMarker) refused = `reads a marker class (${inMarker[1]}) on another element`;
        if (!named) refused = `selector doesn't name the class: ${text}`;
        entries.push({ at, ...readSelector(text), decls: [...said] });
      }
    };
    for (const child of nodes) {
      if (child.type === "decl") {
        // Kept as written: an important declaration outranks every normal one, whatever its layer.
        if (child.important) refused = "uses !important";
        decls.push(child.important ? { prop: child.prop, value: child.value, important: true } : { prop: child.prop, value: child.value });
      } else if (child.type === "rule") {
        flush();
        const raw = (child as Rule).selectors;
        // `&` can't stand for a pseudo-element, so a rule nested in one's has no selector to write; and it weighs what the heaviest
        // selector of a list does, which one read apart doesn't say.
        const why =
          blocked ??
          (selectors?.some((parent) => endsInPseudoElement(parent.text))
            ? `nests ${raw.join(", ")} in a pseudo-element's rule, which & can't stand for`
            : new Set(selectors?.map((parent) => specificity(parent.text))).size > 1
              ? `nests ${raw.join(", ")} in a list of selectors that don't weigh the same`
              : undefined);
        visit(child.nodes, at, raw.flatMap((each) => joinSelector(each, className, selectors)), why);
      } else if (child.type === "atrule") {
        const rule = child as AtRule;
        if (rule.name === "property") {
          const said = (prop: string) => rule.nodes?.find((n): n is postcss.Declaration => n.type === "decl" && n.prop === prop)?.value;
          names.initials.set(rule.params, said("initial-value"));
          if (said("inherits") === "false") names.composed.add(rule.params);
        } else if (rule.name === "keyframes") {
          refused = "brings its own keyframes";
        } else {
          flush();
          visit(rule.nodes ?? [], [...at, `@${rule.name} ${rule.params}`], selectors, blocked);
        }
      }
    }
    flush();
  };
  visit(postcss.parse(css).nodes, [], null);
  return refused ? { entries, refused } : { entries };
}

/** Load a package the way the project would resolve it. */
export async function loadFrom<T>(root: string, name: string, via?: string): Promise<T> {
  const require = createRequire(join(resolve(root), "package.json"));
  const paths = via ? [dirname(require.resolve(via))] : undefined;
  const path = require.resolve(name, paths ? { paths } : undefined);
  return (await import(pathToFileURL(path).href)) as T;
}

/** A merge function, or where to load one: a module (from the root) and the name it exports. */
export type MergeSource = ((classes: string) => string) | { module: string; export: string };

/** The merge function a config names, loaded; plain `twMerge` from the project's tailwind-merge without one. */
export async function loadMerge(root: string, source?: MergeSource): Promise<(classes: string) => string> {
  if (typeof source === "function") return source;
  if (source) {
    const path = resolve(root, source.module);
    const loaded = (await import(pathToFileURL(path).href)) as Record<string, unknown>;
    const merge = loaded[source.export];
    if (typeof merge !== "function") throw new Error(`merge: ${source.module} exports no function called ${source.export}`);
    return (classes) => {
      const out = (merge as (...inputs: unknown[]) => unknown)(classes);
      if (typeof out !== "string") throw new Error(`merge: ${source.export} from ${source.module} returned ${typeof out}, not a string`);
      return out;
    };
  }
  const { twMerge } = await loadFrom<{ twMerge: (classes: string) => string }>(root, "tailwind-merge");
  return twMerge;
}

/**
 * Tailwind's design system as the project's stylesheet loads it. Tailwind resolves the sheet's imports as paths on
 * disk, so an import from the root is handed to it as the file the project's root or public folder holds, and one the
 * site serves from elsewhere (`roots.servedElsewhere`), or that no file holds, is left out (withRootImports). `merge`
 * is what the project's merging functions run (loadMerge).
 */
export async function loadOracle(options: { root: string; stylesheet: string; roots?: RootOptions; merge?: MergeSource }): Promise<Oracle> {
  const { root, stylesheet } = options;
  const entry = resolve(root, stylesheet);
  let node: { __unstable__loadDesignSystem: (css: string, opts: { base: string }) => Promise<DesignSystem> };
  try {
    node = await loadFrom(root, "@tailwindcss/node");
  } catch {
    node = await loadFrom(root, "@tailwindcss/node", "@tailwindcss/postcss");
  }
  const css = withRootImports(readFileSync(entry, "utf8"), entry, root, options.roots ?? {});
  const design = await node.__unstable__loadDesignSystem(css, { base: dirname(entry) });
  const merge = await loadMerge(root, options.merge);

  const names = newNames();
  const cache = new Map<string, ClassCss | null>();

  function compile(token: string): ClassCss | null {
    const [css] = design.candidatesToCss([token]);
    return css ? readClassCss(css, token, names) : null;
  }

  return {
    classCss(token) {
      if (!cache.has(token)) cache.set(token, compile(token));
      return cache.get(token)!;
    },
    sorted(tokens) {
      return design
        .getClassOrder(tokens)
        .filter((row): row is [string, bigint] => row[1] !== null)
        .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
        .map(([token]) => token);
    },
    initial: (name) => names.initials.get(name),
    composed: (name) => names.composed.has(name) || COMPOSED.test(name),
    theme: (name) => design.theme.get([name]) ?? undefined,
    merge: (classes) => merge(classes),
  };
}

/** The entries for a list of classes, in Tailwind's order, each numbered for the cascade. */
export function entriesFor(oracle: Oracle, tokens: string[]): Entry[] {
  const out: Entry[] = [];
  for (const token of oracle.sorted(tokens)) {
    for (const entry of oracle.classCss(token)?.entries ?? []) {
      out.push({ ...entry, order: out.length });
    }
  }
  return out;
}
