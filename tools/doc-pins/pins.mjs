// Docs pin the code they describe: when a source a doc states changes, the doc is flagged until someone rereads it.
// What a pin is, what flags a doc and how to clear it: tools/doc-pins/README.md.
//
// A doc's pins sit beside it, in `<doc>.pins.json`. Each key names a source, from the repo's root: a whole file
// (`src/cli.ts`), one named export of a JavaScript or TypeScript module (`src/check/scopes.ts#scopesCheck`;
// `#default` for a default export), one top-level key of a JSON file (`package.json#exports`), or an area: a folder,
// ending in `/` (`css/`). An area covers every file under it but tests, pins files, docs, the files config.mjs
// excludes (AREA_EXCLUDES) and the files of each deeper
// folder another doc pins as an area (areaOf, covers). Each value is the source's hash when the doc was last
// confirmed against it. People write the keys; `pnpm docs:confirm` writes the values (./confirm.mjs).
//
// A hash is git's blob hash, so it is the same on every machine, whatever a checkout's line endings:
// - a file's hash is the hash of the file as git stores it: `git hash-object`, which applies git's line-ending
//   conversion, or the index's own record;
// - an export's hash is the hash of its declaration's tokens, one space apart: every top-level statement that
//   declares it, as TypeScript parses it. Comments and whitespace don't count, so an edit elsewhere in the file
//   doesn't either; every token does, punctuation included. JSX text counts as JSX reads it, and a line ending
//   inside a template literal as JavaScript reads it, LF;
// - a JSON key's hash is the hash of its value as `JSON.stringify` writes it, so whitespace doesn't count, and an
//   edit to another key doesn't either;
// - an area's hash is the hash of a line for each file it covers, `<blob> <path>`, in path order (areaText): git's
//   own blob ids, as the index, a commit's tree or `git hash-object` gives them, so the index and a tree hash the
//   same files alike, and no file is read. Which files it covers depends on the other docs' areas, so it is hashed
//   as its own doc pins it, among every doc's pins as that view of the repo holds them.
//
// It parses with TypeScript's JavaScript API, which TypeScript 6 has and 7 moves.
//
// Plain JavaScript, so Node runs it as it is, with no TypeScript loader to wait for. Every git child has a time limit and a SIGKILL.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { AREA_EXCLUDES, CONFIRM_COMMAND, GIT_TIMEOUT_MS, GUIDE, INTEGRATION_LINES } from "./config.mjs";

export { GUIDE, INTEGRATION_LINES };

/** What a doc's pins file adds to the doc's own name. */
export const PINS_SUFFIX = ".pins.json";

/** Where a doc's pins sit: beside it. @param {string} doc */
export const pinsFileOf = (doc) => `${doc}${PINS_SUFFIX}`;

/** The doc a pins file pins. @param {string} pinsFile */
export const docOf = (pinsFile) => pinsFile.slice(0, -PINS_SUFFIX.length);

/** A pins file, a pin or a source that can't be read as one; `gone` when the source no longer exists. */
export class PinError extends Error {
  /** @param {string} message @param {{ gone?: boolean }} [options] */
  constructor(message, { gone = false } = {}) {
    super(message);
    this.gone = gone;
  }
}

/**
 * @typedef {{ path: string, exportName: string | null, area: boolean }} Pin
 * @typedef {{ doc: string, pinsFile: string, pins: Map<string, string> }} DocPins
 * @typedef {{ doc: string, pin: string }} DocPin  one doc's pin
 * @typedef {{ doc: string, pin: string, problem: string }} StalePin
 * @typedef {{ hash: string } | { problem: string }} PinState  a pin's hash in one view of the repo, or why it has none
 * @typedef {{ path: string, without: string[] }} Area  an area as one doc pins it: its folder, ending in `/`, and the deeper folders it leaves out (areaOf)
 * @typedef {{ path: string, blob: string }} FileBlob
 * @typedef {{
 *   root: string,
 *   pinsFiles: () => string[],
 *   read: (path: string) => string | null,
 *   readMany: (paths: readonly string[]) => Map<string, string | null>,
 *   fileHashes: (paths: string[]) => Map<string, string | null>,
 *   filesUnder: (folders: readonly string[]) => FileBlob[],
 * }} Repo
 */

/**
 * A pin's source: its file or, for an area, its folder, from the repo's root and ending in `/` then; and the export
 * or key it names, if it names one.
 * @param {string} pin
 * @returns {Pin}
 */
export function parsePin(pin) {
  const at = pin.indexOf("#");
  const path = at === -1 ? pin : pin.slice(0, at);
  const exportName = at === -1 ? null : pin.slice(at + 1);
  const area = path.endsWith("/");
  const segments = (area ? path.slice(0, -1) : path).split("/");
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path) || segments.some((s) => s === "" || s === "." || s === "..") || exportName === "" || exportName?.includes("#") || (area && exportName !== null)) {
    throw new PinError(`"${pin}" isn't a pin: name a file from the repo's root, with forward slashes, and then, for one export or key, #name; or a folder, ending in /.`);
  }
  return { path, exportName, area };
}

/** A test file: `*.test.*`. */
const TEST_FILE = /(^|\/)[^/]+\.test\.[^/]+$/;

