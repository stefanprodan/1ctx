/**
 * AWK Field Operations
 *
 * Handles $0, $1, $2, etc. field access and modification.
 */

import { utf8ByteLength } from "../../../encoding.js";
import { ExecutionLimitError } from "../../../interpreter/errors.js";
import type { UserRegex } from "../../../regex/index.js";
import { awkRegex } from "../regex.js";
import type { AwkRuntimeContext } from "./context.js";
import { toStr } from "./type-coercion.js";
import type { AwkValue } from "./types.js";

/** (1ctx awk) An FS or split separator, classified as gawk does. */
export type FieldSeparator =
  | { kind: "space" }
  | { kind: "chars" }
  | { kind: "char"; char: string }
  | { kind: "regex"; regex: UserRegex };

export const SPACE_SEPARATOR: FieldSeparator = { kind: "space" };

export function compileSeparator(fs: string): FieldSeparator {
  if (fs === " ") return SPACE_SEPARATOR;
  if (fs === "") return { kind: "chars" };
  if (fs.length === 1) return { kind: "char", char: fs };
  return { kind: "regex", regex: awkRegex(fs) };
}

/** (1ctx awk) The fields and separators that gawk's split() returns. */
export interface SplitText {
  fields: string[];
  seps: Map<number, string>;
}

const SPACE_RUN = /[ \t\n]+/g;

export function splitText(
  text: string,
  sep: FieldSeparator,
  limit = Number.POSITIVE_INFINITY,
): SplitText {
  const fields: string[] = [];
  const seps = new Map<number, string>();
  const push = (field: string, separator?: string): boolean => {
    if (fields.length >= limit) return false;
    fields.push(field);
    if (separator !== undefined) seps.set(fields.length, separator);
    return true;
  };
  if (sep.kind === "space") {
    SPACE_RUN.lastIndex = 0;
    let pos = 0;
    for (let match = SPACE_RUN.exec(text); match; match = SPACE_RUN.exec(text)) {
      if (match.index === 0) seps.set(0, match[0]);
      else if (!push(text.slice(pos, match.index), match[0])) break;
      pos = match.index + match[0].length;
    }
    if (pos < text.length && push(text.slice(pos))) seps.delete(fields.length);
    return { fields, seps };
  }
  if (text === "") return { fields, seps };
  if (sep.kind === "chars") {
    for (const char of text) if (!push(char)) break;
    return { fields, seps };
  }
  let pos = 0;
  let from = 0;
  for (;;) {
    const match = sep.kind === "regex" ? sep.regex.scan(text, from) : null;
    const start = sep.kind === "char" ? text.indexOf(sep.char, from) : match?.start ?? -1;
    const end = sep.kind === "char" ? start + 1 : match?.end ?? -1;
    if (start < 0) break;
    if (end === start) {
      from = start + 1;
      if (from <= text.length) continue;
      break;
    }
    if (!push(text.slice(pos, start), text.slice(start, end))) break;
    pos = end;
    from = end;
  }
  push(text.slice(pos));
  return { fields, seps };
}

/**
 * Split a line into fields based on the field separator.
 * Stops one field past maxArrayElements so oversized records are rejected
 * without materializing every field.
 * (1ctx awk) Paragraph mode also treats a newline as a separator.
 */
export function splitFields(ctx: AwkRuntimeContext, line: string): string[] {
  // Empty line always has 0 fields in AWK
  if (line === "") {
    return [];
  }
  const max = ctx.maxArrayElements;
  const paragraph =
    ctx.RS === "" && ctx.fieldSep.kind !== "space" && ctx.fieldSep.kind !== "chars";
  const fields: string[] = [];
  for (const part of paragraph ? line.split("\n") : [line]) {
    // String.prototype.split treats its limit as a uint32, so leave huge or
    // unlimited maxima unbounded rather than letting them wrap
    const limit = max < 0xfffffffe ? max - fields.length + 1 : undefined;
    // a loop, not a spread: a spread of 700k fields overflows the stack
    for (const field of splitText(part, ctx.fieldSep, limit).fields) {
      fields.push(field);
    }
    if (fields.length > max) {
      throw new ExecutionLimitError(
        `field count limit exceeded (${max})`,
        "array_elements",
      );
    }
  }
  return fields;
}

