// A typography plugin's classes through migrate and verify, on a project whose pages use them as people do. The plugin
// is a stand-in (test/fixtures/typography/prose.mjs) whose CSS takes a typography plugin's shapes: a utility whose
// nested rules style the elements it holds, each selector wrapped in `:where()` and kept off anything under `not-prose`.
// Each page's run (every class string's state, every row migrate's proof and verify give) is held, sorted, to
// test/fixtures/typography/rows/<page>.txt, one row a line. A mismatch prints every row the run gave, and the Modules it
// wrote: the list stands as a guard against rows that say nothing changed.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import ts from "typescript";
import { emptyTables, readTokens } from "../src/css/sheet.ts";
import type { MigrateConfig } from "../src/migrate/config.ts";
import { loadOracle } from "../src/migrate/oracle.ts";
import { translate, type Draft } from "../src/migrate/translate.ts";
import { moduleTextsFor, projectUnproved, verify, type VerifyReport } from "../src/migrate/verify.ts";

const repo = resolve(import.meta.dirname, "..");
const fixtures = join(repo, "test", "fixtures", "typography");
const scratch = mkdtempSync(join(tmpdir(), "downwash-typography-"));

let context: Parameters<typeof translate>[0] & Parameters<typeof verify>[0];

before(async () => {
  const stylesheet = "test/fixtures/typography/theme.css";
  const config: MigrateConfig = {
    root: repo,
    stylesheet,
    tokens: [stylesheet],
    scales: false,
    mergeFunctions: ["cn"],
    joinFunctions: ["clsx"],
    // Words only the plugin's rules read, as a project's config lists them.
    markers: ["not-prose", "lead"],
  };
  context = {
    config,
    oracle: await loadOracle({ root: repo, stylesheet }),
    typescript: ts,
    tables: readTokens(config.tokens, repo),
    oldTables: readTokens([stylesheet], repo, emptyTables()),
  };
});

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// The project's pages.

/** An article's body as a page writes it, two elements in. */
const BODY = `        <h1>Shipping a calmer release train</h1>
        <p className="lead">Small batches, fewer surprises.</p>
        <p>
          We moved from monthly drops to weekly ones.{" "}
          <a href="/notes">
            <strong>Read the notes</strong>
          </a>{" "}
          for the details.
        </p>
        <h2>What changed</h2>
        <ul>
          <li>Every change ships behind a flag.</li>
          <li>
            The build runs <code>check</code> before it tags.
          </li>
        </ul>
        <figure>
          <img src="/train.png" alt="A release timeline" />
          <figcaption>Twelve weeks of releases.</figcaption>
        </figure>
        <table>
          <thead>
            <tr>
              <th>Week</th>
              <th>Changes</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>1</td>
              <td>14</td>
            </tr>
          </tbody>
        </table>`;

const POST = `export function Post() {
  return (
    <main className="px-4 py-12">
      <article className="prose md:prose-lg dark:prose-invert mx-auto">
${BODY}
      </article>
    </main>
  );
}
`;

const PROSE = `import type { ReactNode } from "react";

export function Prose({ children }: { children: ReactNode }) {
  return <div className="prose md:prose-lg dark:prose-invert mx-auto">{children}</div>;
}
`;

const STORY = `import { Prose } from "./Prose";

export function Story() {
  return (
    <main className="px-4 py-12">
      <Prose>
${BODY}
      </Prose>
    </main>
  );
}
`;

const GUIDE = `export function Guide() {
  return (
    <div className="prose lg:prose-lg">
      <h2 className="mt-0">Before you start</h2>
      <p className="mb-2 text-sm">You need an account and ten minutes.</p>
      <p>
        Then open the{" "}
        <a className="font-bold" href="/settings">
          settings
        </a>{" "}
        page.
      </p>
      <img className="rounded-xl" src="/settings.png" alt="The settings page" />
    </div>
  );
}
`;

const INSTALL = `export function Install() {
  return (
    <article className="prose prose-sm">
      <h2>Install</h2>
      <p>Run the installer, then pick a plan.</p>
      <div className="not-prose flex gap-2">
        <button className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white">Monthly</button>
        <button className="rounded-md border px-3 py-1.5 text-sm">Yearly</button>
      </div>
      <figure className="not-prose my-8">
        <img className="rounded-lg" src="/plans.png" alt="The two plans side by side" />
        <figcaption className="mt-2 text-sm">Both plans include updates.</figcaption>
      </figure>
      <p>Plans change at the end of a cycle.</p>
    </article>
  );
}
`;

const NOTES = `export function Notes() {
  return (
    <article className="prose prose-a:text-blue-600 prose-headings:font-semibold prose-img:rounded-xl">
      <h2>Release notes</h2>
      <p>
        See the <a href="/guide">upgrade guide</a> first.
      </p>
      <img src="/upgrade.png" alt="The upgrade steps" />
      <h3>Fixes</h3>
      <ul>
        <li>Dates read in the local zone.</li>
      </ul>
    </article>
  );
}
`;