/**
 * An area as `doc` pins it: its folder, less each deeper folder another doc pins as an area. So a file is in the
 * area of the deepest doc whose area holds it, and a change there flags that doc alone. A doc's own areas never
 * leave each other out.
 * @param {string} doc
 * @param {string} path  the area's folder, ending in `/`
 * @param {readonly DocPins[]} docs  every doc's pins, as the view holding them has them
 * @returns {Area}
 */
export function areaOf(doc, path, docs) {
  const deeper = docs
    .filter((d) => d.doc !== doc)
    .flatMap((d) => [...d.pins.keys()].map(parsePin))
    .filter((p) => p.area && p.path !== path && p.path.startsWith(path))
    .map((p) => p.path);
  return { path, without: [...new Set(deeper)].sort() };
}

/**
 * Whether an area covers a file: one under its folder, outside the deeper folders it leaves out, that isn't a test,
 * a pins file, a doc or one the config excludes (AREA_EXCLUDES). So editing or confirming a doc never changes an area it pins, and a test change flags no doc.
 * @param {Area} area
 * @param {string} file  from the repo's root
 * @param {ReadonlySet<string>} docs  every doc, as the view holding the file has them: each file with a pins file beside it
 */
export const covers = (area, file, docs) =>
  file.startsWith(area.path) && !area.without.some((w) => file.startsWith(w)) && !TEST_FILE.test(file) && !file.endsWith(PINS_SUFFIX) && !docs.has(file) && !AREA_EXCLUDES.some((pattern) => pattern.test(file));

/**
 * An area's files as its hash reads them: a line for each, `<blob> <path>`, in path order.
 * @param {readonly FileBlob[]} files
 */
export const areaText = (files) =>
  [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.blob} ${f.path}\n`)
    .join("");

/**
 * A doc's pins, as its pins file records them: each pin, and the hash it was last confirmed at.
 * @param {string} text  the pins file
 * @param {string} pinsFile  its path, for errors
 * @returns {Map<string, string>}
 */
export function parsePins(text, pinsFile) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // A merge's or a `git stash pop`'s conflict markers, `<<<<<<<` and `>>>>>>>` at a line's start.
    if (/^(<{7}|>{7})( |$)/m.test(text)) {
      throw new PinError(`${pinsFile} has merge conflict markers: resolve them, keeping every pin either side names (${CONFIRM_COMMAND} rewrites the hashes), then confirm again.`);
    }
    throw new PinError(`${pinsFile} isn't JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PinError(`${pinsFile} must be one object, from each pin to the hash it was confirmed at.`);
  }
  const pins = new Map();
  for (const [pin, hash] of Object.entries(parsed)) {
    parsePin(pin);
    if (typeof hash !== "string" || !(hash === "" || /^[0-9a-f]{40}$/.test(hash))) {
      throw new PinError(`${pinsFile}: "${pin}" holds ${JSON.stringify(hash)}; a pin holds the hash ${CONFIRM_COMMAND} records, or "" until it does.`);
    }
    pins.set(pin, hash);
  }
  return pins;
}

/** The text `pnpm docs:confirm` writes for a doc's pins. @param {Map<string, string>} pins */
export const formatPins = (pins) => `${JSON.stringify(Object.fromEntries(pins), null, 2)}\n`;

/**
 * Git's blob hash of a text, as `git hash-object --stdin` gives it.
 * @param {string} text
 */
