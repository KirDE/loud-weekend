import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

// core.autocrlf=true is what Git for Windows sets up by default; Git applies it on every platform.
function git(args, input = "") {
  return execFileSync("git", ["-c", "core.autocrlf=true", ...args], {
    cwd: root,
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

test("a fresh checkout with automatic CRLF conversion keeps the committed bytes of every file", () => {
  const checkout = mkdtempSync(path.join(os.tmpdir(), "lw-line-endings-"));
  try {
    git(["checkout-index", "--all", `--prefix=${checkout}/`]);
    const entries = git(["ls-files", "--stage", "-z"]).split("\0").slice(0, -1);
    assert.ok(entries.length > 0);
    const files = entries.map((entry) => entry.slice(entry.indexOf("\t") + 1));
    const checkedOut = git(
      ["hash-object", "--no-filters", "--stdin-paths"],
      files.map((file) => `${checkout}/${file}\n`).join(""),
    ).split("\n");
    const changed = files.filter((_, index) => entries[index].split(" ")[1] !== checkedOut[index]);
    assert.deepEqual(changed, []);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a newly recorded official page is stored with its original line endings", () => {
  const page = "<p>one</p>\r\n<p>two</p>\n";
  const file = "tests/fixtures/official-markup/new-page.html";
  assert.equal(
    git(["hash-object", "--stdin", `--path=${file}`], page),
    git(["hash-object", "--stdin", "--no-filters"], page),
  );
});
