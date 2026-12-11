#!/usr/bin/env node
// downwash check <name...>            run checks from the config
// downwash migrate tailwind <file...> draft a Module for each file and prove it; --write writes the
//                                     ones that prove, --one-class joins where an element has a class
// downwash verify <file...>           prove converted files against a git ref
// downwash replay [file...]           replay the classes callers pass into components; --strict fails
//                                     on what it can't follow too, --one-class as migrate --one-class
//
// A project's config is a module whose default export is { migrate, checks }. It's code, because a
// ledger and a refusal rule are.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import type ts from "typescript";
import { emptyTables, kindOf, readStylesheet, readTokens, type NotRead, type UnreadImport } from "./css/sheet.ts";
import { formatOutcome, runCheck, type Exemption } from "./check/framework.ts";
import { tokensCheck, type TokensOptions } from "./check/tokens.ts";
import { classesCheck, classProbes, type ClassesOptions } from "./check/classes.ts";
import { layersCheck, type LayersOptions } from "./check/layers.ts";
import { breakpointsCheck, type BreakpointsOptions } from "./check/breakpoints.ts";
import { scopesCheck, scopeProbes, type ScopesOptions } from "./check/scopes.ts";
import { contrastCheck, type ContrastOptions } from "./check/contrast.ts";
import { supportCheck, type SupportOptions } from "./check/support.ts";
import { loadFrom, loadOracle } from "./migrate/oracle.ts";
import { translate, type Draft, type MigrateContext } from "./migrate/translate.ts";
import { applyNames, namingRequest, reuseNames } from "./migrate/names.ts";
import { moduleTextsFor, projectUnproved, verify, type ProjectRow, type VerifyContext, type VerifyReport } from "./migrate/verify.ts";
import { replay, ships } from "./migrate/replay.ts";
import { rootOptions, settleProject, settleUnproved, type MigrateConfig } from "./migrate/config.ts";

export interface DownwashConfig {
  migrate?: MigrateConfig;
  checks?: {
    root: string;
    exemptions?: Record<string, Exemption[]>;
    tokens?: Omit<TokensOptions, "root">;
    classes?: Omit<ClassesOptions, "root" | "typescript">;
    layers?: Omit<LayersOptions, "root">;
    breakpoints?: Omit<BreakpointsOptions, "root" | "typescript">;
    scopes?: Omit<ScopesOptions, "root" | "typescript">;
    contrast?: Omit<ContrastOptions, "root">;
    support?: Omit<SupportOptions, "root">;
  };
}

async function loadConfig(path: string): Promise<DownwashConfig> {
  const url = pathToFileURL(resolve(path)).href;
  return ((await import(url)) as { default: DownwashConfig }).default;
}

async function typescriptFrom(root: string): Promise<typeof ts> {
  const loaded = await loadFrom<{ default: typeof ts }>(root, "typescript");
  return loaded.default;
}

