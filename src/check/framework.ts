// A check holds one promise about a codebase, and proves it can still see: every check plants a bad
// input and must catch it, must have read something, and an exemption nothing needs any more fails.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import postcss, { type Root } from "postcss";

export interface Finding {
  /** Project-relative path. */
  file?: string;
  line?: number;
  message: string;
  /** Names this finding in the exemption list. Defaults to `file message`. */
  key?: string;
}

/** A finding allowed to stand, with why. */
export interface Exemption {
  key: string;
  reason: string;
}

export interface Check<Options> {
  name: string;
  /** The promise, in a sentence: printed when the check runs. */
  promise: string;
  /** What the check found, and how much it read. */
  run(options: Options): Promise<{ findings: Finding[]; read: number }> | { findings: Finding[]; read: number };
  /** Planted problems. Each one must produce a finding. */
  probes(): { label: string; findings: Finding[] }[];
}

export interface Outcome {
  name: string;
  promise: string;
  ok: boolean;
  read: number;
  findings: Finding[];
  /** Exemptions no finding used. */
  stale: string[];
  /** Probes the check missed. */
  blind: string[];
}

export function findingKey(finding: Finding): string {
  return finding.key ?? `${finding.file ?? ""} ${finding.message}`.trim();
}

/** One check run against its exemptions and probes. A check that throws fails as blind, and the checks after it still run. */
export async function runCheck<Options>(
  check: Check<Options>,
  options: Options,
  exemptions: Exemption[] = [],
): Promise<Outcome> {
  try {
    return await outcomeOf(check, options, exemptions);
  } catch (error) {
    const why = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { name: check.name, promise: check.promise, ok: false, read: 0, findings: [], stale: [], blind: [`it stopped: ${why}`] };
  }
}

async function outcomeOf<Options>(check: Check<Options>, options: Options, exemptions: Exemption[]): Promise<Outcome> {
  const { findings, read } = await check.run(options);
  const used = new Set<string>();
  const allowed = new Set(exemptions.map((row) => row.key));
  const open = findings.filter((finding) => {
    const key = findingKey(finding);
    if (allowed.has(key)) {
      used.add(key);
      return false;
    }
    return true;
  });
  const stale = exemptions.map((row) => row.key).filter((key) => !used.has(key));
  const blind = check
    .probes()
    .filter((probe) => probe.findings.length === 0)
    .map((probe) => probe.label);
  if (read === 0) blind.push("it read nothing");
  return {
    name: check.name,
    promise: check.promise,
    ok: open.length === 0 && stale.length === 0 && blind.length === 0,
    read,
    findings: open,
    stale,
    blind,
  };
}

/** One check's outcome in lines a person reads. */
export function formatOutcome(outcome: Outcome): string {
  const lines = [`${outcome.ok ? "ok  " : "FAIL"} ${outcome.name}: ${outcome.promise} (read ${outcome.read})`];
  for (const finding of outcome.findings) {
    const where = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""} ` : "";
    lines.push(`     ${where}${finding.message}`);
    lines.push(`       exemption key: ${findingKey(finding)}`);
  }
  for (const key of outcome.stale) lines.push(`     stale exemption, nothing needs it: ${key}`);
  for (const label of outcome.blind) lines.push(`     blind: ${label}`);
  return lines.join("\n");
}

const SKIP = new Set(["node_modules", ".git", ".next", "dist", "out", "coverage"]);

/** Files under some directories with one of these extensions, as project-relative paths. */
export function filesUnder(root: string, directories: string[], extensions: string[]): string[] {
  const out: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (SKIP.has(name)) continue;
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (extensions.includes(extname(name))) out.push(relative(root, path).split(sep).join("/"));
    }
  };
  for (const directory of directories) {
    const path = resolve(root, directory);
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) walk(path);
    else if (statSync(path, { throwIfNoEntry: false })?.isFile()) out.push(directory);
  }
  return out;
}

export function parseCss(text: string, from?: string): Root {
  return postcss.parse(text, from ? { from } : {});
}

export function readProjectFile(root: string, file: string): string {
  return readFileSync(resolve(root, file), "utf8");
}
