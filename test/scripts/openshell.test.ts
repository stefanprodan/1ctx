// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const script = readFileSync(join(root, "scripts/openshell.sh"), "utf8");

test("the SDK is the version of the gateway", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version = script.match(/^VERSION=(.+)$/m)?.[1];
  expect(manifest.devDependencies["@ai-openshell/sdk"]).toBe(version);
});

test("the gateway and its driver are pinned for the same targets", () => {
  const targets = (name: string) =>
    [
      ...script.matchAll(
        new RegExp(`^ +${name}-(\\S+)\\) echo [0-9a-f]{64} ;;$`, "gm"),
      ),
    ].map((match) => match[1]);
  expect(targets("gateway")).toHaveLength(3);
  expect(targets("driver-docker")).toEqual(targets("gateway"));
});
