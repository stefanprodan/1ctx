// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// A stderr the shell scrubs, through the worker: the command's writes are
// saved all the same.

import { expect, test } from "bun:test";
import { run, setup } from "./helpers.ts";

test("a missing /workspace keeps the command's writes", async () => {
  const s = setup();
  try {
    const result = await run(
      s,
      "echo saved > /knowledge/keep.md; find /workspace -name '*.md'; ls /knowledge",
    );
    expect(result.error).toBeFalsy();
    expect(result.content).toContain("keep.md");
    expect(result.content).toContain(
      "find: '<path>': No such file or directory",
    );
    expect(result.content).toContain("exit 0");
    expect(s.knowledge.list(s.projectId).files.map((f) => f.name)).toEqual([
      "keep.md",
    ]);
  } finally {
    s.db.close();
  }
});

test("a script printing a log's stack frames to stderr runs on", async () => {
  const s = setup();
  try {
    const result = await run(
      s,
      "printf 'E: x\\n    at f (/a/b.js:1:2)\\nend\\n' > app.log; " +
        "echo 'tail app.log >&2' > show.sh; bash show.sh; echo done",
    );
    expect(result.content).toContain("done");
    expect(result.content).toContain("E: x\nend");
    expect(result.content).toContain("exit 0");
  } finally {
    s.db.close();
  }
});
