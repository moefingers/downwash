// Tailwind's own design system, asked what each class compiles to. Nothing here guesses at what a
// class means: the project's own Tailwind and theme say.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import postcss, { type AtRule, type ChildNode, type Rule } from "postcss";
import { escapeClass, readSelector } from "../css/selector.ts";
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

  const initials = new Map<string, string | undefined>();
  const cache = new Map<string, ClassCss | null>();

  function compile(token: string): ClassCss | null {
    const [css] = design.candidatesToCss([token]);
    if (!css) return null;
    const entries: Omit<Entry, "order">[] = [];
    let refused: string | undefined;
    const escaped = `.${escapeClass(token)}`;

    const visit = (nodes: ChildNode[], at: string[], selector: string | null) => {
      const decls: Decl[] = [];
      const flush = () => {
        if (decls.length === 0 || selector === null) return;
        const inMarker = /:where\(\.(group|peer)\b/.exec(selector);
        if (inMarker) refused = `reads a marker class (${inMarker[1]}) on another element`;
        if (!selector.includes("&")) refused = `selector doesn't name the class: ${selector}`;
        entries.push({ at, ...readSelector(selector), decls: decls.splice(0) });
      };
      for (const child of nodes) {
        if (child.type === "decl") {
          // Kept as written: an important declaration outranks every normal one, whatever its layer.
          if (child.important) refused = "uses !important";
          decls.push(child.important ? { prop: child.prop, value: child.value, important: true } : { prop: child.prop, value: child.value });
        } else if (child.type === "rule") {
          flush();
          for (const part of (child as Rule).selectors) {
            visit(child.nodes, at, part.replaceAll(escaped, "&"));
          }
        } else if (child.type === "atrule") {
          const rule = child as AtRule;
          if (rule.name === "property") {
            const initial = rule.nodes?.find(
              (n): n is postcss.Declaration => n.type === "decl" && n.prop === "initial-value",
            );
            initials.set(rule.params, initial?.value);
          } else if (rule.name === "keyframes") {
            refused = "brings its own keyframes";
          } else {
            flush();
            visit(rule.nodes ?? [], [...at, `@${rule.name} ${rule.params}`], selector);
          }
        }
      }
      flush();
    };
    visit(postcss.parse(css).nodes, [], null);
    return refused ? { entries, refused } : { entries };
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
    initial: (name) => initials.get(name),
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
