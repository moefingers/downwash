// A scope lever works only where the tokens are re-resolved. A custom property resolves where it's
// declared, so `--scope-pad` on an element without `data-scope` changes nothing, silently.

import type ts from "typescript";
import { filesUnder, parseCss, readProjectFile, type Check, type Finding } from "./framework.ts";

export interface ScopesOptions {
  root: string;
  directories: string[];
  typescript: typeof ts;
}

const SCOPE_LEVER = /^--scope-/;

export function readSheet(css: string, file: string): Finding[] {
  const findings: Finding[] = [];
  parseCss(css).walkDecls(SCOPE_LEVER, (decl) => {
    const parent = decl.parent;
    const selector = parent?.type === "rule" ? (parent as unknown as { selector: string }).selector : "";
    if (!selector.includes("[data-scope")) {
      findings.push({
        file,
        line: decl.source?.start?.line ?? 0,
        message: `${decl.prop} in "${selector}", which doesn't select [data-scope]`,
        key: `${file} ${selector} ${decl.prop}`,
      });
    }
  });
  return findings;
}

export function readSource(t: typeof ts, source: string, file: string): Finding[] {
  const tree = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const findings: Finding[] = [];
  const visit = (node: ts.Node) => {
    if (t.isJsxOpeningElement(node) || t.isJsxSelfClosingElement(node)) {
      let lever: string | undefined;
      let marked = false;
      for (const attribute of node.attributes.properties) {
        if (t.isJsxSpreadAttribute(attribute)) {
          marked = true;
          continue;
        }
        const name = attribute.name.getText(tree);
        if (name === "data-scope") marked = true;
        const init = attribute.initializer;
        if (name === "style" && init && t.isJsxExpression(init) && init.expression) {
          lever ??= /["']--scope-[a-z]+["']/.exec(init.expression.getText(tree))?.[0];
        }
      }
      if (lever && !marked) {
        findings.push({
          file,
          line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1,
          message: `sets ${lever} on an element without data-scope`,
          key: `${file} ${lever}`,
        });
      }
    }
    t.forEachChild(node, visit);
  };
  visit(tree);
  return findings;
}

export const scopesCheck: Check<ScopesOptions> = {
  name: "scopes",
  promise: "a scope lever is only set where data-scope re-resolves the tokens",
  run({ root, directories, typescript }) {
    const findings: Finding[] = [];
    const sheets = filesUnder(root, directories, [".css"]);
    for (const file of sheets) findings.push(...readSheet(readProjectFile(root, file), file));
    const sources = filesUnder(root, directories, [".tsx", ".jsx"]);
    for (const file of sources) findings.push(...readSource(typescript, readProjectFile(root, file), file));
    return { findings, read: sheets.length + sources.length };
  },
  probes() {
    return [
      { label: "a lever in a rule that isn't a scope", findings: readSheet(".a { --scope-pad: 2; }", "probe.css") },
      {
        label: "a lever in a scope's rule flagged",
        findings: readSheet(".a[data-scope] { --scope-pad: 2; }", "probe.css").length === 0 ? [{ message: "clean" }] : [],
      },
    ];
  },
};

export function scopeProbes(t: typeof ts): { label: string; findings: Finding[] }[] {
  return [
    {
      label: "a lever inline without the mark",
      findings: readSource(t, 'export const a = <div style={{ "--scope-pad": 2 }} />;', "probe.tsx"),
    },
    {
      label: "a lever inline with the mark flagged",
      findings: readSource(t, 'export const a = <div data-scope style={{ "--scope-pad": 2 }} />;', "probe.tsx").length === 0
        ? [{ message: "clean" }]
        : [],
    },
  ];
}