export function blobHash(text) {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * @param {string} root
 * @param {readonly string[]} args
 * @param {string} [input]
 */
export const git = (root, args, input) =>
  execFileSync("git", args, { cwd: root, input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL" });

/** @param {string} output  a NUL-separated list, as `-z` prints one */
const zList = (output) => output.split("\0").filter(Boolean);

/** A path as a pathspec that matches it as written: a file, or a folder's files when it ends in `/`. @param {string} path */
const literal = (path) => `:(literal)${path}`;

/**
 * Each entry of a `-z` listing of `<info>\t<path>` entries, as `git ls-files -s` and `git ls-tree` print them: its
 * path, as git stores it, and its object id, the `at`th field of its info. With `-z` both leave the path unquoted;
 * `git ls-tree --format`'s `%(path)` doesn't, quoting a path with a non-ASCII character, a `"` or a `\` even then, so
 * it isn't used.
 * @param {string} output
 * @param {number} at  1 for `git ls-files -s` (`<mode> <object> <stage>`), 2 for `git ls-tree` (`<mode> <type> <object>`)
 * @returns {FileBlob[]}
 */
const listed = (output, at) =>
  zList(output).flatMap((entry) => {
    const tab = entry.indexOf("\t");
    const blob = tab === -1 ? undefined : entry.slice(0, tab).split(" ")[at];
    return blob === undefined ? [] : [{ path: entry.slice(tab + 1), blob }];
  });

/**
 * Each object's text, read with one `git cat-file --batch`, or null for one git doesn't have.
 * @param {string} root
 * @param {readonly string[]} specs  each object, as git names one: `HEAD:<path>`, `:<path>`
 * @returns {Map<string, string | null>}
 */
export function catFiles(root, specs) {
  /** @type {Map<string, string | null>} */
  const texts = new Map(specs.map((spec) => [spec, null]));
  if (specs.length === 0) return texts;
  const out = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input: `${specs.join("\n")}\n`,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  let at = 0;
  for (const spec of specs) {
    const end = out.indexOf(10, at);
    // `<object> <type> <size>`, then the content and a newline; or `<object> missing`.
    const [, type, size] = out.subarray(at, end).toString("utf8").split(" ");
    at = end + 1;
    if (type === undefined || size === undefined) continue;
    if (type === "blob") texts.set(spec, out.subarray(at, at + Number(size)).toString("utf8"));
    at += Number(size) + 1;
  }
  return texts;
}

/** The working tree's root of the repository `dir` is in. @param {string} dir */
export const repoRoot = (dir) => git(dir, ["rev-parse", "--show-toplevel"]).trim();

/** @param {string} root @param {string} path */
const isFile = (root, path) => {
  const full = join(root, path);
  return existsSync(full) && statSync(full).isFile();
};

/**
 * Each file's blob hash as git would store the working tree's copy, or null for a file that isn't there.
 * @param {string} root
 * @param {string[]} paths
 * @returns {Map<string, string | null>}
 */
function hashWorkingFiles(root, paths) {
  /** @type {Map<string, string | null>} */
  const hashes = new Map(paths.map((p) => [p, null]));
  const present = paths.filter((p) => isFile(root, p));
  if (present.length === 0) return hashes;
  const out = git(root, ["hash-object", "--stdin-paths"], `${present.join("\n")}\n`).trim().split(/\r?\n/);
  present.forEach((p, i) => hashes.set(p, out[i] ?? null));
  return hashes;
}

/**
 * The repo as its working tree holds it, each file read as git would store it.
 * @param {string} root
 * @returns {Repo}
 */
export function workingTree(root) {
  /** @param {readonly string[]} paths */
  const readMany = (paths) => new Map(paths.map((p) => [p, isFile(root, p) ? readFileSync(join(root, p), "utf8") : null]));
  return {
    root,
    pinsFiles: () => [...new Set(zList(git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `*${PINS_SUFFIX}`])))].filter((p) => isFile(root, p)),
    read: (path) => readMany([path]).get(path) ?? null,
    readMany,
    fileHashes: (paths) => hashWorkingFiles(root, paths),
    // Each file under the folders that git tracks, as `git hash-object` stores its copy: an untracked one isn't in
    // an area until it is staged, and one the working tree has deleted isn't there.
    filesUnder: (folders) => {
      const paths = [...new Set(zList(git(root, ["ls-files", "-z", "--cached", "--", ...folders.map(literal)])))];
      const hashes = hashWorkingFiles(root, paths);
      return paths.flatMap((path) => {
        const blob = hashes.get(path);
        return blob ? [{ path, blob }] : [];
      });
    },
  };
}

/**
 * The repo as the commit being made will hold it: the index, which holds exactly what is staged, a partly staged
 * file as staged.
 * @param {string} root
 * @returns {Repo & { staged: Set<string> }}
 */
export function stagedCommit(root) {
  // Every path this commit touches: a deleted file, and the old path of a moved one, as well as the new paths
  // (`--no-renames` lists a move as a deletion and an addition).
  const staged = new Set(zList(git(root, ["diff", "--staged", "--no-renames", "--name-only", "-z"])));
  /** @param {readonly string[]} paths */
  const readMany = (paths) => {
    const texts = catFiles(root, paths.map((p) => `:${p}`));
    return new Map(paths.map((p) => [p, texts.get(`:${p}`) ?? null]));
  };
  return {
    root,
    staged,
    pinsFiles: () => [...new Set(zList(git(root, ["ls-files", "-z", "--", `*${PINS_SUFFIX}`])))],
    read: (path) => readMany([path]).get(path) ?? null,
    readMany,
    fileHashes: (paths) => {
      /** @type {Map<string, string | null>} */
      const hashes = new Map(paths.map((p) => [p, null]));
      if (paths.length > 0) for (const f of listed(git(root, ["ls-files", "-s", "-z", "--", ...paths.map(literal)]), 1)) hashes.set(f.path, f.blob);
      return hashes;
    },
    filesUnder: (folders) => listed(git(root, ["ls-files", "-s", "-z", "--", ...folders.map(literal)]), 1),
  };
}

/**
 * The repo as one commit holds it; a revision that names no commit holds nothing.
 * @param {string} root
 * @param {string} rev
 * @returns {Repo}
 */
export function commitAt(root, rev) {
  /** @param {readonly string[]} args */
  const tryGit = (args) => {
    try {
      return git(root, args);
    } catch {
      return null;
    }
  };
  return {
    root,
    pinsFiles: () => zList(tryGit(["ls-tree", "-r", "--name-only", "-z", rev]) ?? "").filter((p) => p.endsWith(PINS_SUFFIX)),
    read: (path) => tryGit(["cat-file", "blob", `${rev}:${path}`]),
    readMany: (paths) => {
      const texts = catFiles(root, paths.map((p) => `${rev}:${p}`));
      return new Map(paths.map((p) => [p, texts.get(`${rev}:${p}`) ?? null]));
    },
    fileHashes: (paths) => {
      /** @type {Map<string, string | null>} */
      const hashes = new Map(paths.map((p) => [p, null]));
      if (paths.length === 0) return hashes;
      // A path the commit holds as a tree or a submodule isn't a file.
      const files = zList(tryGit(["ls-tree", "-z", rev, "--", ...paths.map(literal)]) ?? "").filter((entry) => entry.split(" ")[1] === "blob");
      for (const f of listed(files.join("\0"), 2)) hashes.set(f.path, f.blob);
      return hashes;
    },
    filesUnder: (folders) => listed(tryGit(["ls-tree", "-r", "-z", rev, "--", ...folders.map(literal)]) ?? "", 2),
  };
}

/** The repo as its last commit, HEAD, holds it; with no commit yet, it holds nothing. @param {string} root */
export const headCommit = (root) => commitAt(root, "HEAD");

/** The commit a merge in progress brings in (MERGE_HEAD), or null when no merge is in progress. @param {string} root */
export function mergeHead(root) {
  try {
    return git(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Every doc's pins the repo holds.
 * @param {Repo} repo
 * @returns {DocPins[]}
 */
export function docsPins(repo) {
  const pinsFiles = repo.pinsFiles();
  const texts = repo.readMany(pinsFiles);
  return pinsFiles.map((pinsFile) => {
    const text = texts.get(pinsFile) ?? null;
    if (text === null) throw new PinError(`${pinsFile} can't be read.`);
    return { doc: docOf(pinsFile), pinsFile, pins: parsePins(text, pinsFile) };
  });
}

/**
 * Every doc's pins the repo holds, and each pins file that can't be read as pins, with the paths it seems to name:
 * its keys' files when it is a JSON object, else none.
 * @param {Repo} repo
 * @returns {{ docs: DocPins[], broken: { pinsFile: string, error: string, paths: string[] }[] }}
 */
export function readDocsPins(repo) {
  /** @type {DocPins[]} */
  const docs = [];
  /** @type {{ pinsFile: string, error: string, paths: string[] }[]} */
  const broken = [];
  const pinsFiles = repo.pinsFiles();
  const texts = repo.readMany(pinsFiles);
  for (const pinsFile of pinsFiles) {
    const text = texts.get(pinsFile) ?? null;
    try {
      if (text === null) throw new PinError(`${pinsFile} can't be read.`);
      docs.push({ doc: docOf(pinsFile), pinsFile, pins: parsePins(text, pinsFile) });
    } catch (err) {
      if (!(err instanceof PinError)) throw err;
      /** @type {string[]} */
      let paths = [];
      try {
        const parsed = JSON.parse(text ?? "");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) paths = Object.keys(parsed).map((pin) => pin.split("#")[0] ?? pin);
      } catch {
        // Not JSON at all: it names nothing anyone can tell.
      }
      broken.push({ pinsFile, error: err.message, paths });
    }
  }
  return { docs, broken };
}

/**
 * The pins a staged change touches, among the files one run is handed: each handed file's pins as a pinned source,
 * each area covering a handed file, and a handed pins file's pins on sources outside the staged change, with each
 * other doc's area holding an area it names, which it may now leave out (areaOf). The commit check hands it every
 * staged file as both `handed` and `staged`.
 * @param {readonly DocPins[]} docs  every doc's pins, as the change holds them
 * @param {ReadonlySet<string>} handed
 * @param {ReadonlySet<string>} staged
 * @returns {DocPins[]}
 */
export function touchedPins(docs, handed, staged) {
  const docNames = new Set(docs.map((d) => d.doc));
  /** @param {Area} area @param {ReadonlySet<string>} files */
  const covering = (area, files) => [...files].some((f) => covers(area, f, docNames));
  // The areas each handed pins file names, by its doc.
  const handedAreas = docs.filter((d) => handed.has(d.pinsFile)).flatMap((d) => [...d.pins.keys()].map((pin) => ({ doc: d.doc, ...parsePin(pin) })).filter((p) => p.area));
  return docs
    .map((d) => ({
      ...d,
      pins: new Map(
        [...d.pins].filter(([pin]) => {
          const { path, area } = parsePin(pin);
          if (!area) return handed.has(path) || (handed.has(d.pinsFile) && !staged.has(path));
          const scoped = areaOf(d.doc, path, docs);
          const byPinsFile = handed.has(d.pinsFile) || handedAreas.some((h) => h.doc !== d.doc && h.path !== path && h.path.startsWith(path));
          return covering(scoped, handed) || (byPinsFile && !covering(scoped, staged));
        }),
      ),
    }))
    .filter((d) => d.pins.size > 0);
}

/** A pin's state in one view of the repo, as one string: its hash, or why it has none. @param {PinState | undefined} state */
const stateOf = (state) => (state === undefined ? "none" : "hash" in state ? state.hash : `problem: ${state.problem}`);

/**
 * Stale pins, split by the bases they're measured from: those changed since every base, whose source's hash or
 * recorded hash differs from each base's, and those already stale at some base, which the change left as that base
 * has them. A change answers only for the first; with no base, for all. A commit is measured from HEAD
 * (./check-staged.mjs), a branch from where it left each integration line (integrationBases), each base on its own,
 * whatever the lines' ancestry.
 * @param {readonly StalePin[]} stale
 * @param {readonly DocPins[]} docs  every doc's pins, as the change holds them
 * @param {Repo} repo  the change
 * @param {readonly Repo[]} bases
 * @returns {Promise<{ changed: StalePin[], already: StalePin[] }>}
 */
export async function splitByBases(stale, docs, repo, bases) {
  if (stale.length === 0 || bases.length === 0) return { changed: [...stale], already: [] };
  const recordedNow = new Map(docs.map((d) => [d.doc, d.pins]));
  const now = await currentHashes(stale, repo, docs);
  /** @type {Set<StalePin>} */
  const already = new Set();
  for (const base of bases) {
    const docsAtBase = readDocsPins(base).docs;
    const recordedAtBase = new Map(docsAtBase.map((d) => [d.doc, d.pins]));
    const atBase = await currentHashes(stale, base, docsAtBase);
    for (const s of stale) {
      if (stateOf(atBase.get(s.doc)?.get(s.pin)) === stateOf(now.get(s.doc)?.get(s.pin)) && recordedAtBase.get(s.doc)?.get(s.pin) === recordedNow.get(s.doc)?.get(s.pin)) {
        already.add(s);
      }
    }
  }
  return { changed: stale.filter((s) => !already.has(s)), already: stale.filter((s) => already.has(s)) };
}

/**
 * Where the branch left each integration line: its merge base with every line the local refs have, each on its own.
 * A line the remote doesn't have is skipped. The refs are as this clone last fetched them, so a stale one measures
 * from an older base and blames more, never less (FETCH_HINT).
 * @param {string} root
 * @param {readonly string[]} [lines]
 * @returns {{ rev: string, line: string }[]}
 */
export function integrationBases(root, lines = INTEGRATION_LINES) {
  return lines.flatMap((line) => {
    try {
      const rev = git(root, ["merge-base", "HEAD", line]).trim();
      return rev ? [{ rev, line }] : [];
    } catch {
      return [];
    }
  });
}

/** What a refusal says when a refused pin may be stale upstream rather than made stale here. */
export const FETCH_HINT = `If a refused pin may already be stale on ${INTEGRATION_LINES.join(" or ")} rather than made stale here, this clone's copies of those lines may be behind: run \`git fetch origin\` and retry.`;

/**
 * Every stale pin HEAD holds, split by the bases (splitByBases): revisions, or none, when all of them count as
 * changed. It judges the checkout's HEAD, which is what an ordinary `git push` of the current branch sends, so
 * nothing the checkout hasn't committed, an edit or an untracked file, decides it.
 * @param {string} root
 * @param {readonly string[]} revs
 */
export async function staleSince(root, revs) {
  const repo = headCommit(root);
  const docs = docsPins(repo);
  return splitByBases(await stalePins(docs, repo, docs), docs, repo, revs.map((rev) => commitAt(root, rev)));
}

/** @type {Promise<typeof import("typescript")> | undefined} */
let typescript;
const loadTypeScript = () => (typescript ??= import("typescript").then((m) => m.default));

/** The script kind TypeScript parses each module extension as. */
const SCRIPT_KINDS = /** @type {const} */ ({ ".ts": "TS", ".mts": "TS", ".cts": "TS", ".tsx": "TSX", ".js": "JS", ".mjs": "JS", ".cjs": "JS", ".jsx": "JSX" });

/**
 * The names a top-level statement declares in its module's scope.
 * @param {typeof import("typescript")} ts
 * @param {import("typescript").Statement} statement
 * @returns {string[]}
 */
function declaredNames(ts, statement) {
  /** @param {import("typescript").BindingName} name @returns {string[]} */
  const bound = (name) => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : bound(e.name))));
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap((d) => bound(d.name));
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (!clause) return [];
    const named = clause.namedBindings;
    return [
      ...(clause.name ? [clause.name.text] : []),
      ...(named && ts.isNamespaceImport(named) ? [named.name.text] : []),
      ...(named && ts.isNamedImports(named) ? named.elements.map((e) => e.name.text) : []),
    ];
  }
  if (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement) ||
    ts.isModuleDeclaration(statement) ||
    ts.isImportEqualsDeclaration(statement)
  ) {
    return statement.name && ts.isIdentifier(statement.name) ? [statement.name.text] : [];
  }
  return [];
}

