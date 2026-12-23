// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  COMMANDS,
  commandBlock,
  commandFill,
  commandMatches,
  commandOf,
  commandQuery,
  dispatchOf,
  enterFills,
  runCommand,
} from "../../../src/client/composer/commands.ts";

const named = (name: string) => COMMANDS.find((c) => c.name === name)!;

describe("slash commands", () => {
  test("a lone slash word is a query, a sentence is not", () => {
    expect(commandQuery("/")).toBe("");
    expect(commandQuery("/co")).toBe("co");
    expect(commandQuery("/compact now")).toBeNull();
    expect(commandQuery("compact")).toBeNull();
    expect(commandQuery("")).toBeNull();
  });

  test("the menu lists the commands the draft starts", () => {
    expect(commandMatches("/").map((c) => c.name)).toEqual([
      "compact",
      "fork",
      "location",
      "rename",
    ]);
    expect(commandMatches("/com").map((c) => c.name)).toEqual(["compact"]);
    expect(commandMatches("/x")).toEqual([]);
    expect(commandMatches("hello /compact")).toEqual([]);
    expect(commandMatches("/rename My chat")).toEqual([]);
  });

  test("only the exact word runs a command", () => {
    expect(commandOf("/compact")?.command.name).toBe("compact");
    expect(commandOf("  /compact \n")?.command.name).toBe("compact");
    expect(commandOf("/comp")).toBeNull();
    expect(commandOf("/compact please")).toBeNull();
  });

  test("a command with an argument keeps the rest as typed", () => {
    expect(commandOf("/rename  My Chat, As Typed ")).toEqual({
      command: named("rename"),
      arg: "My Chat, As Typed",
    });
    expect(commandOf("/rename")).toEqual({ command: named("rename"), arg: "" });
    expect(commandOf("/renamed x")).toBeNull();
    expect(commandFill(named("compact"))).toBe("/compact");
    expect(commandFill(named("rename"))).toBe("/rename ");
  });

  test("Enter runs the handler, or refuses with the reason", async () => {
    const calls: string[] = [];
    const handlers = {
      onCompact: async () => {
        calls.push("compact");
      },
      onRename: async (title: string) => {
        calls.push(`rename:${title}`);
      },
      onFork: async (title: string) => {
        calls.push(`fork:${title}`);
      },
    };
    const rename = commandOf("/rename My Chat")!;
    const compact = commandOf("/compact")!;
    const fork = commandOf("/fork second try")!;
    await runCommand(rename, null, handlers);
    await runCommand(compact, null, handlers);
    await runCommand(fork, null, handlers);
    expect(calls).toEqual(["rename:My Chat", "compact", "fork:second try"]);
    await expect(
      runCommand(commandOf("/fork")!, null, handlers),
    ).rejects.toThrow("/fork needs a name");
    await expect(
      runCommand(rename, "a reply is running", handlers),
    ).rejects.toThrow("/rename: a reply is running");
    await expect(runCommand(compact, null, {})).rejects.toThrow(
      "/compact: not now",
    );
    await expect(
      runCommand(commandOf("/rename")!, null, handlers),
    ).rejects.toThrow("/rename needs a title");
    expect(calls.length).toBe(3);
  });

  test("a viewer who may not retitle is not offered /rename", async () => {
    expect(commandMatches("/", false).map((c) => c.name)).toEqual([
      "compact",
      "fork",
      "location",
    ]);
    expect(commandMatches("/re", false)).toEqual([]);
    const rest = { onCompact: async () => {}, onFork: async () => {} };
    await expect(
      runCommand(commandOf("/rename Mine")!, null, rest),
    ).rejects.toThrow("/rename: only the owner or an admin");
    await runCommand(commandOf("/compact")!, null, rest);
  });

  test("a command is blocked before the chat starts and while it runs", () => {
    const compact = COMMANDS.find((c) => c.name === "compact")!;
    const rename = COMMANDS.find((c) => c.name === "rename")!;
    const fork = COMMANDS.find((c) => c.name === "fork")!;
    expect(commandBlock({ started: false, running: false }, compact)).toBe(
      "the chat has not started",
    );
    expect(commandBlock({ started: true, running: true }, compact)).toBe(
      "a reply is running",
    );
    expect(commandBlock({ started: true, running: false }, compact)).toBeNull();
    // a title is never the send's, so a rename runs under a reply
    expect(commandBlock({ started: true, running: true }, rename)).toBeNull();
    expect(commandBlock({ started: true, running: true }, fork)).toBe(
      "a reply is running",
    );
  });

  test("a channel takes none of the chat's commands", () => {
    const state = { started: false, running: false, channel: true };
    for (const command of COMMANDS) {
      expect(commandBlock(state, command)).toBe(
        command.name === "location" || command.name === "clear"
          ? null
          : "not in a channel",
      );
    }
    expect(commandMatches("/", true, true, true).map((c) => c.name)).toEqual([
      "location",
    ]);
    expect(commandMatches("/re", true, true, true)).toEqual([]);
  });
});