// The root is held for its important utility, whatever the plugin's classes read as.
const CHANGELOG = `import { Anchor } from "./Anchor";

export function Changelog() {
  return (
    <article className="prose dark:prose-invert max-w-none!">
      <p className="my-6 text-lg">Version 2 is out.</p>
      <h2 className="text-2xl">What changed</h2>
      <p className="mb-2">Exports keep their names.</p>
      <p className="m-0">Imports move to one entry.</p>
      <div className="not-prose rounded-md border p-3">
        <p className="m-0 text-sm">Settings stay where they were.</p>
      </div>
      <p>
        Read{" "}
        <Anchor href="/changes" className="font-semibold">
          every change
        </Anchor>
        .
      </p>
    </article>
  );
}
`;

const ANCHOR = `import type { ReactNode } from "react";

export function Anchor({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  return (
    <a href={href} className={className}>
      {children}
    </a>
  );
}
`;

const ASIDE = `export function Aside() {
  return (
    <aside className="dark:prose dark:prose-invert text-sm">
      <p className="m-0">In the dark theme this note reads as an article.</p>
      <p>In the light theme it stays a plain note.</p>
    </aside>
  );
}
`;

const CARD = `export function Card() {
  return (
    <div className="rounded-xl border p-6 shadow-sm">
      <h3 className="text-lg font-semibold">Weekly digest</h3>
      <p className="mt-2 text-sm text-gray-600">Every Monday, what changed.</p>
      <a className="mt-4 inline-block text-sm font-medium text-blue-600" href="/digest">
        Subscribe
      </a>
    </div>
  );
}
`;

interface Page {
  /** Its rows file, rows/<name>.txt, and its folder in the project. */
  name: string;
  /** What it is, as its test says. */
  about: string;
  /** Its files, from its folder, and their source. */
  files: Record<string, string>;
}

const PAGES: Page[] = [
  { name: "post", about: "a blog post written in its prose article, in a padded main", files: { "Post.tsx": POST } },
  { name: "wrapper", about: "the same body passed as children to a prose component in another file", files: { "Prose.tsx": PROSE, "Story.tsx": STORY } },
  { name: "content", about: "prose whose elements carry utilities of their own", files: { "Guide.tsx": GUIDE } },
  { name: "island", about: "not-prose islands in prose", files: { "Install.tsx": INSTALL } },
  { name: "variants", about: "the element variants on the prose root", files: { "Notes.tsx": NOTES } },
  { name: "held", about: "a prose root held beside an important utility, the elements in it converted", files: { "Changelog.tsx": CHANGELOG, "Anchor.tsx": ANCHOR } },
  { name: "dark", about: "prose that the dark variant turns on", files: { "Aside.tsx": ASIDE } },
  { name: "control", about: "a card with no prose", files: { "Card.tsx": CARD } },
];

// The run, as text.

/** A text with the project's folder written `<project>`. */
const named = (text: string) => text.replaceAll(scratch, "<project>").replaceAll(scratch.replaceAll("\\", "/"), "<project>");
/** A row as the rows files hold it: one line, the project's folder written `<project>`. */
const plain = (row: string) => named(row).replace(/\r?\n/g, "\\n");

/** Each class string's state in a draft: converted (with its tag), held (with why), and the words kept beside a conversion. */
function states(path: string, draft: Draft): string[] {
  return [
    ...[...draft.rules, ...draft.joined].flatMap((rule) => rule.uses.map((use) => `state ${path}:${use.line} ${use.tag ? `<${use.tag}> ` : ""}converted "${use.classes}"`)),
    ...draft.refused.map((row) => `state ${path}:${row.line} held "${row.classes}": ${row.reason}`),
    ...draft.kept.map((row) => `state ${path}:${row.line} kept "${row.classes}"`),
    ...draft.unfactored.map((row) => `state ${path}:${row.line} unfactored ${row.names.join(" ")}: ${row.reason}`),
    ...draft.suspects.map((row) => `state ${path}:${row.line} suspect "${row.text}"`),
  ];
}

/** Every row of a proof: the sites it proved, then what it says, as the command line prints it, kind and site added. */
function proof(phase: "migrate" | "verify", path: string, report: VerifyReport): string[] {
  return [
    `${phase} ${path}: ${report.proved} sites proved`,
    ...report.structure.map((line) => `${phase} ${path} structure: ${line}`),
    ...report.differences.map(
      (row) => `${phase} ${path}:${row.line} [${row.theme}] ${row.condition}${row.subject ? ` on ${row.subject}` : ""} ${row.prop}: ${row.before ?? "(none)"} -> ${row.after ?? "(none)"}`,
    ),
    ...report.unproved.map((row) => `${phase} ${path}:${row.line} ${row.kind ?? "unread"}${row.site === undefined ? "" : ` at ${row.site}`}: ${row.reason}`),
  ];
}

/**
 * A page through migrate, then verify. migrate drafts each file and proves the draft as `migrate` does, against the
 * project as it stands (its own Module as drafted, any other as on disk); every draft is then written, held sites and
 * all; verify proves each file against its source, as `verify --base` does, the project converted around it.
 */