/**
 * The top-level statements that declare a module's export `name`, in source order, and every name the module
 * exports, for an error that names none of them.
 * @param {typeof import("typescript")} ts
 * @param {import("typescript").SourceFile} source
 * @param {string} name
 * @returns {{ statements: import("typescript").Statement[], exported: string[] }}
 */
function declarationsOf(ts, source, name) {
  /** @param {import("typescript").Statement} s @param {import("typescript").SyntaxKind} kind */
  const has = (s, kind) => ts.canHaveModifiers(s) && (ts.getModifiers(s) ?? []).some((m) => m.kind === kind);
  /** @param {string} local */
  const localDeclarations = (local) => {
    const declaring = source.statements.filter((t) => !ts.isExportDeclaration(t) && declaredNames(ts, t).includes(local));
    if (declaring.some((t) => ts.isImportDeclaration(t) || ts.isImportEqualsDeclaration(t))) {
      throw new PinError(`${source.fileName} re-exports ${name} from another module: pin it where it is declared.`);
    }
    return declaring;
  };
  /** @type {Set<import("typescript").Statement>} */
  const found = new Set();
  /** @type {string[]} */
  const exported = [];
  for (const s of source.statements) {
    if (ts.isExportAssignment(s) && !s.isExportEquals) {
      exported.push("default");
      if (name === "default") {
        found.add(s);
        if (ts.isIdentifier(s.expression)) localDeclarations(s.expression.text).forEach((t) => found.add(t));
      }
    } else if (ts.isExportDeclaration(s) && s.exportClause && ts.isNamedExports(s.exportClause)) {
      for (const element of s.exportClause.elements) {
        exported.push(element.name.text);
        if (element.name.text !== name) continue;
        if (s.moduleSpecifier) throw new PinError(`${source.fileName} re-exports ${name} from another module: pin it where it is declared.`);
        localDeclarations((element.propertyName ?? element.name).text).forEach((t) => found.add(t));
      }
    } else if (has(s, ts.SyntaxKind.ExportKeyword)) {
      const names = has(s, ts.SyntaxKind.DefaultKeyword) ? ["default"] : declaredNames(ts, s);
      exported.push(...names);
      if (names.includes(name)) found.add(s);
    }
  }
  return { statements: [...found].sort((a, b) => a.pos - b.pos), exported: [...new Set(exported)] };
}

