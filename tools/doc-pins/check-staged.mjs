// The commit check, run by hand before a commit (this repository installs no git hook): refuse a commit that changes pinned code, or a doc's pins, and
// leaves the doc unconfirmed against it (./pins.mjs).
//
// It reads the repo as the commit will hold it (stagedCommit): the index, so a partly staged file counts as staged.
// It judges the pins the staged files touch (touchedPins); in a merge's commit, every pin.
//
// It blames only this commit. A touched pin that doesn't match its recorded hash is refused when this commit changed
// it: its source's hash, or its recorded hash, differs from that of HEAD, of the commit a merge brings in, and of
// where the branch left each integration line. A pin already stale at one of those that the commit leaves as it has
// it passes, noted; whoever merges the line answers for it (tools/doc-pins/README.md).
//
// `pnpm docs:confirm` hashes the working tree, so a commit that leaves out changes the doc was confirmed with is
// refused however often it is confirmed. Such a refusal names the changes it leaves out (confirmedWithout), and says
// to stage them, or how to commit them separately (describeConfirmedWithout), not to confirm again.
//
// A deleted file, and the old path of a moved one, count as staged: a pin on it is gone, an area it was in changes.
import {
  commitAt,
  confirmedWithout,
  describeConfirmedWithout,
  describeStale,
  FETCH_HINT,
  git,
  GUIDE,
  headCommit,
  integrationBases,
  mergeHead,
  pinsFileOf,
  readDocsPins,
  repoRoot,
  splitByBases,
  stagedCommit,
  stalePins,
  touchedPins,
  workingTree,
} from "./pins.mjs";
import { CONFIRM_COMMAND } from "./config.mjs";

const root = repoRoot(process.cwd());
const merging = mergeHead(root);
const repo = stagedCommit(root);
const { docs, broken } = readDocsPins(repo);
// A pins file this commit stages has to be readable; one it doesn't stage is the tree check's to fail on (./check-tree.mjs).
const unreadable = broken.filter((b) => repo.staged.has(b.pinsFile));
if (unreadable.length > 0) {
  console.error(["[doc-pins] This commit stages pins files that can't be read as pins:", "", ...unreadable.map((b) => `  ${b.error}`)].join("\n"));
  process.exit(1);
}
const touched = merging === null ? touchedPins(docs, repo.staged, repo.staged) : docs;

// The bases this commit is measured from: HEAD; in a merge, the commit it merges in; and where the branch left each
// integration line.
const bases = [headCommit(root), ...(merging ? [commitAt(root, merging)] : []), ...integrationBases(root).map((b) => commitAt(root, b.rev))];
const { changed, already } = await splitByBases(await stalePins(touched, repo, docs), docs, repo, bases);
if (already.length > 0) {
  console.log(`[doc-pins] Already stale before this commit, so not this commit's to answer for:\n\n${describeStale(already)}\n`);
}
if (changed.length > 0) {
  // The changes this commit leaves out: each file whose working copy differs from the index, a partly staged one
  // included.
  const unstaged = git(root, ["diff", "--name-only", "-z"]).split("\0").filter(Boolean);
  const leftOut = await confirmedWithout(changed, docs, repo, workingTree(root), unstaged);
  const confirmed = changed.filter((s) => leftOut.get(s)?.confirmed);
  const unconfirmed = changed.filter((s) => !leftOut.get(s)?.confirmed);
  const files = new Map([...leftOut].map(([s, l]) => [s.pin, l.files]));
  const pinsFiles = [...new Set(confirmed.map((s) => pinsFileOf(s.doc)))];
  const atHead = new Set([...headCommit(root).fileHashes(pinsFiles)].flatMap(([p, hash]) => (hash ? [p] : [])));
  console.error(
    [
      ...(unconfirmed.length > 0 ? [`[doc-pins] This commit changes code that docs describe, and they haven't been confirmed against it:\n\n${describeStale(unconfirmed, files)}`] : []),
      ...(confirmed.length > 0 ? [`[doc-pins] These docs were confirmed against changes this commit leaves out, so they don't match what it holds:\n\n${describeConfirmedWithout(confirmed, files, atHead)}`] : []),
      ...(merging ? [`This commit is a merge: reread each doc against the merged code and confirm it with \`${CONFIRM_COMMAND} <doc>\` (${GUIDE}).`] : []),
      FETCH_HINT,
    ].join("\n\n"),
  );
  process.exit(1);
}
