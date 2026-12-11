// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
// (1ctx fixed-list-cap) Fixed-string lists have their own compiled regex cap.

import { describe, expect, test } from "bun:test";
import { Bash } from "just-bash";

const IDS = Array.from(
  { length: 5_000 },
  (_, index) => `id${index.toString().padStart(10, "0")}`,
);
const ID_LIST = `${IDS.join("\n")}\n`;

async function run(command: string, files: Record<string, string>) {
  const bash = new Bash({ files, cwd: "/work" });
  return bash.exec(command);
}

describe("the fixed-string list regex cap", () => {
  test("grep -Ff and -vFf accept 5,000 ids", async () => {
    const files = {
      "/work/ids": ID_LIST,
      "/work/data": `${IDS[1234]}\nnot-listed\n`,
    };
    const selected = await run("grep -Ff ids data", files);
    expect([selected.stdout, selected.stderr, selected.exitCode]).toEqual([
      `${IDS[1234]}\n`,
      "",
      0,
    ]);
    const inverted = await run("grep -vFf ids data", files);
    expect([inverted.stdout, inverted.stderr, inverted.exitCode]).toEqual([
      "not-listed\n",
      "",
      0,
    ]);
  });

  test("rg -F -f accepts 5,000 ids", async () => {
    const result = await run("rg -F -f ids data", {
      "/work/ids": ID_LIST,
      "/work/data": `${IDS[4321]}\nnot-listed\n`,
    });
    expect([result.stdout, result.stderr, result.exitCode]).toEqual([
      `${IDS[4321]}\n`,
      "",
      0,
    ]);
  });

  test("a fixed-string list past 256 KiB ends the script", async () => {
    const result = await run("grep -Ff ids data; echo survived", {
      "/work/ids": "x".repeat(256 * 1024 + 1),
      "/work/data": "x\n",
    });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "bash: regular expression pattern length limit exceeded (262144)\n",
    );
    expect(result.exitCode).toBe(126);
  });

  test("rg keeps 16 KiB without -F and 256 KiB with it", async () => {
    const files = {
      "/work/ids": ID_LIST,
      "/work/big": "x".repeat(256 * 1024 + 1),
      "/work/data": "x\n",
    };
    const plain = await run("rg -f ids data; echo survived", files);
    expect([plain.stdout, plain.exitCode]).toEqual(["", 126]);
    expect(plain.stderr).toContain("limit exceeded (16384)");
    const fixed = await run("rg -F -f big data; echo survived", files);
    expect([fixed.stdout, fixed.exitCode]).toEqual(["", 126]);
    expect(fixed.stderr).toContain("limit exceeded (262144)");
  });

  test("a 20 KiB ERE alternation keeps the 16 KiB cap", async () => {
    const result = await run("grep -Ef patterns data; echo survived", {
      "/work/patterns": IDS.slice(0, 1_600).join("|"),
      "/work/data": `${IDS[0]}\n`,
    });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "bash: regular expression pattern length limit exceeded (16384)\n",
    );
    expect(result.exitCode).toBe(126);
  });
});
