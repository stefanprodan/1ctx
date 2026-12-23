// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// How a command ends when a step threw or its sandbox went.

import type { Answer, Settled } from "../bash/index.ts";
import { KEPT_FAILED, KeptUnreadable } from "./baseline.ts";
import { refusal, StepFailure } from "./execs.ts";

// the words of a command the sandbox restarted before
export const UNRUN =
  "the sandbox restarted before the command ran, so it did not run: run it again";

// the words a command stopped by another's recycle ends with
export const RECYCLED =
  "the sandbox was recycled while the command ran, so it saved nothing";

export type Printed = Omit<Answer, "changes" | "refused">;

export type At = {
  phase: "mount" | "run";
  notice: string;
  printed?: Printed;
  // the command itself had ended, so what it printed stays
  finished: boolean;
};

export function failedEnd(error: unknown, recycled: boolean, at: At): Settled {
  const { phase, notice, printed, finished } = at;
  const failed = (words: string): Settled => ({
    ok: false,
    phase,
    cause: "error",
    notice,
    error: new Error(words),
  });
  const kept = (refused: string): Settled => ({
    ok: true,
    answer: { ...printed!, changes: null, refused },
  });
  if (recycled) return finished ? kept(RECYCLED) : failed(RECYCLED);
  if (error instanceof KeptUnreadable) return failed(KEPT_FAILED);
  if (error instanceof StepFailure) {
    if (finished) return kept(refusal(error));
    if (error.reason === "restarted") return failed(UNRUN);
  }
  return failed("the sandbox failed, so the command saved nothing");
}
