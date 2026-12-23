// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// Ordinary data under the iteration limit the app runs commands with:
// sorting and gathering values already capped in number spends none of it,
// and each row of a CSV has its own.

import { describe, expect, test } from "bun:test";
import { Bash } from "just-bash";

const ITEMS = 30_000;
const items = JSON.stringify(
  Array.from({ length: ITEMS }, (_, i) => ({
    name: `n${(i * 7919) % 997}`,
    tags: ["a", "b"],
  })),
);
const names = JSON.stringify(
  Array.from({ length: ITEMS }, (_, i) => `n${(i * 7919) % 997}`),
);
const rows = `id,qty\n${Array.from({ length: 40_000 }, (_, i) => `${i},${i % 10}`).join("\n")}\n`;

const run = (script: string, maxJqIterations = 100_000) =>
  new Bash({
    files: { "/items.json": items, "/names.json": names, "/d.csv": rows },
    cwd: "/",
    executionLimits: { maxJqIterations },
  }).exec(script);

describe("a large input", () => {
  test.each([
    ["jq -c 'sort | .[0:2]' names.json", '["n0","n0"]\n'],
    ["jq 'unique | length' names.json", "997\n"],
    ["jq 'min_by(.)' names.json", '"n0"\n'],
    ["jq 'group_by(.name) | length' items.json", "997\n"],
    ["jq 'unique_by(.name) | length' items.json", "997\n"],
    ["jq 'map(.tags) | add | length' items.json", "60000\n"],
    ["jq 'add | length' names.json", "116690\n"],
    ["jq '(. + . + . + .) | index(\"none\")' names.json", "null\n"],
    ["jq '[., ., ., .] | flatten | length' names.json", "120000\n"],
    ["jq 'add | explode | implode | length' names.json", "116690\n"],
    ["xan filter 'qty > 8' d.csv | wc -l", "4001\n"],
    ["xan map 'id + qty as sum' d.csv | tail -n 1", "39999,9,40008\n"],
    ["xan transform qty 'qty + 1' d.csv | tail -n 1", "39999,10\n"],
    ['xan flatmap \'split("a-b", "-") as p\' d.csv | tail -n 1', "39999,9,b\n"],
  ])("%s", async (script, stdout) => {
    expect(await run(script)).toMatchObject({
      stdout,
      stderr: "",
      exitCode: 0,
    });
  });

  test("comparing nested values is still bounded", async () => {
    const result = await run(
      "jq -n '[range(100)] as $a | [range(100) | $a] | sort | length'",
      1000,
    );
    expect(result.exitCode).toBe(0);
    const over = await run(
      "jq -n '[limit(90; repeat(1))] as $a | [limit(90; repeat($a))] | [limit(90; repeat(.))] | sort | length'",
      700,
    );
    expect(over.exitCode).toBe(126);
    expect(over.stderr).toContain("too many iterations (700)");
  });
});