/**
 * JSX text as JSX reads it: each line trimmed where it meets another, empty lines dropped, the rest joined by a
 * space (Babel's `cleanJSXElementLiteralChild`, which TypeScript's JSX emit follows).
 * @param {string} raw
 */
function jsxText(raw) {
  const lines = raw.split(/\r\n|\n|\r/);
  let lastNonEmpty = 0;
  lines.forEach((line, i) => {
    if (/[^ \t]/.test(line)) lastNonEmpty = i;
  });
  let text = "";
  lines.forEach((line, i) => {
    let trimmed = line.replace(/\t/g, " ");
    if (i !== 0) trimmed = trimmed.replace(/^[ ]+/, "");
    if (i !== lines.length - 1) trimmed = trimmed.replace(/[ ]+$/, "");
    if (trimmed) text += i === lastNonEmpty ? trimmed : `${trimmed} `;
  });
  return text;
}

/**
 * An export's declaration as its hash reads it: the tokens of every top-level statement that declares it, one space
 * apart.
 * @param {string} path  the module, from the repo's root
 * @param {string} text  its source
 * @param {string} name  the export's name; `default` for the default export
 * @returns {Promise<string>}
 */
export async function declarationText(path, text, name) {
  const kind = SCRIPT_KINDS[/** @type {keyof typeof SCRIPT_KINDS} */ (extname(path))];
  if (kind === undefined) throw new PinError(`${path} isn't a JavaScript, TypeScript or JSON file, so it names no exports or keys: pin the whole file.`);
  const ts = await loadTypeScript();
  const source = ts.createSourceFile(
    path,
    text.replace(/\r\n/g, "\n"),
    { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
    true,
    ts.ScriptKind[kind],
  );
  const { statements, exported } = declarationsOf(ts, source, name);
  if (statements.length === 0) {
    throw new PinError(`${path} has no export named ${name} (its exports: ${exported.join(", ") || "none"})`, { gone: true });
  }
  /** @type {string[]} */
  const tokens = [];
  /** @param {import("typescript").Node} node */
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.JsxText) {
      const words = jsxText(node.getText(source));
      if (words) tokens.push(words);
      return;
    }
    const children = node.getChildren(source);
    if (children.length === 0) {
      const token = node.getText(source);
      if (token) tokens.push(token);
      return;
    }
    children.forEach(visit);
  };
  statements.forEach(visit);
  return tokens.join(" ");
}

