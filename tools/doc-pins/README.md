# Docs pin the code they describe

A doc that states what code does names that code in a pins file. A change to that code makes the doc stale, and
`pnpm test` fails, until someone rereads the doc and confirms it. `skills/downwash/SKILL.md` is pinned this way. None of
this ships: `package.json`'s `files` leaves out `tools/` and the pins files.

## A pin

- **Where:** `<doc>.pins.json` beside the doc. Each key is a pin, from the repo's root; each value is the hash it was last
  confirmed at. People write the keys, and `""` for a new one; `pnpm docs:confirm` writes the values.
- **What:**
  - a whole file (`src/cli.ts`);
  - one named export of a JavaScript or TypeScript module (`src/check/scopes.ts#scopesCheck`; `#default` for a default
    export);
  - one top-level key of a JSON file (`package.json#exports`);
  - an area: a folder, ending in `/` (`css/`).

  Pin the narrowest source that decides what the doc states. A re-export is refused: pin the module that declares it.
- **An area** covers every file under its folder that git tracks, except tests (`*.test.*`), pins files, docs with a pins
  file, and the files `config.mjs` excludes. It leaves out each deeper folder another doc pins as an area.
- **The hash** is git's blob hash, the same on every machine whatever its line endings:
  - a file's is of the file as git stores it;
  - an export's is of its declaration's tokens, so comments and whitespace don't count. It doesn't cover the helpers the
    declaration calls: pin those too, or the file;
  - a JSON key's is of its value, so the other keys don't count;
  - an area's is of each covered file's hash and path.

## What flags a doc

- **The tests:** `test/doc-pins.test.ts` runs `node tools/doc-pins/check-tree.mjs`, which judges every pin at HEAD and
  names each stale doc. It reads what is committed, never an uncommitted edit. `--branch` judges only what changed since
  the branch left `origin/shepherd`, and `--since <rev>` since a revision you name.
- **Before a commit, by hand:** `node tools/doc-pins/check-staged.mjs` judges what the commit will hold. This repository
  installs no git hook.

## Clearing it

1. Reread the doc against the change, and fix what is now wrong in it. A doc that is still right stays as it is.
2. Run `pnpm docs:confirm <doc>`. It records each pin's hash as the working tree holds it, and stages the pins file.
3. Commit the pins file with the change it confirms.

Two branches that confirm the same doc conflict in its pins file. Resolve the file to either side, reread the doc against
the merged code, and confirm it again.
