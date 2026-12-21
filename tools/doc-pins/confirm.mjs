// `pnpm docs:confirm <doc>...`: confirm each doc against the code as the working tree holds it, which the commit
// holds once every change under its pins is staged. Run it once you have reread a flagged doc and fixed what was
// wrong in it; a doc that was still right stays as it is. It records each pin's current hash in the doc's pins file
// and stages that file, so the confirmation travels with the change that prompted it (./pins.mjs).
//
// It refuses a doc with no pins file or no pins, a pins file it can't read as pins (one with merge conflict markers
// included), and a pin whose source is gone, each in a line of its own.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { GIT_TIMEOUT_MS } from "./config.mjs";
import { areaOf, covers, currentHashes, docOf, formatPins, git, GUIDE, parsePin, parsePins, PinError, PINS_SUFFIX, pinsFileOf, readDocsPins, repoRoot, workingTree } from "./pins.mjs";

const root = repoRoot(process.cwd());
const repo = workingTree(root);
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error(`Name the docs to confirm: pnpm docs:confirm <doc>... (${GUIDE})`);
  process.exit(1);
}

/** @param {readonly string[]} gitArgs */
const gitList = (gitArgs) => git(root, gitArgs).split("\0").filter(Boolean);

/** A doc named on the command line, from the repo's root; its pins file names it too. @param {string} arg */
const docNamed = (arg) => {
  const path = relative(root, isAbsolute(arg) ? arg : join(process.cwd(), arg)).replace(/\\/g, "/");
  return path.endsWith(PINS_SUFFIX) ? path.slice(0, -PINS_SUFFIX.length) : path;
};

/** @type {string[]} */
const refusals = [];
/** @type {{ doc: string, pinsFile: string, pins: Map<string, string> }[]} */
const docs = [];
for (const doc of [...new Set(args.map(docNamed))]) {
  const pinsFile = pinsFileOf(doc);
  const text = repo.read(pinsFile);
  if (repo.read(doc) === null) refusals.push(`${doc} doesn't exist.`);
  else if (text === null) refusals.push(`${doc} has no pins: write ${pinsFile}, naming each source it describes, then confirm it.`);
  else {
    try {
      const pins = parsePins(text, pinsFile);
      if (pins.size === 0) refusals.push(`${pinsFile} names no pins: name each source ${doc} describes, then confirm it.`);
      docs.push({ doc, pinsFile, pins });
    } catch (err) {
      // A pins file that can't be read as pins: the error says why, and what to do.
      if (!(err instanceof PinError)) throw err;
      refusals.push(err.message);
    }
  }
}
if (refusals.length > 0) {
  console.error([...refusals, "", `Nothing was confirmed. ${GUIDE}`].join("\n"));
  process.exit(1);
}

// Every doc's pins the working tree holds, which decide what each pinned area leaves out (areaOf).
const { docs: allDocs, broken } = readDocsPins(repo);
const current = await currentHashes(
  docs.flatMap((d) => [...d.pins.keys()].map((pin) => ({ doc: d.doc, pin }))),
  repo,
  allDocs,
);
for (const { doc, pinsFile, pins } of docs) {
  for (const pin of pins.keys()) {
    const now = current.get(doc)?.get(pin);
    if (now && "problem" in now) refusals.push(`${pinsFile}: ${pin} ${now.problem}. Repoint the pin, or remove it.`);
  }
}
if (refusals.length > 0) {
  console.error([...refusals, "", `Nothing was confirmed. ${GUIDE}`].join("\n"));
  process.exit(1);
}

for (const { doc, pinsFile, pins } of docs) {
  const confirmed = new Map([...pins.keys()].map((pin) => [pin, /** @type {{ hash: string }} */ (current.get(doc)?.get(pin)).hash]));
  const moved = [...confirmed].filter(([pin, hash]) => pins.get(pin) !== hash).map(([pin]) => pin);
  writeFileSync(join(root, pinsFile), formatPins(confirmed));
  execFileSync("git", ["add", "--", pinsFile], { cwd: root, stdio: "inherit", timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL" });
  console.log(moved.length === 0 ? `${doc}: its ${pins.size} pins already match.` : `${doc}: confirmed ${moved.join(", ")}.`);
  console.log(`  ${pinsFile} is staged.`);
}

// A pinned file with unstaged changes, or one a pinned area covers, was hashed as the working tree holds it, so the
// commit must hold it too; a commit that leaves it out is refused, naming it (./check-staged.mjs). A file an area
// would cover that git doesn't track is outside it until staged.
const pinnedPaths = [...new Set(docs.flatMap((d) => [...d.pins.keys()]).map((pin) => parsePin(pin).path))];
const areas = docs.flatMap((d) => [...d.pins.keys()].filter((pin) => parsePin(pin).area).map((pin) => areaOf(d.doc, pin, allDocs)));
const docNames = new Set([...allDocs.map((d) => d.doc), ...broken.map((b) => docOf(b.pinsFile))]);
/** A pinned file, or a file a pinned area covers. @param {string} file */
const pinnedFile = (file) => pinnedPaths.includes(file) || areas.some((area) => covers(area, file, docNames));
const literal = pinnedPaths.map((p) => `:(literal)${p}`);
const untracked = gitList(["ls-files", "--others", "--exclude-standard", "-z", "--", ...literal]);
const untrackedPinned = untracked.filter((p) => pinnedPaths.includes(p));
const unstaged = [...gitList(["diff", "--name-only", "-z", "--", ...literal]), ...untrackedPinned].filter(pinnedFile);
if (unstaged.length > 0) {
  console.log(`These pinned files have unstaged changes, which the hashes include, so stage them with the commit: ${unstaged.join(", ")}`);
}
const outsideAreas = untracked.filter((p) => !pinnedPaths.includes(p) && areas.some((area) => covers(area, p, docNames)));
if (outsideAreas.length > 0) {
  console.log(`git doesn't track these files in pinned areas, so the hashes leave them out; to commit them, stage them and confirm again: ${outsideAreas.join(", ")}`);
}
