// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// Every command's stderr loses paths that look like the host's and JS
// stack frames. The shorter text keeps its own byte count, so the script
// goes on.

import { describe, expect, test } from "bun:test";
import { Bash } from "just-bash";

const LOG = "TypeError: x\n    at run (/app/main.js:10:5)\nnext\n";

async function sh(script: string) {
  const bash = new Bash({
    files: { "/w/app.log": LOG, "/w/show.sh": "tail app.log >&2\n" },
    cwd: "/w",
  });
  const { stdout, stderr, exitCode } = await bash.exec(script);
  return { stdout, stderr, exitCode };
}

describe("a scrubbed stderr", () => {
  test("a missing /workspace leaves the script running", async () => {
    expect(
      await sh("echo saved > keep; find /workspace -name '*.md'; cat keep"),
    ).toEqual({
      stdout: "saved\n",
      stderr: "find: '<path>': No such file or directory\n",
      exitCode: 0,
    });
  });

  test.each([
    ["find /workspace -name x 2>/dev/null; echo $?", "1\n"],
    ["bash -c 'cd /workspace && ls' 2>/dev/null; echo $?", "1\n"],
    [
      "x=$(bash -c 'cd /workspace' 2>&1); echo \"$x\"",
      "bash: cd: <path>: No such file or directory\n",
    ],
    [
      "ls /workspace/a |& cat; (ls /workspace/b) 2>&1",
      "ls: <path>: No such file or directory\n".repeat(2),
    ],
    [
      "echo b | xargs ls /workspace/a 2>&1; echo $?",
      "ls: <path>: No such file or directory\n" +
        "ls: b: No such file or directory\n123\n",
    ],
    // a root shorter than its replacement grows the text
    ["ls /nix 2>&1", "ls: <path>: No such file or directory\n"],
  ])("%s", async (script, stdout) => {
    expect(await sh(script)).toMatchObject({ stdout, stderr: "" });
  });

  test("a folder of a host root's name keeps its path", async () => {
    expect(
      await sh("ls /w/private/x /w/a-b/home/bob /w/é/Users/y '/private/z'"),
    ).toMatchObject({
      stderr: ["/w/private/x", "/w/a-b/home/bob", "/w/é/Users/y", "<path>"]
        .map((path) => `ls: ${path}: No such file or directory\n`)
        .join(""),
    });
  });

  test("a host path after a shell operator or a quote is hidden", async () => {
    const bash = new Bash({
      files: {
        "/w/e.sh":
          "for c in '>' '<' '|' ';' '=' '(' '\"' ':'; do echo \"E $c/Users/x/a.ts\" >&2; done\n",
      },
    });
    const { stderr } = await bash.exec("bash /w/e.sh");
    expect(stderr.match(/<path>/g)).toHaveLength(8);
    expect(stderr).not.toContain("Users");
  });

  test("a script file's stack frames are dropped, a function's stay", async () => {
    expect(await sh("bash show.sh; echo done")).toEqual({
      stdout: "done\n",
      stderr: "TypeError: x\nnext\n",
      exitCode: 0,
    });
    expect(await sh("f() { cat app.log >&2; }; f")).toMatchObject({
      stderr: LOG,
    });
  });
});