async function runChecks(config: DownwashConfig, names: string[]): Promise<number> {
  const checks = config.checks;
  if (!checks) throw new Error("the config has no checks");
  const { root, exemptions = {} } = checks;
  const typescript = await typescriptFrom(root);
  const wanted = names.length > 0 ? names : ["tokens", "classes", "layers", "breakpoints", "scopes", "contrast", "support"];
  let failed = 0;
  for (const name of wanted) {
    const skip = () => console.log(`skip ${name}: not in the config`);
    let outcome;
    switch (name) {
      case "tokens":
        if (!checks.tokens) { skip(); continue; }
        outcome = await runCheck(tokensCheck, { root, ...checks.tokens }, exemptions.tokens);
        break;
      case "classes":
        if (!checks.classes) { skip(); continue; }
        outcome = await runCheck(classesCheck, { root, typescript, ...checks.classes }, exemptions.classes);
        outcome.blind.push(...classProbes(typescript).filter((p) => p.findings.length === 0).map((p) => p.label));
        break;
      case "layers":
        if (!checks.layers) { skip(); continue; }
        outcome = await runCheck(layersCheck, { root, ...checks.layers }, exemptions.layers);
        break;
      case "breakpoints":
        if (!checks.breakpoints) { skip(); continue; }
        outcome = await runCheck(breakpointsCheck, { root, typescript, ...checks.breakpoints }, exemptions.breakpoints);
        break;
      case "scopes":
        if (!checks.scopes) { skip(); continue; }
        outcome = await runCheck(scopesCheck, { root, typescript, ...checks.scopes }, exemptions.scopes);
        outcome.blind.push(...scopeProbes(typescript).filter((p) => p.findings.length === 0).map((p) => p.label));
        break;
      case "contrast":
        if (!checks.contrast) { skip(); continue; }
        outcome = await runCheck(contrastCheck, { root, ...checks.contrast }, exemptions.contrast);
        break;
      case "support":
        if (!checks.support) { skip(); continue; }
        outcome = await runCheck(supportCheck, { root, ...checks.support }, exemptions.support);
        break;
      default:
        throw new Error(`no check called ${name}`);
    }
    outcome.ok = outcome.findings.length === 0 && outcome.stale.length === 0 && outcome.blind.length === 0;
    console.log(formatOutcome(outcome));
    if (!outcome.ok) failed++;
  }
  return failed === 0 ? 0 : 1;
}

async function migrateContext(config: MigrateConfig): Promise<MigrateContext & VerifyContext> {
  const { root, stylesheet } = config;
  const typescript = await typescriptFrom(root);
  const roots = rootOptions(config);
  const oracle = await loadOracle({ root, stylesheet, roots, ...(config.merge ? { merge: config.merge } : {}) });
  const tables = readTokens(config.tokens, root, emptyTables(), roots);
  const oldTables = readTokens(config.oldTokens ?? [stylesheet], root, emptyTables(), roots);
  sayServedElsewhere(config, [tables, oldTables]);
  return { config, oracle, typescript, tables, oldTables };
}

/** Each import from the root the run has said it doesn't follow, by choice: its sheet and its path. */
const saidElsewhere = new Set<string>();

/**
 * Says each `@import` of a path the config says the site serves from outside the project (servedElsewhere) the first
 * time the run meets it: not followed, by choice, and blocking nothing.
 */
function sayElsewhere(root: string, rows: UnreadImport[]) {
  for (const row of rows) {
    const key = `${row.file}\u0000${row.spec}`;
    if (saidElsewhere.has(key)) continue;
    saidElsewhere.add(key);
    console.log(`not followed, by choice: @import "${row.spec}" in ${relative(root, row.file).split(sep).join("/")}: ${row.reason}`);
  }
}

/** Says what the stylesheet and the token sheets import from elsewhere (sayElsewhere), before the run reads any Module. */
function sayServedElsewhere(config: MigrateConfig, read: NotRead[]) {
  const path = resolve(config.root, config.stylesheet);
  const sheet = kindOf(path) === "file" ? readStylesheet(path, config.root, rootOptions(config)) : undefined;
  sayElsewhere(config.root, [sheet, ...read].flatMap((one) => one?.elsewhere ?? []));
}

function writeDraft(draft: Draft) {
  writeFileSync(draft.file, draft.output);
  if (draft.moduleCss) {
    mkdirSync(dirname(draft.moduleFile), { recursive: true });
    writeFileSync(draft.moduleFile, draft.moduleCss);
  }
}

/**
 * A draft proved as `verify --base` would prove it once written: against the source it came from, its own
 * Module as it was (`moduleBefore`), and every other Module the file imports as it stands.
 */
function proveDraft(context: VerifyContext, draft: Draft) {
  const own = resolve(draft.moduleFile);
  const moduleCss = moduleTextsFor(context.typescript, draft.output, draft.file, context.config).map((sheet) =>
    resolve(sheet) === own ? draft.moduleCss : kindOf(sheet) === "file" ? readFileSync(sheet, "utf8") : "",
  );
  return verify(context, { file: draft.file, oldSource: draft.source, newSource: draft.output, moduleCss, oldModuleCss: draft.moduleBefore });
}

