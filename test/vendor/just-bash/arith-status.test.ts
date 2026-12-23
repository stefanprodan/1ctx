// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// An arithmetic error inside (( )), [[ ]] and let is a status the script
// goes on from. The outputs are bash 5.3's.

import { expect, test } from "bun:test";
import { Bash } from "just-bash";

test.each([
  ["((1/0)) || echo no", "no\n"],
  ["if ((1/0)); then echo y; else echo no; fi", "no\n"],
  ["while ((1/0)); do echo l; done; echo $?", "0\n"],
  ["until ((08)); do echo l; break; done", "l\n"],
  ["! ((1/0)); echo $?", "0\n"],
  ["f() { ((1/0)); echo in $?; }; f", "in 1\n"],
  ["( ((1/0)); echo s $? ); { ((1/0)); echo g $?; }", "s 1\ng 1\n"],
  ["set -e; ((1/0)) || echo no", "no\n"],
  ["[[ 1/0 -eq 1 ]] || echo no", "no\n"],
  ["[[ 1 -eq 1+ ]] || echo no", "no\n"],
  ["let 1/0 || echo no", "no\n"],
])("%s", async (script, stdout) => {
  const result = await new Bash().exec(script);
  expect(result.stdout).toBe(stdout);
  expect(result.stderr).toStartWith("bash: ");
});

test("in an expansion it fails the statement", async () => {
  const result = await new Bash().exec("echo $((1/0)) || echo no; echo $?");
  expect(result.stdout).toBe("1\n");
});
