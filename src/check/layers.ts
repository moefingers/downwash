// The cascade layers reach the browser as the source declares them, and each Module is in the layer
// its path says. Which rule wins between a primitive and its caller depends on it, and a bundler
// that lost a layer would change what's painted without a word.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AtRule, ChildNode } from "postcss";
import { filesUnder, parseCss, readProjectFile, type Check, type Finding } from "./framework.ts";

export interface LayersOptions {
  root: string;
  /** The stylesheet whose first statement is the layer order. */
  entry: string;
  directories: string[];
  /** Which layer a Module's path puts it in. First match wins; no match means unlayered. */
  layers: { match: RegExp; layer: string }[];
  /** Modules allowed to stay unlayered, with why: say why in the exemption list instead when you can. */
  /** Where the build writes its CSS, if it has run. */
  built?: string;
}

/** The order in the first `@layer a, b, c;` statement of a sheet. */
export function declaredOrder(css: string): string[] {
  for (const node of parseCss(css).nodes) {
    if (node.type === "atrule" && (node as AtRule).name === "layer" && !(node as AtRule).nodes) {
      return (node as AtRule).params.split(",").map((name) => name.trim());
    }
    if (node.type !== "comment" && !(node.type === "atrule" && (node as AtRule).name === "charset")) return [];
  }
  return [];
}

/** The layers named in a sheet, in the order they first appear. */
export function firstAppearance(css: string): string[] {
  const seen: string[] = [];
  for (const match of css.matchAll(/@layer\s+([\w-]+(?:\s*,\s*[\w-]+)*)\s*[;{]/g)) {
    for (const name of match[1]!.split(/\s*,\s*/)) {
      if (!seen.includes(name)) seen.push(name);
    }
  }
  return seen;
}

/** Whether every rule in a Module sits in a layer. A rule that only composes can't, and needn't. */
export function moduleProblems(css: string, file: string, layer: string | undefined): Finding[] {
  const out: Finding[] = [];
  const onlyComposes = (node: ChildNode) =>
    node.type === "rule" && node.nodes.every((child) => child.type === "comment" || (child.type === "decl" && child.prop === "composes"));
  for (const node of parseCss(css).nodes) {
    if (node.type === "comment") continue;
    if (node.type === "atrule" && (node as AtRule).name === "layer") {
      const name = (node as AtRule).params.trim();
      if (name !== layer) {
        out.push({
          file,
          line: node.source?.start?.line ?? 0,
          message: layer ? `in layer ${name}, and its path says ${layer}` : `in layer ${name}, and its path says it's unlayered`,
          key: `${file} layer`,
        });
      }
      continue;
    }
    if (node.type === "atrule" && ["keyframes", "property", "font-face", "import"].includes((node as AtRule).name)) continue;
    if (layer && !onlyComposes(node)) {
      out.push({
        file,
        line: node.source?.start?.line ?? 0,
        message: `outside @layer ${layer}`,
        key: `${file} layer`,
      });
      break;
    }
  }
  return out;
}

export const layersCheck: Check<LayersOptions> = {
  name: "layers",
  promise: "each Module is in the layer its path says, and the built CSS keeps the declared order",
  run({ root, entry, directories, layers, built }) {
    const findings: Finding[] = [];
    const order = declaredOrder(readProjectFile(root, entry));
    if (order.length === 0) findings.push({ file: entry, message: "doesn't start by declaring its layer order" });
    const modules = filesUnder(root, directories, [".css"]).filter((file) => file.endsWith(".module.css"));
    for (const file of modules) {
      const layer = layers.find((row) => row.match.test(file))?.layer;
      findings.push(...moduleProblems(readProjectFile(root, file), file, layer));
      if (layer && !order.includes(layer)) findings.push({ file, message: `layer ${layer} isn't in ${entry}'s order` });
    }
    if (built && existsSync(join(root, built))) {
      const sheets = filesUnder(root, [built], [".css"]);
      const holding = sheets.filter((file) => /@layer\s/.test(readProjectFile(root, file)));
      if (holding.length === 0) findings.push({ file: built, message: "no built stylesheet carries a layer" });
      const first = holding.find((file) => {
        const seen = firstAppearance(readProjectFile(root, file));
        return order.every((name) => seen.includes(name));
      });
      if (!first) findings.push({ file: built, message: `no built stylesheet declares all of: ${order.join(", ")}` });
      else {
        const seen = firstAppearance(readProjectFile(root, first)).filter((name) => order.includes(name));
        if (seen.join() !== order.join()) {
          findings.push({ file: first, message: `layers built in the order ${seen.join(", ")}; the source says ${order.join(", ")}` });
        }
      }
    }
    return { findings, read: modules.length + 1 };
  },
  probes() {
    return [
      { label: "a rule outside its layer", findings: moduleProblems(".a { color: red; }", "probe.module.css", "ui") },
      { label: "the wrong layer", findings: moduleProblems("@layer base { .a { color: red; } }", "probe.module.css", "ui") },
      { label: "a layer on an unlayered Module", findings: moduleProblems("@layer ui { .a { color: red; } }", "probe.module.css", undefined) },
      {
        label: "a composing rule beside a layer flagged",
        findings: moduleProblems('.a { composes: b from "./b.module.css"; }\n@layer ui { .a { color: red; } }', "probe.module.css", "ui").length === 0
          ? [{ message: "clean" }]
          : [],
      },
      {
        label: "the order read from a sheet",
        findings: declaredOrder("@layer reset, base;\n@import 'x.css';").join() === "reset,base" ? [{ message: "read" }] : [],
      },
    ];
  },
};