type Settled = ReturnType<typeof settleUnproved>;

function printProof(report: VerifyReport, settled: Settled) {
  for (const line of report.structure) console.log(`     structure: ${line}`);
  for (const row of report.differences) {
    console.log(`     line ${row.line} [${row.theme}] ${row.condition}${row.subject ? ` on ${row.subject}` : ""} ${row.prop}: ${row.before ?? "(none)"} -> ${row.after ?? "(none)"}`);
  }
  for (const row of settled.open) console.log(`     line ${row.line}: not proved: ${row.reason}`);
  for (const row of settled.accepted) console.log(`     line ${row.line}: accepted, not proved: ${row.accepted} (${row.reason})`);
}

/**
 * The rows about the project every file's proof assumes (projectUnproved), once the config's `accept` has had its say:
 * printed once, an open one as OPEN, and given to each file's entry in the report. No file is proved while one stands
 * open.
 */
function settleProjectRows(config: MigrateConfig, context: VerifyContext): { accepted: (ProjectRow & { accepted: string })[]; open: ProjectRow[] } {
  const settled = settleProject(config, context.typescript, projectUnproved(context));
  for (const row of settled.open) console.log(`OPEN ${row.file}:${row.line} (project) ${row.reason}`);
  for (const row of settled.accepted) console.log(`     ${row.file}:${row.line}: accepted, not proved: ${row.accepted} (${row.reason})`);
  return settled;
}

/** How a proof reads once the config's `accept` has had its say: sites proved, and those accepted. */
function verdictOf(report: VerifyReport, settled: Settled): string {
  return `${report.proved} sites proved${settled.accepted.length > 0 ? `, ${settled.accepted.length} accepted by the config` : ""}`;
}

async function runMigrate(config: DownwashConfig, files: string[], flags: { write: boolean; report?: string; names?: string; oneClass: boolean }) {
  if (!config.migrate) throw new Error("the config has no migrate section");
  const context = await migrateContext(config.migrate);
  const namesByFile: Record<string, Record<string, string>> =
    flags.names && existsSync(flags.names) ? JSON.parse(readFileSync(flags.names, "utf8")) : {};
  const report: unknown[] = [];
  let failed = 0;
  // While a row about the project stands open, no draft is proved, so none is written.
  const settledRows = settleProjectRows(config.migrate, context);
  const settledProject = settledRows.open.length === 0;
  /** The rows about the project, as verify()'s report carries them: one with `accepted` where the config took it. */
  const project: ProjectRow[] = [...settledRows.open, ...settledRows.accepted];
  for (const path of files) {
    const file = resolve(config.migrate.root, path);
    let draft = translate(context, file, readFileSync(file, "utf8"), { oneClass: flags.oneClass });
    const rel = relative(config.migrate.root, file).split(sep).join("/");
    const known = namesByFile[rel] ?? {};
    const names = reuseNames(draft, known);
    const complete = draft.rules.every((rule) => names[rule.id]);
    if (Object.keys(names).length > 0 && complete) draft = applyNames(draft, names);
    // Proved before it's written: a draft that doesn't prove stays out of the tree.
    const proof = proveDraft(context, draft);
    sayElsewhere(config.migrate.root, proof.elsewhere ?? []);
    // What the proof leaves unproved and a person has accepted (`accept`) is written, and listed as accepted.
    const settled = settleUnproved(config.migrate, context.typescript, { file, source: draft.source, unproved: proof.unproved });
    const proved = proof.structure.length + proof.differences.length + settled.open.length === 0;
    if (!proved) failed++;
    if (flags.write && proved && settledProject) writeDraft(draft);
    report.push({
      file: rel,
      rules: JSON.parse(namingRequest(draft)).rules,
      joined: draft.joined.map((rule) => ({ name: rule.name, css: rule.css, uses: rule.uses })),
      unfactored: draft.unfactored,
      refused: draft.refused,
      kept: draft.kept,
      suspects: draft.suspects,
      ledger: Object.fromEntries(draft.ledger),
      named: complete,
      proof: { proved: proof.proved, structure: proof.structure, differences: proof.differences, unproved: settled.open, accepted: settled.accepted },
      project,
    });
    const joined = draft.joined.length > 0 ? `, ${draft.joined.length} joined` : "";
    const verdict = !proved
      ? `NOT PROVED${flags.write ? ", not written" : ""}`
      : settledProject
        ? verdictOf(proof, settled)
        : `${verdictOf(proof, settled)}, but a row about the project stands open${flags.write ? ", not written" : ""}`;
    console.log(`${rel}: ${draft.rules.length} rules${joined}, ${draft.refused.length} refused, ${draft.kept.length} kept, ${draft.suspects.length} to read; ${verdict}`);
    printProof(proof, settled);
    for (const row of draft.refused) console.log(`  line ${row.line}: ${row.reason}: ${row.classes}`);
  }
  if (flags.report) writeFileSync(flags.report, `${JSON.stringify(report, null, 1)}\n`);
  return failed === 0 && settledProject ? 0 : 1;
}