/**
 * A JSON file's top-level key as its hash reads it: its value as `JSON.stringify` writes it.
 * @param {string} path  the file, from the repo's root
 * @param {string} text  its source
 * @param {string} key
 * @returns {string}
 */
export function jsonKeyText(path, text, key) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new PinError(`${path} isn't JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PinError(`${path} isn't one JSON object, so it names no keys: pin the whole file.`);
  }
  if (!Object.hasOwn(parsed, key)) {
    throw new PinError(`${path} has no key named ${key} (its keys: ${Object.keys(parsed).join(", ") || "none"})`, { gone: true });
  }
  return JSON.stringify(/** @type {Record<string, unknown>} */ (parsed)[key]);
}

/**
 * Each doc's pins' hashes as `repo` holds their sources, by doc and then pin, or why one can't be hashed: its file,
 * export, key or area's files are gone, or it names something that can't be pinned. An area is hashed as its doc
 * pins it, less the deeper folders the other docs pin as areas (areaOf).
 * @param {readonly DocPin[]} pins
 * @param {Repo} repo
 * @param {readonly DocPins[]} docs  every doc's pins, as `repo` holds them
 * @returns {Promise<Map<string, Map<string, PinState>>>}
 */
export async function currentHashes(pins, repo, docs) {
  /** @type {Map<string, PinState>} */
  const bySource = new Map();
  const parsed = pins.map(({ doc, pin }) => ({ doc, pin, ...parsePin(pin) }));
  const files = parsed.filter((p) => p.exportName === null && !p.area);
  const hashes = repo.fileHashes([...new Set(files.map((p) => p.path))]);
  for (const { pin, path } of files) {
    const hash = hashes.get(path);
    bySource.set(pin, hash ? { hash } : { problem: `is gone: ${path} doesn't exist` });
  }
  /** @type {Map<string, Map<string, PinState>>} */
  const result = new Map();
  /** @param {string} doc @param {string} pin @param {PinState} state */
  const record = (doc, pin, state) => result.set(doc, (result.get(doc) ?? new Map()).set(pin, state));
  const areas = parsed.filter((p) => p.area);
  if (areas.length > 0) {
    const under = repo.filesUnder([...new Set(areas.map((p) => p.path))]);
    // A doc's pins file sits beside it, so a doc under an area has its pins file there too.
    const docNames = new Set(under.filter((f) => f.path.endsWith(PINS_SUFFIX)).map((f) => docOf(f.path)));
    for (const { doc, pin, path } of areas) {
      const covered = under.filter((f) => covers(areaOf(doc, path, docs), f.path, docNames));
      record(doc, pin, covered.length > 0 ? { hash: blobHash(areaText(covered)) } : { problem: `is gone: ${path} holds no file it covers` });
    }
  }
  const texts = repo.readMany([...new Set(parsed.filter((p) => p.exportName !== null).map((p) => p.path))]);
  for (const { pin, path, exportName } of parsed) {
    if (exportName === null || bySource.has(pin)) continue;
    const text = texts.get(path);
    if (text === null || text === undefined) {
      bySource.set(pin, { problem: `is gone: ${path} doesn't exist` });
      continue;
    }
    try {
      const tokens = extname(path) === ".json" ? jsonKeyText(path, text, exportName) : await declarationText(path, text, exportName);
      bySource.set(pin, { hash: blobHash(tokens) });
    } catch (err) {
      if (!(err instanceof PinError)) throw err;
      bySource.set(pin, { problem: err.gone ? `is gone: ${err.message}` : `can't be pinned: ${err.message}` });
    }
  }
  for (const { doc, pin, area } of parsed) if (!area) record(doc, pin, /** @type {PinState} */ (bySource.get(pin)));
  return result;
}

