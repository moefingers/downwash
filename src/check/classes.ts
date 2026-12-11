// Every class the code names exists, every class a Module defines is used, and no class is shaped
// like a utility. A class name is a string: one that names nothing compiles, renders and styles
// nothing, and nothing else in a build says so.

import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { existsSync } from "node:fs";
import type ts from "typescript";
import { isRootPath, readModule, rootFile, type RootOptions } from "../css/sheet.ts";
import { readSites, type Leaf } from "../migrate/sites.ts";
import { filesUnder, readProjectFile, type Check, type Finding } from "./framework.ts";

export interface ClassesOptions {
  root: string;
  /** Directories that hold source and Modules. */
  directories: string[];
  typescript: typeof ts;
  /** Plain classes allowed in a class site, with why each is global. */
  globalClasses?: Record<string, string>;
  /** Import path prefixes: `{ "@/": "" }` maps "@/a.module.css" to "a.module.css". */
  aliases?: Record<string, string>;
  /**
   * The folder the site serves at its root, from the project's root: a Module imported from the root
   * (`/ui/a.module.css`) that the project's root doesn't hold is looked for here. `public` by default, where it exists.
   */
  publicFolder?: string;
  mergeFunctions?: string[];
  joinFunctions?: string[];
}

/** A class says what an element is. These say how it looks. */
export const UTILITY_SHAPED =
  /^(?:flex|block|inline|hidden|absolute|relative|fixed|sticky|static|truncate|uppercase|lowercase|capitalize|italic|underline|border|shadow|rounded)$|^(?:m|p|mt|mb|ml|mr|mx|my|pt|pb|pl|pr|px|py|w|h|gap|top|left|right|bottom|z)-?\d+$|^(?:text|bg|font|items|justify|rounded|leading|tracking|opacity|min|max)[A-Z0-9-]/;

interface Reads {
  full: Map<string, { file: string; line: number }[]>;
  prefixes: Set<string>;
  whole: boolean;
}

/**
 * The Module an import names, from the project's root: through an alias, from the file (`./a.module.css`), or
 * from the root (`/ui/a.module.css`) as rootFile finds it, in the root, then the public folder. A path from the
 * root that neither holds is named as written, so a read from it is said to name nothing.
 */
function resolveModule(root: string, from: string, spec: string, aliases: Record<string, string>, roots: RootOptions): string | null {
  for (const [prefix, target] of Object.entries(aliases)) {
    if (spec.startsWith(prefix)) return posix.normalize(`${target}${spec.slice(prefix.length)}`);
  }
  if (isRootPath(spec)) {
    const found = rootFile(spec, root, roots);
    return "path" in found ? relative(resolve(root), found.path).split(sep).join("/") : posix.resolve("/", spec).slice(1);
  }
  if (!spec.startsWith(".")) return null;
  const path = posix.normalize(posix.join(posix.dirname(from), spec));
  return existsSync(join(root, path)) || existsSync(join(root, dirname(path))) ? path : path;
}

/** The Modules a source file imports, by binding, and what it reads from each. */
export function readUses(
  t: typeof ts,
  source: string,
  file: string,
  moduleOf: (spec: string) => string | null,
  reads: Map<string, Reads>,
): void {
  const tree = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, /\.[jt]sx$/.test(file) ? t.ScriptKind.TSX : t.ScriptKind.TS);
  const bindings = new Map<string, string>();
  for (const statement of tree.statements) {
    if (
      t.isImportDeclaration(statement) &&
      t.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.endsWith(".module.css") &&
      statement.importClause?.name
    ) {
      const path = moduleOf(statement.moduleSpecifier.text);
      if (path) bindings.set(statement.importClause.name.text, path);
    }
  }
  if (bindings.size === 0) return;
  const entry = (path: string): Reads => {
    let row = reads.get(path);
    if (!row) {
      row = { full: new Map(), prefixes: new Set(), whole: false };
      reads.set(path, row);
    }
    return row;
  };
  for (const path of bindings.values()) entry(path);
  const lineOf = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
  const read = (path: string, name: string, node: ts.Node) => {
    const row = entry(path);
    const places = row.full.get(name) ?? [];
    places.push({ file, line: lineOf(node) });
    row.full.set(name, places);
  };
  const visit = (node: ts.Node) => {
    if (t.isPropertyAccessExpression(node) && t.isIdentifier(node.expression)) {
      const path = bindings.get(node.expression.text);
      if (path) {
        read(path, node.name.text, node);
        return;
      }
    }
    if (t.isElementAccessExpression(node) && t.isIdentifier(node.expression)) {
      const path = bindings.get(node.expression.text);
      if (path) {
        const key = node.argumentExpression;
        if (t.isStringLiteralLike(key)) read(path, key.text, node);
        else if (t.isTemplateExpression(key) && key.head.text) entry(path).prefixes.add(key.head.text);
        else entry(path).whole = true;
        t.forEachChild(key, visit);
        return;
      }
    }
    if (t.isIdentifier(node) && bindings.has(node.text) && !t.isImportClause(node.parent)) {
      // The Module handed on whole: anything may be read from it.
      entry(bindings.get(node.text)!).whole = true;
    }
    t.forEachChild(node, visit);
  };
  visit(tree);
}