describe("/clear", () => {
  test("is listed in a channel for an admin alone, never in a chat", () => {
    expect(
      commandMatches("/", true, true, true, true).map((c) => c.name),
    ).toEqual(["clear", "location"]);
    expect(
      commandMatches("/c", true, true, true, true).map((c) => c.name),
    ).toEqual(["clear"]);
    expect(commandMatches("/c", true, true, true, false)).toEqual([]);
    expect(commandMatches("/cl", true, true, false, true)).toEqual([]);
    expect(
      commandMatches("/", true, true, false, true).map((c) => c.name),
    ).toEqual(["compact", "fork", "location", "rename"]);
  });

  test("is blocked in a chat and never by a running turn", () => {
    const clear = named("clear");
    expect(commandBlock({ started: true, running: false }, clear)).toBe(
      "not in a chat",
    );
    for (const running of [false, true]) {
      expect(
        commandBlock({ started: true, running, channel: true }, clear),
      ).toBeNull();
    }
  });

  test("runs its own handler, which a member has none of", async () => {
    const calls: string[] = [];
    const clear = commandOf("/clear")!;
    expect(clear.command.name).toBe("clear");
    expect(commandOf("/clear all")).toBeNull();
    expect(dispatchOf("/clear")).toEqual({
      kind: "command",
      named: clear,
      files: false,
    });
    // no compact or fork: a channel's composer has neither
    await runCommand(clear, null, {
      onClear: async () => {
        calls.push("clear");
      },
    });
    expect(calls).toEqual(["clear"]);
    await expect(runCommand(clear, null, {})).rejects.toThrow(
      "/clear: only an admin",
    );
    await expect(
      runCommand(clear, "not in a chat", { onClear: async () => {} }),
    ).rejects.toThrow("/clear: not in a chat");
  });
});

describe("/location", () => {
  test("is a message with an optional question", () => {
    expect(commandMatches("/lo").map((c) => c.name)).toEqual(["location"]);
    expect(commandFill(named("location"))).toBe("/location ");
    expect(commandOf("/location")).toEqual({
      command: named("location"),
      arg: "",
    });
    expect(commandOf("/location  where is the nearest cafe? ")).toEqual({
      command: named("location"),
      arg: "where is the nearest cafe?",
    });
    expect(commandOf("/locations")).toBeNull();
  });

  test("is sent as a message with the draft's files", () => {
    expect(dispatchOf("/location  near me? ")).toEqual({
      kind: "location",
      question: "near me?",
      files: true,
    });
    expect(dispatchOf("/location")).toEqual({
      kind: "location",
      question: "",
      files: true,
    });
    expect(dispatchOf("hello /location")).toEqual({
      kind: "message",
      files: true,
    });
    expect(dispatchOf("/compact please")).toEqual({
      kind: "message",
      files: true,
    });
    expect(dispatchOf("/rename Mine")).toEqual({
      kind: "command",
      named: { command: named("rename"), arg: "Mine" },
      files: false,
    });
  });

  test("Enter runs the bare word, where a required argument fills", () => {
    const location = named("location");
    expect(enterFills("/location", location)).toBe(false);
    expect(enterFills("/lo", location)).toBe(true);
    expect(enterFills("/location ", location)).toBe(false);
    expect(enterFills("/rename", named("rename"))).toBe(true);
    expect(enterFills("/rename ", named("rename"))).toBe(false);
    expect(enterFills("/compact", named("compact"))).toBe(false);
    expect(enterFills("/co", named("compact"))).toBe(true);
  });

  test("is never blocked", () => {
    const location = named("location");
    for (const started of [false, true]) {
      for (const running of [false, true]) {
        expect(commandBlock({ started, running }, location)).toBeNull();
      }
    }
  });

  test("is left out where the browser cannot share it", () => {
    expect(commandMatches("/", true, false).map((c) => c.name)).toEqual([
      "compact",
      "fork",
      "rename",
    ]);
    expect(commandMatches("/lo", true, false)).toEqual([]);
    expect(commandMatches("/", false, false).map((c) => c.name)).toEqual([
      "compact",
      "fork",
    ]);
  });
});

describe("the command list", () => {
  test("is ordered by name", () => {
    const names = COMMANDS.map((c) => c.name);
    expect(names).toEqual([...names].sort());
  });
});
