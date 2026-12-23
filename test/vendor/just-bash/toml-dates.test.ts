// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// A TOML date is a value with a text of its own in yq, never an empty map.

import { expect, test } from "bun:test";
import { Bash } from "just-bash";

const FILE = `a = 2026-01-02
l = [2026-01-02, 2026-01-01, 2026-01-02]
[[r]]
d = 2026-01-01
[[r]]
d = 2026-01-02
`;

test.each([
  [".l[0] == .l[1], .l[0] == .l[2], .l[0] != .l[1]", "false\ntrue\ntrue\n"],
  [".l | unique | length", "2\n"],
  [".l | unique_by(.) | length", "2\n"],
  [".r | group_by(.d) | length", "2\n"],
  [".a as $a | .l - [$a] | length", "1\n"],
  ['.a == "2026-01-02", "2026-01-02" == .a, .a != "x"', "true\ntrue\ntrue\n"],
  ['.r[] | select(.d == "2026-01-02") | .d', "2026-01-02\n"],
  ['.l | contains(["2026-03-01"])', "false\n"],
  [".l | index(.[1])", "1\n"],
])("yq '%s'", async (filter, stdout) => {
  const bash = new Bash({ files: { "/t.toml": FILE } });
  const result = await bash.exec(`yq -p toml '${filter}' /t.toml`);
  expect(result).toMatchObject({ stdout, stderr: "", exitCode: 0 });
});

test.each([
  ["json -I0", '["2026-01-02","2026-01-01","2026-01-02"]\n'],
  ["props", "0 = 2026-01-02\n1 = 2026-01-01\n2 = 2026-01-02\n"],
])("yq -o %s writes the date", async (format, stdout) => {
  const bash = new Bash({ files: { "/t.toml": FILE } });
  const result = await bash.exec(`yq -p toml -o ${format} .l /t.toml`);
  expect(result).toMatchObject({ stdout, stderr: "", exitCode: 0 });
});
