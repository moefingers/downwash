// Media queries use the project's breakpoints. CSS can't read a custom property in a media query,
// so the numbers repeat, and this is what keeps them the same numbers.

import type ts from "typescript";
import { filesUnder, parseCss, readProjectFile, type Check, type Finding } from "./framework.ts";

export interface BreakpointsOptions {
  root: string;
  directories: string[];
  /** Widths allowed in `(width >= Xrem)` and `(width < Xrem)`, in rem. */
  widths: number[];
  /** Whole size conditions allowed besides those, such as "(height <= 800px)". */
  otherSizes?: string[];
  /** When given, query strings in source are read too. */
  typescript?: typeof ts;
}

/** Conditions that aren't sizes, and have no scale to hold to. */
const NOT_SIZE = /^\((?:hover|any-hover|pointer|any-pointer|prefers-[a-z-]+|forced-colors|display-mode|orientation)\b/;
const MEDIA_TYPE = /^(?:only\s+)?(?:screen|print|all)$/;

export function problemsIn(params: string, widths: number[], otherSizes: string[]): string[] {
  const out: string[] = [];
  for (const query of params.split(",")) {
    for (const raw of query.split(/\s+and\s+/)) {
      const part = raw.replace(/^not\s+/, "").trim();
      if (MEDIA_TYPE.test(part) || NOT_SIZE.test(part) || otherSizes.includes(part)) continue;
      const width = /^\(width\s*(>=|<)\s*(\d+(?:\.\d+)?|\.\d+)rem\)$/.exec(part);
      if (width && widths.includes(Number(width[2]))) continue;
      out.push(part);
    }
  }
  return out;
}

export function readSheet(css: string, file: string, widths: number[], otherSizes: string[]): Finding[] {
  const findings: Finding[] = [];
  parseCss(css).walkAtRules("media", (rule) => {
    for (const part of problemsIn(rule.params, widths, otherSizes)) {
      findings.push({
        file,
        line: rule.source?.start?.line ?? 0,
        message: `${part} isn't one of the breakpoints`,
        key: `${file} ${part}`,
      });
    }
  });
  return findings;
}

function readSource(t: typeof ts, source: string, file: string, widths: number[], otherSizes: string[]): Finding[] {
  const tree = t.createSourceFile(file, source, t.ScriptTarget.Latest, true, t.ScriptKind.TSX);
  const findings: Finding[] = [];
  const visit = (node: ts.Node) => {
    if ((t.isStringLiteral(node) || t.isNoSubstitutionTemplateLiteral(node)) && /^\s*\(?\s*\(?(?:min-|max-)?(?:width|height)\b/.test(node.text)) {
      for (const part of problemsIn(node.text, widths, otherSizes)) {
        findings.push({
          file,
          line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1,
          message: `${part} isn't one of the breakpoints`,
          key: `${file} ${part}`,
        });
      }
    }
    t.forEachChild(node, visit);
  };
  visit(tree);
  return findings;
}

export const breakpointsCheck: Check<BreakpointsOptions> = {
  name: "breakpoints",
  promise: "media queries use the project's breakpoints, in one form",
  run({ root, directories, widths, otherSizes = [], typescript }) {
    const findings: Finding[] = [];
    const sheets = filesUnder(root, directories, [".css"]);
    for (const file of sheets) findings.push(...readSheet(readProjectFile(root, file), file, widths, otherSizes));
    let read = sheets.length;
    if (typescript) {
      const sources = filesUnder(root, directories, [".ts", ".tsx"]);
      read += sources.length;
      for (const file of sources) findings.push(...readSource(typescript, readProjectFile(root, file), file, widths, otherSizes));
    }
    return { findings, read };
  },
  probes() {
    const widths = [40, 48];
    const read = (css: string) => readSheet(css, "probe.css", widths, ["(height <= 800px)"]);
    return [
      { label: "a width off the list", findings: read("@media (width >= 50rem) { .a { color: red; } }") },
      { label: "the old form", findings: read("@media (min-width: 768px) { .a { color: red; } }") },
      { label: "a height off the list", findings: read("@media (height <= 700px) { .a { color: red; } }") },
      {
        label: "allowed queries flagged",
        findings:
          read("@media (width >= 40rem) and (hover: hover) { .a { color: red; } } @media (width < 48rem) { .a { color: red; } } @media (height <= 800px) { .a { color: red; } } @media print { .a { color: red; } }").length === 0
            ? [{ message: "clean" }]
            : [],
      },
    ];
  },
};