/**
 * Grow the fields array to at least `count` entries, padding with "".
 * Rejects growth beyond maxArrayElements (or a non-finite count, even when
 * the limit is Infinity) before allocating.
 */
export function ensureFieldCount(ctx: AwkRuntimeContext, count: number): void {
  if (Number.isFinite(count) && count <= ctx.fields.length) return;
  if (!Number.isFinite(count) || count > ctx.maxArrayElements) {
    throw new ExecutionLimitError(
      `field count limit exceeded (${ctx.maxArrayElements})`,
      "array_elements",
    );
  }
  // The padded record needs at least count - 1 separators, so reject growth
  // that could never be rebuilt before allocating the padding
  if (
    ctx.maxOutputSize > 0 &&
    (count - 1) * utf8ByteLength(ctx.OFS) > ctx.maxOutputSize
  ) {
    throw recordSizeError(ctx);
  }
  while (ctx.fields.length < count) {
    ctx.fields.push("");
  }
}

function recordSizeError(ctx: AwkRuntimeContext): ExecutionLimitError {
  return new ExecutionLimitError(
    `record size limit exceeded (${ctx.maxOutputSize} bytes)`,
    "string_length",
  );
}

/**
 * Rebuild $0 from the fields array, checking the joined size first.
 */
export function rebuildLine(ctx: AwkRuntimeContext): void {
  if (ctx.maxOutputSize > 0) {
    let size = Math.max(0, ctx.fields.length - 1) * utf8ByteLength(ctx.OFS);
    for (const field of ctx.fields) {
      size += utf8ByteLength(field);
      if (size > ctx.maxOutputSize) break;
    }
    if (size > ctx.maxOutputSize) {
      throw recordSizeError(ctx);
    }
  }
  ctx.line = ctx.fields.join(ctx.OFS);
}

/**
 * Get a field value by index.
 * $0 is the whole line, $1 is first field, etc.
 */
export function getField(ctx: AwkRuntimeContext, index: number): AwkValue {
  if (index === 0) {
    return ctx.line;
  }
  // (1ctx awk) gawk's fatal error
  if (index < 0) throw new Error(`attempt to access field ${index}`);
  if (index > ctx.fields.length) {
    return "";
  }
  return ctx.fields[index - 1] ?? "";
}

/**
 * Set a field value by index.
 * Setting $0 re-splits the line. Setting other fields rebuilds $0.
 */
export function setField(
  ctx: AwkRuntimeContext,
  index: number,
  value: AwkValue,
): void {
  if (index === 0) {
    // Setting $0 re-splits the line
    ctx.line = toStr(ctx, value);
    ctx.fields = splitFields(ctx, ctx.line);
    ctx.NF = ctx.fields.length;
  } else if (index < 0) {
    // (1ctx awk) gawk's fatal error
    throw new Error(`attempt to access field ${index}`);
  } else {
    // Extend fields array if needed
    ensureFieldCount(ctx, index);
    ctx.fields[index - 1] = toStr(ctx, value);
    ctx.NF = ctx.fields.length;
    // Rebuild $0 from fields
    rebuildLine(ctx);
  }
}

/**
 * Update context with a new line (used when processing input).
 */
export function setCurrentLine(ctx: AwkRuntimeContext, line: string): void {
  ctx.line = line;
  ctx.fields = splitFields(ctx, line);
  ctx.NF = ctx.fields.length;
}

/**
 * Update field separator and recompile regex.
 */
export function setFieldSeparator(ctx: AwkRuntimeContext, fs: string): void {
  ctx.fieldSep = compileSeparator(fs);
  ctx.FS = fs;
}
