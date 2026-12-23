import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { ExecutionLimitError } from "../interpreter/errors.js";
import { DEFAULT_MAX_REGEX_PATTERN_LENGTH } from "../regex/index.js";
import { GitignoreParser } from "./rg/gitignore.js";
import { buildRegex } from "./search-engine/regex.js";
import { breToEre, normalizeForJs } from "./sed/sed-regex.js";

describe("command linear-time scanning and bounds", () => {
  describe("search-engine regex preprocessing", () => {
    it("rejects oversized patterns before preprocessing", async () => {
      const oversized = "a".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH + 1);
      expect(() => buildRegex(oversized, { mode: "extended" })).toThrow(
        ExecutionLimitError,
      );
      expect(() => buildRegex(oversized, { mode: "perl" })).toThrow(
        ExecutionLimitError,
      );
      expect(() => buildRegex(oversized, { mode: "basic" })).toThrow(
        ExecutionLimitError,
      );
      // (1ctx fixed-list-cap) a fixed list has its own, larger limit

      const env = new Bash({
        files: { "/input.txt": "hello\n" },
      });
      const result = await env.exec(`grep -E '${oversized}' /input.txt`);
      expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    });

    it("handles repeated unclosed POSIX class prefixes in linear time", () => {
      const unclosed = `[${"[:".repeat(6000)}]`;
      const startUnclosed = performance.now();
      expect(() => buildRegex(unclosed, { mode: "extended" })).toThrow(
        SyntaxError,
      );
      expect(performance.now() - startUnclosed).toBeLessThan(200);

      const trailingClose = `[${"[:".repeat(6000)}:]`;
      const startTrailing = performance.now();
      expect(() => buildRegex(trailingClose, { mode: "extended" })).toThrow(
        SyntaxError,
      );
      expect(performance.now() - startTrailing).toBeLessThan(200);

      // Valid POSIX classes continue to work
      const alpha = buildRegex("[[:alpha:]]+", { mode: "extended" });
      expect(alpha.regex.test("abc")).toBe(true);
      expect(alpha.regex.test("123")).toBe(false);
    });

    it("handles repeated unclosed inline modifier groups in linear time", () => {
      const pattern = "(?i:".repeat(3500);
      const start = performance.now();
      // Pattern has unclosed parens so RE2 rejects it, but preprocessing must be fast
      expect(() => buildRegex(pattern, { mode: "perl" })).toThrow();
      expect(performance.now() - start).toBeLessThan(200);

      // Valid inline modifier groups still work
      const valid = buildRegex("(?i:hello) world", { mode: "perl" });
      expect(valid.regex.test("HeLLo world")).toBe(true);
      expect(valid.regex.test("HeLLo WORLD")).toBe(false);
    });

    it("handles large character classes inside (?i:...) in linear time", () => {
      const largeClass = `(?i:[${"a".repeat(7000)}z])`;
      const start = performance.now();
      const built = buildRegex(largeClass, { mode: "perl" });
      expect(performance.now() - start).toBeLessThan(200);
      expect(built.regex.test("A")).toBe(true);
      expect(built.regex.test("Z")).toBe(true);
      expect(built.regex.test("b")).toBe(false);
    });
  });

  describe("sed BRE/ERE regex preprocessing", () => {
    it("rejects oversized patterns before conversion", async () => {
      const oversized = `[${"[:".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH)}`;
      expect(() => breToEre(oversized)).toThrow(ExecutionLimitError);
      expect(() => normalizeForJs(oversized)).toThrow(ExecutionLimitError);

      const env = new Bash({
        files: { "/input.txt": "hello\n" },
      });
      const result = await env.exec(
        `sed 's/${"a".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH + 1)}/b/' /input.txt`,
      );
      expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    });

    it("handles repeated unclosed POSIX class prefixes in breToEre in linear time", () => {
      const unclosed = `[${"[:".repeat(6000)}`;
      const startUnclosed = performance.now();
      const outUnclosed = breToEre(unclosed);
      expect(performance.now() - startUnclosed).toBeLessThan(200);
      expect(outUnclosed).toBe(unclosed);

      const trailingClose = `[${"[:".repeat(6000)}:]]`;
      const startTrailing = performance.now();
      breToEre(trailingClose);
      expect(performance.now() - startTrailing).toBeLessThan(200);

      // Valid standalone and embedded POSIX classes still convert accurately
      expect(breToEre("[[:alpha:]]")).toBe("[a-zA-Z]");
      expect(breToEre("[^[:digit:]]")).toBe("[^0-9]");
      expect(breToEre("[a[:space:]b]")).toBe("[a \\t\\n\\r\\f\\vb]");
    });
  });

  describe("rg gitignore and glob conversion", () => {
    it("handles repeated unclosed brackets in .gitignore in linear time", () => {
      const parser = new GitignoreParser("/");
      const pattern = "[".repeat(4000);
      const start = performance.now();
      parser.parse(pattern);
      expect(performance.now() - start).toBeLessThan(200);
      expect(parser.matches(pattern, false)).toBe(true);
      expect(parser.matches("plain.txt", false)).toBe(false);
    });

    it("enforces pattern length limit in .gitignore and --ignore-file", async () => {
      const oversized = "a".repeat(DEFAULT_MAX_REGEX_PATTERN_LENGTH * 2 + 1);
      const parser = new GitignoreParser("/");
      expect(() => parser.parse(oversized)).toThrow(ExecutionLimitError);

      const env = new Bash({
        files: {
          "/repo/.gitignore": `${oversized}\n`,
          "/repo/file.txt": "needle\n",
        },
      });
      const result = await env.exec("rg needle /repo");
      expect(result.exitCode).toBe(ExecutionLimitError.EXIT_CODE);

      const envCustom = new Bash({
        files: {
          "/custom.ignore": `${oversized}\n`,
          "/dir/file.txt": "needle\n",
        },
      });
      const resultCustom = await envCustom.exec(
        "rg --ignore-file /custom.ignore needle /dir",
      );
      expect(resultCustom.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    });

    it("handles repeated unclosed brackets and enforces length limit in --pre-glob", async () => {
      const files: Record<string, string> = Object.create(null);
      for (let i = 0; i < 30; i++) {
        files[`/dir/f${i}.txt`] = "needle\n";
      }
      const env = new Bash({ files });

      const unclosedGlob = "[".repeat(4000);
      const start = performance.now();
      const res = await env.exec(
        `rg --pre cat --pre-glob '${unclosedGlob}' needle /dir`,
      );
      expect(performance.now() - start).toBeLessThan(500);
      expect(res.exitCode).toBe(0);

      const oversizedGlob = "a".repeat(
        DEFAULT_MAX_REGEX_PATTERN_LENGTH * 2 + 1,
      );
      const resOversized = await env.exec(
        `rg --pre cat --pre-glob '${oversizedGlob}' needle /dir`,
      );
      expect(resOversized.exitCode).toBe(ExecutionLimitError.EXIT_CODE);
    });
  });

  // (1ctx diff) through the command, since our engine has no format.ts
  describe("diff bounded edit computation", () => {
    it("completes large disjoint diffs quickly with valid normal and unified output", async () => {
      const count = 5000;
      const oldLines: string[] = [];
      const newLines: string[] = [];
      for (let i = 0; i < count; i++) {
        oldLines.push(`old-line-${i}`);
        newLines.push(`new-line-${i}`);
      }
      const oldText = `${oldLines.join("\n")}\n`;
      const newText = `${newLines.join("\n")}\n`;

      const env = new Bash({
        files: { "/a.txt": oldText, "/b.txt": newText },
      });
      const cmdStart = performance.now();
      const res = await env.exec("diff -u /a.txt /b.txt");
      expect(performance.now() - cmdStart).toBeLessThan(500);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toContain(`@@ -1,${count} +1,${count} @@\n`);
      const normal = await env.exec("diff /a.txt /b.txt");
      expect(normal.stdout.startsWith(`1,${count}c1,${count}\n`)).toBe(true);
    });

    it("preserves unchanged prefix and suffix around large disjoint middles", async () => {
      const oldLines = [
        "head-1",
        "head-2",
        ...Array.from({ length: 2000 }, (_, i) => `old-${i}`),
        "tail-1",
        "tail-2",
      ];
      const newLines = [
        "head-1",
        "head-2",
        ...Array.from({ length: 2000 }, (_, i) => `new-${i}`),
        "tail-1",
        "tail-2",
      ];
      const { stdout } = await new Bash({
        files: {
          "/a.txt": `${oldLines.join("\n")}\n`,
          "/b.txt": `${newLines.join("\n")}\n`,
        },
      }).exec("diff /a.txt /b.txt");
      expect(stdout.match(/^\d.*$/gm)).toEqual(["3,2002c3,2002"]);
    });

    it("produces exact minimal hunks for large files with small edits", async () => {
      const base = Array.from({ length: 4000 }, (_, i) => `line-${i}`);
      const modified = base.slice();
      modified[100] = "changed-100";
      modified[3900] = "changed-3900";

      const { stdout } = await new Bash({
        files: {
          "/a.txt": `${base.join("\n")}\n`,
          "/b.txt": `${modified.join("\n")}\n`,
        },
      }).exec("diff /a.txt /b.txt");
      expect(stdout.match(/^\d.*$/gm)).toEqual(["101c101", "3901c3901"]);
    });
  });

  describe("sed transliterate (y///) lookup", () => {
    it("transliterates large tables and inputs in linear time", async () => {
      const source = `${"x".repeat(20000)}abc`;
      const dest = `${"y".repeat(20000)}XYZ`;
      const lines = Array.from({ length: 500 }, () => "abcxyz".repeat(10)).join(
        "\n",
      );

      const env = new Bash({
        files: {
          "/script.sed": `y/${source}/${dest}/\n`,
          "/input.txt": `${lines}\n`,
        },
      });

      const start = performance.now();
      const result = await env.exec("sed -f /script.sed /input.txt");
      expect(performance.now() - start).toBeLessThan(500);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")[0]).toBe("XYZyyz".repeat(10));
    });

    it("transliterates multi-code-unit Unicode characters without corrupting other surrogate pairs", async () => {
      const env = new Bash();
      const result = await env.exec("printf '😀😎' | sed 'y/😀/🚀/'");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("🚀😎");
    });

    it("uses the first occurrence when source repeats a character", async () => {
      const env = new Bash({
        files: { "/input.txt": "abca\n" },
      });
      const result = await env.exec("sed 'y/aa/XY/' /input.txt");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("XbcX\n");
    });
  });
});