function run(page: Page): { rows: string[]; modules: string[] } {
  const dir = join(scratch, page.name);
  const files = Object.entries(page.files).map(([path, source]) => ({ path, source, file: join(dir, path) }));
  for (const { source, file } of files) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  const rows: string[] = [];
  const drafts: { path: string; draft: Draft }[] = [];
  for (const { path, source, file } of files) {
    const draft = translate(context, file, source);
    drafts.push({ path, draft });
    rows.push(...states(path, draft));
    const own = resolve(draft.moduleFile);
    const moduleCss = moduleTextsFor(context.typescript, draft.output, file, context.config).map((sheet) =>
      resolve(sheet) === own ? draft.moduleCss : existsSync(sheet) ? readFileSync(sheet, "utf8") : "",
    );
    rows.push(...proof("migrate", path, verify(context, { file, oldSource: source, newSource: draft.output, moduleCss, oldModuleCss: draft.moduleBefore })));
  }
  for (const { draft } of drafts) {
    writeFileSync(draft.file, draft.output);
    if (draft.moduleCss) writeFileSync(draft.moduleFile, draft.moduleCss);
  }
  for (const { path, source, file } of files) {
    const newSource = readFileSync(file, "utf8");
    const moduleCss = moduleTextsFor(context.typescript, newSource, file, context.config).map((sheet) => (existsSync(sheet) ? readFileSync(sheet, "utf8") : ""));
    rows.push(...proof("verify", path, verify(context, { file, oldSource: source, newSource, moduleCss, oldModuleCss: "" })));
  }
  const modules = drafts.flatMap(({ path, draft }) => (draft.moduleCss ? [`${path}'s Module:`, named(draft.moduleCss)] : []));
  return { rows: rows.map(plain).sort(), modules };
}

/** The rows a rows file lists, sorted: one a line, blank lines and `#` notes aside. */
function listed(name: string): string[] {
  return readFileSync(join(fixtures, "rows", `${name}.txt`), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .sort();
}

/** Rows held to their file; a mismatch prints every row given, what differs, and `more`. */
function holdsTo(name: string, rows: string[], more: string[] = []) {
  const wanted = listed(name);
  const missing = wanted.filter((row) => !rows.includes(row));
  const extra = rows.filter((row) => !wanted.includes(row));
  const message = [
    `rows/${name}.txt: ${rows.length} rows given, ${wanted.length} listed; ${missing.length} listed and not given, ${extra.length} given and not listed. Every row given:`,
    ...rows,
    "",
    "Listed and not given:",
    ...missing,
    "",
    "Given and not listed:",
    ...extra,
    ...(more.length > 0 ? ["", ...more] : []),
  ].join("\n");
  assert.deepEqual(rows, wanted, message);
}

// The classes the pages use, as the oracle reads them.
const CLASSES = [
  "prose",
  "prose-sm",
  "prose-lg",
  "prose-invert",
  "md:prose-lg",
  "lg:prose-lg",
  "dark:prose",
  "dark:prose-invert",
  "prose-a:text-blue-600",
  "prose-headings:font-semibold",
  "prose-img:rounded-xl",
  "not-prose",
  "lead",
];

test("the oracle's reading of each class of the plugin the pages use", () => {
  const rows: string[] = [];
  const each: string[] = [];
  const distinct = (values: string[]) => [...new Set(values.filter(Boolean))].join("; ") || "none";
  for (const token of CLASSES) {
    const css = context.oracle.classCss(token);
    if (!css) {
      rows.push(`oracle ${token}: unknown`);
      continue;
    }
    // Where each rule lands: the element itself (or its pseudo-element), past it as written `& …`, through a selector with
    // `&` inside it (`:where(& > :first-child)`), or through one with no `&` at all.
    const count = { own: 0, past: 0, inside: 0, without: 0 };
    for (const entry of css.entries) {
      const { subject } = entry;
      if (subject === "" || subject.startsWith("::")) count.own++;
      else if (subject.startsWith(" ")) count.past++;
      else if (subject.includes("&")) count.inside++;
      else count.without++;
      each.push(`${token} | ${entry.at.join(" ") || "-"} | ${entry.states.join("") || "-"} | ${subject || "(the element)"} | ${entry.decls.map((decl) => decl.prop).join(", ")}`);
    }
    rows.push(
      `oracle ${token}: ${css.refused ? `refused: ${css.refused}` : "reads"}; ${css.entries.length} rules: ${count.own} on the element, ${count.past} past it, ${count.inside} with & inside, ${count.without} without &; at ${distinct(css.entries.map((entry) => entry.at.join(" ")))}; states ${distinct(css.entries.map((entry) => entry.states.join("")))}`,
    );
  }
  holdsTo("oracle", rows.map(plain).sort(), ["Each rule as the oracle reads it (class | at | states | subject | properties):", ...each.map(plain)]);
});

test("the row about the project: the plugin's base styles", () => {
  holdsTo("project", projectUnproved(context).map((row) => plain(`project ${row.file}:${row.line}: ${row.reason}`)).sort());
});

for (const page of PAGES) {
  test(`${page.name}: ${page.about}`, () => {
    const { rows, modules } = run(page);
    holdsTo(page.name, rows, ["Modules written:", ...modules]);
  });
}