/**
 * Each pin among `docs` that doesn't match what `repo` holds: its source changed since the doc was last confirmed,
 * the pin was never confirmed, or its source is gone.
 * @param {readonly DocPins[]} docs  the docs whose pins are judged
 * @param {Repo} repo
 * @param {readonly DocPins[]} all  every doc's pins, as `repo` holds them, which decide what each area leaves out
 * @returns {Promise<StalePin[]>}
 */
export async function stalePins(docs, repo, all) {
  const current = await currentHashes(
    docs.flatMap((d) => [...d.pins.keys()].map((pin) => ({ doc: d.doc, pin }))),
    repo,
    all,
  );
  return docs.flatMap((d) =>
    [...d.pins].flatMap(([pin, recorded]) => {
      const now = current.get(d.doc)?.get(pin);
      if (now === undefined) return [];
      if ("problem" in now) return [{ doc: d.doc, pin, problem: now.problem }];
      if (now.hash === recorded) return [];
      return [{ doc: d.doc, pin, problem: recorded === "" ? "isn't confirmed yet" : "changed" }];
    }),
  );
}

/**
 * The changes a commit leaves out under each of its stale pins' sources, where they keep the pin from matching (its
 * hash in the working tree differs from the commit's), and whether its doc was confirmed with them: whether its
 * recorded hash is the working tree's, which `pnpm docs:confirm` hashes, so confirming again changes nothing. A doc
 * an area holds is never one of its changes, as it is never in the area.
 * @param {readonly StalePin[]} stale  pins stale as the commit holds them
 * @param {readonly DocPins[]} docs  every doc's pins as the commit holds them
 * @param {Repo} commit
 * @param {Repo} working
 * @param {readonly string[]} leftOut  each file whose working copy the commit doesn't hold
 * @returns {Promise<Map<StalePin, { files: string[], confirmed: boolean }>>}
 */
