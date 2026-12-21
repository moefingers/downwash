// The settings of this repository's doc pins, and the only file that names it. Copying tools/doc-pins/ to another
// repository takes editing this file alone.

/** Where the checks and `pnpm docs:confirm` point a reader. */
export const GUIDE = "tools/doc-pins/README.md";

/** The command that records a doc's hashes (package.json's scripts). */
export const CONFIRM_COMMAND = "pnpm docs:confirm";

/** The command that judges every pin at HEAD; test/doc-pins.test.ts runs it. */
export const CHECK_COMMAND = "node tools/doc-pins/check-tree.mjs";

/** The branches this repository merges into, as the remote names them. A branch is judged from where it left each. */
export const INTEGRATION_LINES = ["origin/shepherd"];

/**
 * Files an area never covers, beside tests, pins files and docs: patterns on a path from the repo's root. Build
 * configuration the package doesn't ship states nothing a doc describes.
 * @type {readonly RegExp[]}
 */
export const AREA_EXCLUDES = [/(^|\/)tsconfig[^/]*\.json$/];

/** The longest a git child may run before it is killed, in milliseconds. */
export const GIT_TIMEOUT_MS = 120_000;
