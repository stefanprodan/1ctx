/**
 * AWK Type Conversion Helpers
 *
 * Pure functions for type conversion and truthiness checking.
 */

import { rethrowFatalExecutionError } from "../../../fatal-execution-error.js";
import { createUserRegex } from "../../../regex/index.js";
import { numberToString } from "../format.js";
import type { AwkValue } from "./types.js";

/**
 * Check if a value is truthy in AWK.
 * - Numbers: truthy if non-zero
 * - Empty string: falsy
 * - String "0": falsy (canonical string representation of zero)
 * - All other non-empty strings: truthy (including "00", "0.0", etc.)
 */
export function isTruthy(val: AwkValue): boolean {
  if (typeof val === "number") {
    return val !== 0;
  }
  // Empty string is always falsy
  if (val === "") {
    return false;
  }
  // Only the exact string "0" is falsy (canonical representation of zero)
  // Other numeric-looking strings like "00", "0.0" are truthy as strings
  if (val === "0") {
    return false;
  }
  // All other non-empty strings are truthy
  return true;
}

/**
 * Convert an AWK value to a number.
 * Strings are parsed as floats, empty/non-numeric strings become 0.
 */
export function toNumber(val: AwkValue): number {
  if (typeof val === "number") return val;
  const n = parseFloat(val);
  return Number.isNaN(n) ? 0 : n;
}

/**
 * Convert an AWK value to a string.
 * (1ctx awk) A whole number is its exact integer, any other number goes
 * through CONVFMT, as gawk converts them.
 */
export function toAwkString(val: AwkValue, convfmt = "%.6g"): string {
  if (typeof val === "string") return val;
  return numberToString(val, convfmt);
}

/** (1ctx awk) toAwkString under the running program's CONVFMT. */
export function toStr(ctx: { CONVFMT: string }, val: AwkValue): string {
  return typeof val === "string" ? val : numberToString(val, ctx.CONVFMT);
}

/**
 * Check if a value looks like a number for comparison purposes.
 */
export function looksLikeNumber(val: AwkValue): boolean {
  if (typeof val === "number") return true;
  const s = String(val).trim();
  if (s === "") return false;
  return !Number.isNaN(Number(s));
}

/**
 * Test if a string matches a regex pattern.
 */
export function matchRegex(pattern: string, text: string): boolean {
  try {
    return createUserRegex(pattern).test(text);
  } catch (error) {
    rethrowFatalExecutionError(error);
    return false;
  }
}