export async function confirmedWithout(stale, docs, commit, working, leftOut) {
  // Every doc either view has, as confirm names an area's untracked files (./confirm.mjs); and the working tree's
  // pins, which decide what each area confirm hashed leaves out.
  const { docs: workingDocs, broken } = readDocsPins(working);
  const docNames = new Set([...docs, ...workingDocs].map((d) => d.doc).concat(broken.map((b) => docOf(b.pinsFile))));
  const recorded = new Map(docs.map((d) => [d.doc, d.pins]));
  const under = stale.flatMap((s) => {
    const { path, area } = parsePin(s.pin);
    const files = [...new Set(leftOut)].filter((f) => (area ? covers(areaOf(s.doc, path, workingDocs), f, docNames) : f === path)).sort();
    return files.length > 0 ? [{ s, files }] : [];
  });
  /** @type {Map<StalePin, { files: string[], confirmed: boolean }>} */
  const result = new Map();
  if (under.length === 0) return result;
  const pins = under.map((u) => u.s);
  const [inWorking, inCommit] = await Promise.all([currentHashes(pins, working, workingDocs), currentHashes(pins, commit, docs)]);
  for (const { s, files } of under) {
    const now = inWorking.get(s.doc)?.get(s.pin);
    if (stateOf(now) === stateOf(inCommit.get(s.doc)?.get(s.pin))) continue;
    result.set(s, { files, confirmed: now !== undefined && "hash" in now && recorded.get(s.doc)?.get(s.pin) === now.hash });
  }
  return result;
}

/**
 * Each stale source, how it is stale, the docs that describe it and the changes the commit leaves out under it.
 * @param {readonly StalePin[]} stale
 * @param {ReadonlyMap<string, readonly string[]>} leftOut  by pin
 */
function staleSources(stale, leftOut) {
  /** @type {Map<string, StalePin[]>} */
  const bySource = new Map();
  for (const s of stale) bySource.set(`${s.pin} ${s.problem}`, [...(bySource.get(`${s.pin} ${s.problem}`) ?? []), s]);
  return [...bySource.values()].flatMap((pins) => {
    const { pin, problem } = /** @type {StalePin} */ (pins[0]);
    const files = leftOut.get(pin) ?? [];
    return [`  ${pin} ${problem}`, ...pins.map((p) => `    described by ${p.doc}`), ...(files.length > 0 ? [`    left out of this commit: ${files.join(", ")}`] : []), ""];
  });
}

/**
 * Stale pins as the commit check and the tree check (./check-tree.mjs) print them: each source, how it is stale and the docs that
 * describe it, then what clears it.
 * @param {readonly StalePin[]} stale
 * @param {ReadonlyMap<string, readonly string[]>} [leftOut]  by pin, the changes a commit leaves out under it
 */
export function describeStale(stale, leftOut = new Map()) {
  const docs = [...new Set(stale.map((s) => s.doc))];
  const gone = stale.some((s) => !["changed", "isn't confirmed yet"].includes(s.problem));
  const leaves = stale.some((s) => leftOut.has(s.pin));
  return [
    ...staleSources(stale, leftOut),
    "Reread each doc, and update it where it's now wrong. Then confirm it, which re-records its pins and stages them:",
    ...(gone ? [`(A pin whose source is gone is repointed or removed in the doc's ${PINS_SUFFIX} first.)`] : []),
    ...(leaves ? [`(${CONFIRM_COMMAND} reads the working tree, which holds the changes left out of this commit: stage them first, or this commit will be refused again, saying how to commit them separately.)`] : []),
    "",
    `  ${CONFIRM_COMMAND} ${docs.join(" ")}`,
    "",
    `How docs pin code: ${GUIDE}`,
  ].join("\n");
}

/**
 * Stale pins whose docs were confirmed with changes the commit leaves out (confirmedWithout), as the commit check
 * prints them: each source, its docs and those changes, then what clears it, which confirming again doesn't. To
 * commit the changes separately, each doc's pins file is first put back as HEAD has it, or out of the index where
 * HEAD has none: it holds hashes taken with the changes, so a stash holding it would conflict with the commit's own
 * when applied. Every worktree shares one stash stack, so the entry is named, found by its name and applied by its
 * SHA, never popped: the top of the stack may be another worktree's.
 * @param {readonly StalePin[]} stale
 * @param {ReadonlyMap<string, readonly string[]>} leftOut  by pin
 * @param {ReadonlySet<string>} atHead  the pins files HEAD holds
 */
export function describeConfirmedWithout(stale, leftOut, atHead) {
  const docs = [...new Set(stale.map((s) => s.doc))];
  const confirm = `  ${CONFIRM_COMMAND} ${docs.join(" ")}`;
  const entry = `docs:confirm ${docs.join(" ")}`;
  return [
    ...staleSources(stale, leftOut),
    `${CONFIRM_COMMAND} reads the working tree, which holds these changes, so confirming again changes nothing. Stage them with this commit. Or, to commit them separately:`,
    "",
    ...docs.map(pinsFileOf).map((p) => (atHead.has(p) ? `  git restore --source=HEAD --staged --worktree ${p}` : `  git restore --staged ${p}`)),
    `  git stash push --keep-index -m "${entry}"`,
    confirm,
    "  git commit",
    "  git stash list --format='%H %gd %gs'",
    `  git stash apply <the SHA of the "${entry}" entry>`,
    "  git stash drop <that entry's stash@{n}, listed again first>",
    confirm,
    "",
    "(The restore puts each doc's pins file back as HEAD has it, or out of the index where HEAD has none, so the stash leaves it out and the apply doesn't conflict. Every worktree shares one stash stack, so the entry is applied by its SHA, never popped. Add again any pin it drops.)",
    "",
    `How docs pin code: ${GUIDE}`,
  ].join("\n");
}