async function runVerify(config: DownwashConfig, files: string[], base: string, reportPath?: string) {
  if (!config.migrate) throw new Error("the config has no migrate section");
  const context = await migrateContext(config.migrate);
  const { root } = config.migrate;
  let failed = 0;
  const reports: unknown[] = [];
  // A row about the project stands for the run: each file's own rows stay as they are, and no file reads as proved
  // while it's open.
  const settledRows = settleProjectRows(config.migrate, context);
  const settledProject = settledRows.open.length === 0;
  /** The rows about the project, as verify()'s report carries them: one with `accepted` where the config took it. */
  const project: ProjectRow[] = [...settledRows.open, ...settledRows.accepted];
  for (const path of files) {
    const file = resolve(root, path);
    const rel = relative(root, file).split(sep).join("/");
    const oldSource = execFileSync("git", ["show", `${base}:${rel}`], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const newSource = readFileSync(file, "utf8");
    const moduleCss = moduleTextsFor(context.typescript, newSource, file, context.config).map((sheet) => (kindOf(sheet) === "file" ? readFileSync(sheet, "utf8") : ""));
    // The file's own Module as the base had it ("" where it had none): a class the element already had
    // proves against what it said then.
    const ownModule = relative(root, join(dirname(file), `${basename(file, extname(file))}.module.css`)).split(sep).join("/");
    const oldModuleCss = atRef(root, base, ownModule) ?? "";
    const report = verify(context, { file: rel, oldSource, newSource, moduleCss, oldModuleCss });
    sayElsewhere(root, report.elsewhere ?? []);
    const settled = settleUnproved(config.migrate, context.typescript, { file: rel, source: oldSource, unproved: report.unproved });
    const problems = report.structure.length + report.differences.length + settled.open.length;
    const verdict = problems > 0 ? "FAIL" : settledProject ? "ok  " : "OPEN";
    console.log(`${verdict} ${rel}: ${verdictOf(report, settled)}${problems === 0 && !settledProject ? ", but a row about the project stands open" : ""}`);
    printProof(report, settled);
    if (problems > 0) failed++;
    reports.push({ ...report, unproved: settled.open, accepted: settled.accepted, ledger: Object.fromEntries(report.ledger), project });
  }
  if (reportPath) writeFileSync(reportPath, `${JSON.stringify(reports, null, 1)}\n`);
  return failed === 0 && settledProject ? 0 : 1;
}

/**
 * Every component a tracked .tsx or .jsx file defines is indexed, test and story files aside; imports are
 * followed from there to any source file in the project. The callers in the files given (the indexed
 * files by default) are replayed.
 */
async function runReplay(config: DownwashConfig, files: string[], flags: { report?: string; props?: string[]; strict?: boolean; oneClass?: boolean }) {
  if (!config.migrate) throw new Error("the config has no migrate section");
  const context = await migrateContext(config.migrate);
  const { root } = config.migrate;
  const tracked = execFileSync("git", ["ls-files", "--", "*.tsx", "*.jsx"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/\.(?:test|spec|stories)\.[jt]sx$/.test(line));
  const report = replay(context, {
    files: tracked,
    ...(files.length > 0 ? { callers: files } : {}),
    ...(flags.props?.length ? { classProps: flags.props } : {}),
    ...(flags.oneClass ? { oneClass: true } : {}),
  });
  sayElsewhere(root, report.elsewhere ?? []);
  const failing = report.findings.filter(ships);
  console.log(`${report.components.length} components, ${report.pairs} caller and component sites replayed, ${failing.length} that change, ${report.findings.length - failing.length} more held back`);
  for (const finding of report.findings) {
    const verdict = ships(finding) ? "FAIL" : "HELD";
    console.log(`${verdict} ${finding.file}:${finding.line} <${finding.component}> (${finding.componentFile}:${finding.componentLine}) when ${finding.scenarios.join(", ")} converts`);
    if (finding.heldBack) console.log(`     held back: ${finding.heldBack}`);
    for (const change of finding.changes) {
      const order = change.order ? `, ${change.order}` : "";
      const subject = change.subject ? ` on ${change.subject.trim()}` : "";
      console.log(`     [${change.scenario}${order}] ${change.condition}${subject} ${change.prop}: ${change.before ?? "(none)"} -> ${change.after ?? "(none)"}`);
    }
    console.log(`     fix: ${finding.fix}`);
  }
  const reasons = new Map<string, number>();
  for (const row of report.notFollowed) reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
  if (reasons.size > 0) console.log(`not followed: ${[...reasons].map(([reason, count]) => `${count} ${reason}`).join(", ")}${flags.report ? "" : " (--report lists them)"}`);
  // With --strict, whatever the replay couldn't follow fails too: a caller site, an import, a file given.
  if (flags.strict) {
    for (const row of report.notFollowed) {
      const line = row.site?.line ?? row.line;
      console.log(`OPEN ${row.file}${line > 0 ? `:${line}` : ""} (${row.reason}) ${row.detail}`);
    }
    console.log(`${report.notFollowed.length} not followed`);
  }
  if (flags.report) writeFileSync(flags.report, `${JSON.stringify(report, null, 1)}\n`);
  return failing.length === 0 && (!flags.strict || report.notFollowed.length === 0) ? 0 : 1;
}

/** A file's text at a git ref; undefined where the ref has no such file. */
function atRef(root: string, ref: string, path: string): string | undefined {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${path}`], { cwd: root, stdio: "ignore" });
  } catch {
    return undefined;
  }
  return execFileSync("git", ["show", `${ref}:${path}`], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string", default: "downwash.config.mjs" },
      write: { type: "boolean", default: false },
      report: { type: "string" },
      names: { type: "string" },
      base: { type: "string" },
      prop: { type: "string", multiple: true },
      strict: { type: "boolean", default: false },
      "one-class": { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (!command) {
    console.log("downwash check <name...> | downwash migrate tailwind <file...> [--write] [--one-class] [--names <names.json>] [--report <out.json>] | downwash verify <file...> --base <ref> | downwash replay [file...] [--prop <name>...] [--report <out.json>] [--strict] [--one-class]");
    return 1;
  }
  const config = await loadConfig(values.config!);
  if (command === "check") return runChecks(config, rest);
  if (command === "migrate") {
    if (rest[0] !== "tailwind") throw new Error("downwash migrate tailwind <file...>");
    return runMigrate(config, rest.slice(1), {
      write: values.write!,
      oneClass: values["one-class"]!,
      ...(values.report ? { report: values.report } : {}),
      ...(values.names ? { names: values.names } : {}),
    });
  }
  if (command === "verify") {
    if (!values.base) throw new Error("--base <ref> is required: verify compares against it");
    return runVerify(config, rest, values.base, values.report);
  }
  if (command === "replay") {
    return runReplay(config, rest, {
      ...(values.report ? { report: values.report } : {}),
      ...(values.prop ? { props: values.prop } : {}),
      strict: values.strict!,
      oneClass: values["one-class"]!,
    });
  }
  throw new Error(`no command called ${command}`);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
