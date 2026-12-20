// A doc names the code it describes in a pins file, and goes stale when that code changes until someone rereads and
// confirms it (tools/doc-pins/README.md). The first test holds this repo's own docs to that, at HEAD; the second proves
// the check fails on a change, in a repo of its own.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tool = (name: string) => join(repo, "tools", "doc-pins", name);

function run(cwd: string, command: string, ...args: string[]): { status: number | null; output: string } {
  const child = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL" });
  return { status: child.status, output: `${child.stdout}${child.stderr}` };
}

test("the skill pins the sources it states, and every pin matches the code at HEAD", () => {
  const pins = JSON.parse(readFileSync(join(repo, "skills/downwash/SKILL.md.pins.json"), "utf8")) as Record<string, string>;
  assert.deepEqual(
    Object.keys(pins),
    [
      "README.md",
      "css/",
      "package.json#exports",
      "src/check/",
      "src/cli.ts",
      "src/css/color.ts#parseColor",
      "src/css/sheet.ts#readTokens",
      "src/migrate/config.ts#MigrateConfig",
      "src/migrate/names.ts#namingRequest",
      "src/migrate/names.ts#reuseNames",
    ],
    "skills/downwash/SKILL.md.pins.json names each source the skill states: restore the missing pin, or change this list with it",
  );
  const check = run(repo, process.execPath, tool("check-tree.mjs"));
  assert.equal(check.status, 0, `A doc is stale at HEAD: reread each doc named below, fix what is wrong, run \`pnpm docs:confirm <doc>\`, and commit its pins file.\n\n${check.output}`);
  assert.match(check.output, /Every pin matches\./);
});

test("a change to a pinned source fails the check until the doc is confirmed, and a change to anything else doesn't", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "downwash-doc-pins-")));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const git = (...args: string[]) => {
    const result = run(dir, "git", ...args);
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.output}`);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=downwash", "-c", "user.email=downwash@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "change");
  };
  const check = () => run(dir, process.execPath, tool("check-tree.mjs"));
  const confirm = () => run(dir, process.execPath, tool("confirm.mjs"), "GUIDE.md");
  try {
    git("init", "-q");
    write("GUIDE.md", "The gap is 1rem.\n");
    write("GUIDE.md.pins.json", '{ "css/": "", "package.json#exports": "", "src/gap.ts#gap": "" }\n');
    write("css/gap.css", ":root { --gap: 1rem; }\n");
    write("src/gap.ts", "export const gap = 1;\nexport const other = 1;\n");
    write("package.json", '{ "version": "1.0.0", "exports": { "./gap.css": "./css/gap.css" } }\n');
    commit();
    assert.equal(check().status, 1, "a pin nobody has confirmed fails");

    const confirmed = confirm();
    assert.equal(confirmed.status, 0, confirmed.output);
    commit();
    assert.equal(check().status, 0, check().output);

    write("package.json", '{ "version": "1.0.1", "exports": { "./gap.css": "./css/gap.css" } }\n');
    write("src/gap.ts", "// The gap.\nexport const gap = 1;\nexport const other = 2;\n");
    commit();
    assert.equal(check().status, 0, `another key, another export or a comment flags nothing:\n${check().output}`);

    const changes: [pin: string, path: string, text: string][] = [
      ["css/", "css/gap.css", ":root { --gap: 2rem; }\n"],
      ["css/", "css/new.css", ":root { --new: 1; }\n"],
      ["package.json#exports", "package.json", '{ "version": "1.0.1", "exports": { "./new.css": "./css/new.css" } }\n'],
      ["src/gap.ts#gap", "src/gap.ts", "export const gap = 2;\nexport const other = 2;\n"],
    ];
    for (const [pin, path, text] of changes) {
      write(path, text);
      commit();
      const stale = check();
      assert.equal(stale.status, 1, `a change to ${path} fails the check`);
      assert.ok(stale.output.includes(pin) && stale.output.includes("GUIDE.md"), `the failure names ${pin} and GUIDE.md:\n${stale.output}`);
      assert.equal(confirm().status, 0);
      commit();
      assert.equal(check().status, 0, `confirming clears ${path}:\n${check().output}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