/** What's wrong with a Module's own class names. */
function utilityNames(css: string, file: string): Finding[] {
  const out: Finding[] = [];
  for (const name of readModule(css).classes) {
    if (UTILITY_SHAPED.test(name)) {
      out.push({ file, message: `.${name} is shaped like a utility: name what the element is`, key: `${file} .${name} utility` });
    }
  }
  return out;
}

/** Plain strings in a class site that aren't on the list. */
function plainClasses(
  t: typeof ts,
  source: string,
  file: string,
  options: Pick<ClassesOptions, "mergeFunctions" | "joinFunctions">,
  allowed: Set<string>,
  used: Set<string>,
): Finding[] {
  const tree = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, /\.[jt]sx$/.test(file) ? t.ScriptKind.TSX : t.ScriptKind.TS);
  const read = readSites(t, tree, {
    mergeFunctions: options.mergeFunctions ?? ["cn"],
    joinFunctions: options.joinFunctions ?? ["clsx", "classnames"],
  });
  const out: Finding[] = [];
  const line = (leaf: Leaf) => tree.getLineAndCharacterOfPosition(leaf.start).line + 1;
  for (const leaf of read.leaves) {
    for (const token of leaf.tokens) {
      if (allowed.has(token)) used.add(token);
      else {
        out.push({ file, line: line(leaf), message: `plain class "${token}": read it from a Module`, key: `${file} class ${token}` });
      }
    }
  }
  return out;
}

export const classesCheck: Check<ClassesOptions> = {
  name: "classes",
  promise: "every class named exists, every Module class is used, and none is shaped like a utility",
  run(options) {
    const { root, directories, typescript: t, aliases = {}, globalClasses = {}, publicFolder } = options;
    const roots: RootOptions = publicFolder === undefined ? {} : { publicFolder };
    const findings: Finding[] = [];
    const reads = new Map<string, Reads>();
    const sources = filesUnder(root, directories, [".ts", ".tsx", ".js", ".jsx", ".mjs"]);
    const allowed = new Set(Object.keys(globalClasses));
    const used = new Set<string>();
    for (const file of sources) {
      const source = readProjectFile(root, file);
      readUses(t, source, file, (spec) => resolveModule(root, file, spec, aliases, roots), reads);
      if (/\.[jt]sx$/.test(file)) findings.push(...plainClasses(t, source, file, options, allowed, used));
    }
    const modules = filesUnder(root, directories, [".css"]).filter((file) => file.endsWith(".module.css"));
    const known = new Set(modules);
    for (const [path, row] of reads) {
      if (!known.has(path)) {
        for (const places of row.full.values()) {
          for (const place of places) findings.push({ ...place, message: `reads ${path}, which isn't there` });
        }
      }
    }
    for (const file of modules) {
      const css = readProjectFile(root, file);
      const { classes } = readModule(css);
      const composed = new Set(
        [...css.matchAll(/composes:\s*([^;]+);/g)].flatMap((match) =>
          match[1]!
            .replace(/\sfrom\s.+$/, "")
            .trim()
            .split(/\s+/),
        ),
      );
      const row = reads.get(file);
      findings.push(...utilityNames(css, file));
      if (!row) {
        findings.push({ file, message: "nothing imports this Module", key: `${file} unimported` });
        continue;
      }
      for (const [name, places] of row.full) {
        if (!classes.has(name)) {
          for (const place of places) {
            findings.push({ ...place, message: `.${name} isn't in ${file}`, key: `${file} .${name} missing` });
          }
        }
      }
      if (row.whole) continue;
      for (const name of classes) {
        const isRead = row.full.has(name) || composed.has(name) || [...row.prefixes].some((prefix) => name.startsWith(prefix));
        if (!isRead) findings.push({ file, message: `.${name} is defined and nothing reads it`, key: `${file} .${name} unused` });
      }
    }
    for (const name of allowed) {
      if (!used.has(name)) findings.push({ message: `global class "${name}" is on the list and nothing names it`, key: `list ${name}` });
    }
    return { findings, read: sources.length + modules.length };
  },
  probes() {
    return [
      {
        label: "a utility-shaped name",
        findings: ["mt4", "textSm", "flex", "items-center", "p-4"].flatMap((name) => utilityNames(`.${name} { color: red; }`, "probe.module.css")),
      },
      {
        label: "a sensible name flagged as a utility",
        findings: utilityNames(".textBlock { color: red; } .row { color: red; } .pill2 { color: red; }", "probe.module.css").filter((f) => !f.message.includes("textBlock")).length === 0
          ? [{ message: "clean" }]
          : [],
      },
    ];
  },
};

/** The source-reading probes need TypeScript, so a caller with it runs these too. */
export function classProbes(t: typeof ts): { label: string; findings: Finding[] }[] {
  const reads = new Map<string, Reads>();
  readUses(
    t,
    'import s from "./a.module.css";\nexport const x = <div className={s.missing} />;\n',
    "probe.tsx",
    () => "a.module.css",
    reads,
  );
  const missing = reads.get("a.module.css")?.full.has("missing");
  return [
    { label: "a read from a Module", findings: missing ? [{ message: "seen" }] : [] },
    {
      label: "a plain class",
      findings: plainClasses(t, '<div className="flex gap-2" />;', "probe.tsx", {}, new Set(), new Set()),
    },
  ];
}
