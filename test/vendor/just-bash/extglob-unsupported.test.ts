// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the scripts are shell, where ${X:-d} is a default
//
// A negated extglob needs a lookahead, which RE2 has not. It says so
// rather than answering that nothing matches.

import { describe, expect, test } from "bun:test";
import { Bash } from "just-bash";

const run = (script: string) =>
  new Bash().exec(`shopt -s extglob\nx=f.tar.bak\n${script}`);

describe("a negated extglob", () => {
  test("in [[ ]] fails with status 2 and the script goes on", async () => {
    const result = await run("[[ a.md == !(*.txt) ]]; echo $?");
    expect(result.stdout).toBe("2\n");
    expect(result.stderr).toStartWith(
      "bash: conditional expression: Invalid regular expression: ",
    );
  });

  test.each([
    "echo ${x%%.!(bak)}",
    "echo ${x%.!(bak)}",
    "echo ${x#!(f)}",
    "echo ${x##!(f)}",
    "echo ${x^^!(b)}",
    "y=${x%%.!(bak)}",
    "a=(x.bak y); echo ${a[@]%%.!(bak)}",
    "set -- a.b; echo ${@%%.!(b)}",
    "p='!(*.txt)'; case a.md in $p) echo y ;; *) echo n ;; esac",
  ])("%s fails with status 1", async (script) => {
    const result = await run(`echo before; ${script}; echo $?`);
    expect(result.stdout).toBe("before\n1\n");
    expect(result.stderr).toStartWith("bash: Invalid regular expression: ");
    expect(result.stderr).toContain("not supported");
  });

  test("the other extglobs still match", async () => {
    const result = await run(
      "[[ a.md == @(*.txt|*.md) ]] && echo ${x%%.+(tar|bak|.)}",
    );
    expect(result).toMatchObject({ stdout: "f\n", stderr: "", exitCode: 0 });
  });
});
