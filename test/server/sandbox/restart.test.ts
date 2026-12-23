// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// A gateway's quick restart, which leaves every sandbox ready under its
// name with empty trees: nothing is read back from one or pushed as if
// it still held the base, wherever the restart falls, and the next
// command gets a sandbox with its documents.

import { describe, expect, test } from "bun:test";
import { RECYCLED } from "../../../src/server/sandbox/backend.ts";
import { UNRUN } from "../../../src/server/sandbox/ends.ts";
import { settle } from "../../helpers/async.ts";
import { until } from "../../helpers/sandbox.ts";
import { answerOf, type Rows, setup } from "./backend-helpers.ts";

const ROWS: Rows = { knowledge: { "a.md": "a\n", "notes/b.md": "b\n" } };
const CHILD: Rows = { ...ROWS, workspace: "child", subagent: true };
const LOST =
  "the sandbox was lost after the command ended, so nothing was saved";
const SKIPPED = { landed: false, why: "skipped" } as const;

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

type Setup = ReturnType<typeof setup>;

// a command whose documents are all there, and which saves
async function works(t: Setup, before: string) {
  const seen: string[] = [];
  const next = await t.run(
    ROWS,
    ({ fs }) => {
      seen.push(...Object.keys(fs.tree()));
      fs.write("/knowledge/new.md", "new\n");
      return {};
    },
    { command: "next" },
  );
  expect(next.hold.sandbox).not.toBe(before);
  expect(seen).toEqual([
    "/knowledge/a.md",
    "/knowledge/notes",
    "/knowledge/notes/b.md",
  ]);
  expect(answerOf(next.settled).changes?.knowledge).toEqual([
    { name: "new.md", text: "new\n" },
  ]);
  next.settle(t.landed(ROWS, answerOf(next.settled)));
}

// a command that runs until released, beside others
function held(t: Setup, rows: Rows, command: string) {
  const started = gate();
  const release = gate();
  const done = t.run(
    rows,
    async () => {
      started.open();
      await release.opened;
      return { stdout: `${command} ran\n` };
    },
    { command },
  );
  return { started: started.opened, release: release.open, done };
}

describe("a sandbox whose container restarted", () => {
  test("between two commands: the next gets a new one with its documents", async () => {
    const t = setup();
    const first = await t.run(ROWS);
    first.settle(t.landed(ROWS, answerOf(first.settled)));
    expect(await t.settled(first.hold)).toBe("idle");
    t.fake.restart();
    await works(t, first.hold.sandbox);
  });

  test("while warm: it is not given to a chat", async () => {
    const t = setup({ sandboxWarm: 1 });
    await t.leases.start();
    await until(() => t.leases.rows()[0]?.state === "warm");
    const warm = t.leases.rows()[0]!.sandbox;
    t.fake.restart();
    await works(t, warm);
  });

  test("failed between two commands: replaced at once", async () => {
    const t = setup();
    const first = await t.run(ROWS);
    first.settle(t.landed(ROWS, answerOf(first.settled)));
    await t.settled(first.hold);
    t.fake.sandboxes.get(first.hold.sandbox)!.phase = "error";
    await works(t, first.hold.sandbox);
  });

  test("under one command: its output stays and nothing is saved", async () => {
    const t = setup();
    const ran = await t.run(ROWS, () => {
      t.fake.restart();
      return { stdout: "ran\n", exit: 3 };
    });
    expect(answerOf(ran.settled)).toMatchObject({
      stdout: "ran\n",
      exitCode: 3,
      changes: null,
      refused: LOST,
    });
    ran.settle(SKIPPED);
    await works(t, ran.hold.sandbox);
  });

  test("under two at once: neither saves and both keep their output", async () => {
    const t = setup();
    const parent = held(t, ROWS, "parent");
    await parent.started;
    const child = held(t, CHILD, "child");
    await child.started;
    t.fake.restart();
    child.release();
    const first = await child.done;
    expect(answerOf(first.settled)).toMatchObject({
      stdout: "child ran\n",
      exitCode: 0,
      changes: null,
      refused: LOST,
    });
    // it ends too, and waits for the turn the first still holds
    parent.release();
    await settle();
    first.settle(SKIPPED);
    const second = await parent.done;
    expect(answerOf(second.settled)).toMatchObject({
      stdout: "parent ran\n",
      exitCode: 0,
      changes: null,
      refused: RECYCLED,
    });
    second.settle(SKIPPED);
    await works(t, first.hold.sandbox);
  });

  test("under one still running: it learns when the first to end does", async () => {
    const t = setup();
    const parent = held(t, ROWS, "parent");
    await parent.started;
    const child = await t.run(
      CHILD,
      () => {
        t.fake.restart();
        return {};
      },
      { command: "child" },
    );
    expect(child.failed.count).toBe(1);
    child.settle(SKIPPED);
    expect(child.hold.lost.aborted).toBe(true);
    parent.release();
    const stopped = await parent.done;
    expect(stopped.settled).toMatchObject({ ok: false, cause: "error" });
    stopped.settle(SKIPPED);
    await works(t, child.hold.sandbox);
  });

  test("before the push and before the command: the command never runs", async () => {
    // a second command with the same rows pushes nothing, so its
    // wrapper alone finds out
    for (const pushed of [false, true]) {
      const t = setup();
      let before = 0;
      if (pushed) {
        const first = await t.run(ROWS);
        first.settle(t.landed(ROWS, answerOf(first.settled)));
        await t.settled(first.hold);
        before = first.fs.calls.length;
      }
      const hold = await t.hold(ROWS);
      t.fake.restart();
      let ran = false;
      const lost = await t.run(
        ROWS,
        () => {
          ran = true;
          return {};
        },
        { hold },
      );
      expect(ran).toBe(false);
      expect(lost.fs.calls.slice(before)).toEqual([
        pushed ? "command" : "push",
      ]);
      expect(!lost.settled.ok && lost.settled.error?.message).toBe(UNRUN);
      lost.settle(SKIPPED);
      await works(t, hold.sandbox);
    }
  });

  test("between the walk and the pull: beside others too, nothing is saved", async () => {
    const t = setup();
    const parent = held(t, ROWS, "parent");
    await parent.started;
    const child = await t.run(
      CHILD,
      ({ fs }) => {
        fs.write("/knowledge/a.md", "edited\n");
        fs.walkLines = (lines) => {
          t.fake.restart();
          return lines;
        };
        return {};
      },
      { command: "child" },
    );
    expect(child.fs.calls.at(-1)).toBe("pull");
    expect(answerOf(child.settled)).toMatchObject({
      changes: null,
      refused: LOST,
    });
    child.settle(SKIPPED);
    parent.release();
    (await parent.done).settle(SKIPPED);
  });

  test("before the put-back: the commit stays and the sandbox goes", async () => {
    const t = setup();
    const ran = await t.run(ROWS, ({ fs }) => {
      fs.write("/knowledge/a.md", "edited\n");
      return {};
    });
    const answer = answerOf(ran.settled);
    expect(answer.changes?.knowledge).toEqual([
      { name: "a.md", text: "edited\n" },
    ]);
    t.fake.restart();
    ran.settle(t.landed(ROWS, answer));
    await t.backend.idle();
    await until(() => t.fake.deletes.length === 1);
    expect(t.fake.deletes).toEqual([ran.hold.sandbox]);
  });
});
