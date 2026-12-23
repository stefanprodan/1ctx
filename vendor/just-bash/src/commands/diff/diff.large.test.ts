import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("diff above the edit budget", () => {
  it("preserves unchanged lines between large insertions", async () => {
    const result = await new Bash().exec(
      "seq 1 1000 > a; seq -512 1512 > b; diff a b",
    );
    const before = Array.from({ length: 513 }, (_, i) => `> ${i - 512}\n`);
    const after = Array.from({ length: 512 }, (_, i) => `> ${i + 1001}\n`);
    expect(result.stdout).toBe(
      `0a1,513\n${before.join("")}1000a1514,2025\n${after.join("")}`,
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(1);
  });

  // (1ctx diff) through the command, since our engine has no format.ts
  const changes = async (a: string, b: string) => {
    const { stdout } = await new Bash({ files: { "/a": a, "/b": b } }).exec(
      "diff /a /b",
    );
    return stdout.match(/^\d.*$/gm);
  };

  it("offsets deletions after trimming a common prefix and suffix", async () => {
    expect(
      await changes(
        `start\n${"x\n".repeat(1024)}keep\ny\nend\n`,
        "start\nkeep\nend\n",
      ),
    ).toEqual(["2,1025d1", "1027d2"]);
  });
});
