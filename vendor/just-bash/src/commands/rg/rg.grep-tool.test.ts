import { describe, expect, it, vi } from "vitest";
import { Bash } from "../../Bash.js";
import { InMemoryFs } from "../../fs/in-memory-fs/in-memory-fs.js";

describe("rg Grep tool argument and error boundaries", () => {
  for (const color of ["never", "auto", "always", "ansi"]) {
    for (const flag of [`--color ${color}`, `--color=${color}`]) {
      it(`accepts ${flag} with plain text output`, async () => {
        const bash = new Bash({ files: { "/a.ts": "Permission\n" } });
        const result = await bash.exec(
          `rg -n --heading ${flag} -- Permission /a.ts`,
        );
        expect(result.stdout).toBe("1:Permission\n");
        expect(result.stderr).toBe("");
        expect(result.exitCode).toBe(0);
      });
    }
  }

  // (1ctx rg) refusals use ripgrep's words
  const errors = [
    ["--color purple", "rg: error parsing flag --color: choice 'purple' is unrecognized\n"],
    ["--color=", "rg: error parsing flag --color: choice '' is unrecognized\n"],
    ["--max-count -1", "rg: error parsing flag --max-count: value is not a valid number: invalid digit found in string\n"],
    ["--max-count 1.5", "rg: error parsing flag --max-count: value is not a valid number: invalid digit found in string\n"],
    ["--max-count 2junk", "rg: error parsing flag --max-count: value is not a valid number: invalid digit found in string\n"],
    ["-C -1", "rg: error parsing flag -C: value is not a valid number: invalid digit found in string\n"],
    ["-C 1.5", "rg: error parsing flag -C: value is not a valid number: invalid digit found in string\n"],
    ["-C junk", "rg: error parsing flag -C: value is not a valid number: invalid digit found in string\n"],
    ["--type nonexistent", "rg: unrecognized file type: nonexistent\n"],
    ["--glob '['", "rg: error parsing glob '[': unclosed character class; missing ']'\n"],
    ["--iglob '['", "rg: error parsing glob '[': unclosed character class; missing ']'\n"],
    ["--files --type nonexistent", "rg: unrecognized file type: nonexistent\n"],
  ];
  for (const [flags, stderr] of errors) {
    it(`reports ${flags} as an error, not no matches`, async () => {
      const bash = new Bash({ files: { "/a.ts": "Permission\n" } });
      const result = await bash.exec(
        `rg --color never ${flags} -- Permission /a.ts`,
      );
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(stderr);
      expect(result.exitCode).toBe(2);
    });
  }

  // (1ctx rg) missing values use ripgrep's words
  for (const flag of ["--color", "--max-count", "--glob", "--type", "-C"]) {
    it(`rejects a missing value for ${flag}`, async () => {
      const bash = new Bash();
      const result = await bash.exec(`rg ${flag}`);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        `rg: missing value for flag ${flag}: missing argument for option '${flag}'\n`,
      );
      expect(result.exitCode).toBe(2);
    });
  }

  it("keeps a --help option value as a literal pattern", async () => {
    const bash = new Bash({ files: { "/a.ts": "--help\n" } });
    const result = await bash.exec("rg -n -e --help /a.ts");
    expect(result.stdout).toBe("1:--help\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("resolves a custom type before validating it", async () => {
    const bash = new Bash({ files: { "/a.custom": "Permission\n" } });
    const result = await bash.exec(
      "rg -n --type custom --type-add 'custom:*.custom' -- Permission /a.custom",
    );
    expect(result.stdout).toBe("1:Permission\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("returns exit 2 for a missing path", async () => {
    const bash = new Bash();
    const result = await bash.exec("rg --color never -- Permission /missing");
    expect(result.stdout).toBe("");
    // (1ctx rg) keep ripgrep's path and OS error words
    expect(result.stderr).toBe(
      "rg: /missing: IO error for operation on /missing: No such file or directory (os error 2)\n",
    );
    expect(result.exitCode).toBe(2);
  });

  it("preserves matches when another path fails", async () => {
    const bash = new Bash({ files: { "/a.ts": "Permission\n" } });
    const result = await bash.exec(
      "rg -n --heading --color never -- Permission /a.ts /missing",
    );
    expect(result.stdout).toBe("/a.ts\n1:Permission\n");
    // (1ctx rg) keep ripgrep's path and OS error words
    expect(result.stderr).toBe(
      "rg: /missing: IO error for operation on /missing: No such file or directory (os error 2)\n",
    );
    expect(result.exitCode).toBe(2);
  });

  it("reports file read failures rather than silently skipping them", async () => {
    const fs = new InMemoryFs({ "/a.ts": "Permission\n" });
    vi.spyOn(fs, "readFileBuffer").mockRejectedValue(new Error("EACCES"));
    const bash = new Bash({ fs });
    const result = await bash.exec("rg -n --color never -- Permission /a.ts");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("rg: /a.ts: Unable to read file\n");
    expect(result.exitCode).toBe(2);
  });

  it("reports directory read failures rather than no matches", async () => {
    const fs = new InMemoryFs({ "/dir/a.ts": "Permission\n" });
    vi.spyOn(fs, "readdirWithFileTypes").mockRejectedValue(new Error("EACCES"));
    const bash = new Bash({ fs });
    const result = await bash.exec("rg -n --color never -- Permission /dir");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("rg: /dir: Unable to read directory\n");
    expect(result.exitCode).toBe(2);
  });

  it("keeps quiet-mode success when a match accompanies an error", async () => {
    const bash = new Bash({ files: { "/a.ts": "Permission\n" } });
    const result = await bash.exec(
      "rg -q --color never -- Permission /a.ts /missing",
    );
    expect(result.stdout).toBe("");
    // (1ctx rg) keep ripgrep's path and OS error words
    expect(result.stderr).toBe(
      "rg: /missing: IO error for operation on /missing: No such file or directory (os error 2)\n",
    );
    expect(result.exitCode).toBe(0);
  });

  it("reports an invalid regex with the caller's full flags", async () => {
    const bash = new Bash({ files: { "/a.ts": "Permission\n" } });
    const result = await bash.exec(
      "rg -n --heading --color never -- '[' /a.ts",
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("rg: invalid regex: [\n");
    expect(result.exitCode).toBe(2);
  });

  // (1ctx rg) ripgrep is case-sensitive by default when piped
  it("uses explicit smart-case and case-sensitive controls", async () => {
    const bash = new Bash({ files: { "/a.ts": "Permission\n" } });
    const defaultCase = await bash.exec(
      "rg -n --color never -- permission /a.ts",
    );
    expect(defaultCase.stdout).toBe("");
    expect(defaultCase.stderr).toBe("");
    expect(defaultCase.exitCode).toBe(1);
    const smart = await bash.exec(
      "rg -n -S --color never -- permission /a.ts",
    );
    expect(smart.stdout).toBe("1:Permission\n");
    expect(smart.stderr).toBe("");
    expect(smart.exitCode).toBe(0);
    const sensitive = await bash.exec(
      "rg -n -s --color never -- permission /a.ts",
    );
    expect(sensitive.stdout).toBe("");
    expect(sensitive.stderr).toBe("");
    expect(sensitive.exitCode).toBe(1);
  });
});
