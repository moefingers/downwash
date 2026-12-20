// `node tools/doc-pins/check-tree.mjs [--branch | --since <rev>]`: judge every doc's pins as the checkout's HEAD holds them, which is
// what an ordinary `git push` of the current branch sends; never an edit or an untracked file the checkout hasn't
// committed (staleSince). The commit check judges what a commit will hold (./check-staged.mjs).
//
// With no base it refuses every stale pin: the check of a merged line, and of CI. With a base it refuses only the
// pins changed since it and notes the ones already stale there: `--branch` measures from where the branch left each
// integration line (integrationBases), and `--since <rev>` from a revision you name.
import { CHECK_COMMAND } from "./config.mjs";
import { describeStale, FETCH_HINT, GUIDE, integrationBases, repoRoot, staleSince } from "./pins.mjs";

const args = process.argv.slice(2);
const root = repoRoot(process.cwd());
const usage = () => {
  console.error(`Usage: ${CHECK_COMMAND} [--branch | --since <rev>] (${GUIDE})`);
  process.exit(2);
};
/** @type {string[]} */
let bases = [];
const branch = args.length === 1 && args[0] === "--branch";
if (branch) bases = integrationBases(root).map((b) => b.rev);
else if (args.length === 2 && args[0] === "--since" && args[1]) bases = [args[1]];
else if (args.length > 0) usage();
const named = bases.join(", ");

const { changed, already } = await staleSince(root, bases);
if (already.length > 0) {
  console.log(`[doc-pins] Already stale at ${named}, so not this change's to answer for:\n\n${describeStale(already)}\n`);
}
if (changed.length > 0) {
  console.error(`[doc-pins] ${bases.length === 0 ? "These docs' pins don't match the code" : `Changed since ${named}, and not confirmed against it`}:\n\n${describeStale(changed)}${branch ? `\n\n${FETCH_HINT}` : ""}`);
  process.exit(1);
}
console.log(`[doc-pins] ${changed.length + already.length === 0 ? "Every pin matches." : "Nothing this change answers for is stale."}`);
