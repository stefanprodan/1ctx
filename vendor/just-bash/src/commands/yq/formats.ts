/**
 * Format parsing and output for yq command
 *
 * Supports YAML, JSON, XML, INI, CSV, and TOML formats with conversion between them.
 */

import { XMLBuilder, XMLParser } from "fast-xml-parser";
import * as ini from "ini";
import Papa from "papaparse";
import * as TOML from "smol-toml";
import YAML from "yaml";
import { BoundedStringBuilder } from "../../bounded-builder.js";
import { utf8ByteLength } from "../../encoding.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { safeJsonParse } from "../../utils/json.js";
import type { QueryValue } from "../query-engine/index.js";
import { propsText } from "../query-engine/builtins/dialect-builtins.js";
import { formatJsonValue } from "../query-engine/json-output.js";
import {
  type SanitizeParsedDataLimits,
  sanitizeParsedData,
} from "../query-engine/safe-object.js";

export type InputFormat = "yaml" | "xml" | "json" | "ini" | "csv" | "toml";
// tsv and props are mikefarah's (1ctx yq)
export type OutputFormat =
  | "yaml"
  | "json"
  | "xml"
  | "ini"
  | "csv"
  | "tsv"
  | "props"
  | "toml";

const validInputFormats = [
  "yaml",
  "xml",
  "json",
  "ini",
  "csv",
  "toml",
] as const;
const validOutputFormats = [
  "yaml",
  "json",
  "xml",
  "ini",
  "csv",
  "tsv",
  "props",
  "toml",
] as const;

/**
 * Type guard to validate input format strings at runtime
 */
export function isValidInputFormat(value: unknown): value is InputFormat {
  return (
    typeof value === "string" &&
    validInputFormats.includes(value as InputFormat)
  );
}

/**
 * Type guard to validate output format strings at runtime
 */
export function isValidOutputFormat(value: unknown): value is OutputFormat {
  return (
    typeof value === "string" &&
    validOutputFormats.includes(value as OutputFormat)
  );
}

export interface FormatOptions {
  /** Input format (default: yaml) */
  inputFormat: InputFormat;
  /** Output format (default: yaml) */
  outputFormat: OutputFormat;
  /** Output raw strings without quotes (json only) */
  raw: boolean;
  /** Compact output (json only) */
  compact: boolean;
  /** Pretty print output */
  prettyPrint: boolean;
  /** Indentation level */
  indent: number;
  /** quote strings a YAML 1.1 reader would retype, for an in-place write (1ctx yq) */
  yaml11?: boolean;
  /** a top-level string printed as YAML without quotes, as mikefarah's --unwrapScalar (1ctx yq) */
  unwrapScalar?: boolean;
  /** XML attribute prefix (default: +@) */
  xmlAttributePrefix: string;
  /** XML text content name (default: +content) */
  xmlContentName: string;
  /** CSV delimiter (empty = auto-detect) */
  csvDelimiter: string;
  /** CSV has header row */
  csvHeader: boolean;
}

export const defaultFormatOptions: FormatOptions = {
  inputFormat: "yaml",
  outputFormat: "yaml",
  raw: false,
  compact: false,
  prettyPrint: false,
  indent: 2,
  unwrapScalar: true,
  xmlAttributePrefix: "+@",
  xmlContentName: "+content",
  csvDelimiter: "",
  csvHeader: true,
};

/**
 * Extract file extension (browser-compatible alternative to node:path extname)
 */
function getExtension(filename: string): string {
  const lastDot = filename.lastIndexOf(".");
  const lastSlash = Math.max(
    filename.lastIndexOf("/"),
    filename.lastIndexOf("\\"),
  );
  if (lastDot <= lastSlash + 1) return "";
  return filename.slice(lastDot);
}

/**
 * Detect input format from file extension
 */
export function detectFormatFromExtension(
  filename: string,
): InputFormat | null {
  const ext = getExtension(filename).toLowerCase();
  switch (ext) {
    case ".yaml":
    case ".yml":
      return "yaml";
    case ".json":
      return "json";
    case ".xml":
      return "xml";
    case ".ini":
      return "ini";
    case ".csv":
    case ".tsv":
      return "csv";
    case ".toml":
      return "toml";
    default:
      return null;
  }
}

/**
 * Parse CSV into array of objects (if header) or array of arrays
 */
function parseCsv(
  input: string,
  delimiter: string,
  hasHeader: boolean,
): unknown[] {
  const options = {
    delimiter: delimiter || undefined, // undefined triggers auto-detection
    skipEmptyLines: true,
  };
  const renamedHeaders = new Map<number, string>();
  if (hasHeader) {
    // Read the first nonempty row as data so we can reserve all of its
    // names before assigning suffixes, without Papa Parse warning on duplicates.
    Papa.parse<string[]>(input, {
      ...options,
      step({ data }, parser) {
        parser.abort();
        // Papa Parse strips a leading BOM from each header.
        const headers = data.map((header) => header.replace(/^\uFEFF/, ""));
        const usedNames = new Set(headers);
        const nextSuffix = new Map<string, number>();
        for (const [index, header] of headers.entries()) {
          let suffix = nextSuffix.get(header);
          if (suffix === undefined) {
            nextSuffix.set(header, 1);
            continue;
          }
          let candidate: string;
          do {
            candidate = `${header}_${suffix++}`;
          } while (usedNames.has(candidate));
          usedNames.add(candidate);
          nextSuffix.set(header, suffix);
          renamedHeaders.set(index, candidate);
        }
      },
    });
  }

  const result = Papa.parse(input, {
    ...options,
    header: hasHeader,
    dynamicTyping: true,
    // Papa Parse calls transformHeader twice. Returning the same name by
    // column index on both passes keeps the rename idempotent.
    transformHeader: (header, index) => renamedHeaders.get(index) ?? header,
  });
  return result.data;
}

/**
 * Format data as CSV
 */
function formatCsv(value: unknown, delimiter: string): string {
  if (!Array.isArray(value)) {
    value = [value];
  }
  // a list of scalars is one row, as mikefarah writes it; Papa refused it,
  // and a null is written as null, not an empty cell (1ctx yq query-dialect)
  const named = (cell: unknown) => (cell === null ? "null" : cell);
  const rows = (value as unknown[]).map((row) =>
    Array.isArray(row)
      ? row.map(named)
      : row !== null && typeof row === "object"
        ? Object.fromEntries(
            Object.entries(row as Record<string, unknown>).map(([k, v]) => [k, named(v)]),
          )
        : named(row),
  );
  value = rows.every((row) => row === null || typeof row !== "object") ? [rows] : rows;
  // Use comma as default for output (empty means auto-detect for input only)
  return Papa.unparse(value as unknown[], {
    delimiter: delimiter || ",",
    // mikefarah ends a row with a newline, not CRLF (1ctx yq)
    newline: "\n",
  });
}

// @banned-pattern-ignore: V8 call-stack invariant for third-party yaml parser recursion
const MAX_SAFE_YAML_NESTING_DEPTH = 256;

/**
 * Bound YAML nesting depth across flow collections (`[`, `{`), inline block
 * sequences (`- - - ...`), and increasing block indentation levels before
 * invoking the recursive YAML parser, which can otherwise overflow
 * V8's call stack on adversarial deeply nested inputs.
 */
// exported for the query engine's from_yaml and load (1ctx yq)
export function assertYamlNestingDepth(
  input: string,
  limits: SanitizeParsedDataLimits,
): void {
  const maxDepth = Math.min(
    limits.maxDepth ?? MAX_SAFE_YAML_NESTING_DEPTH,
    MAX_SAFE_YAML_NESTING_DEPTH,
  );
  const throwDepth = (): never => {
    throw new ExecutionLimitError(
      `query input depth limit exceeded (${maxDepth})`,
      "recursion",
    );
  };

  const indentStack: number[] = [];
  let flowDepth = 0;
  let indent = 0;
  let inlineDepth: number | null = 0;
  let blockScalar = false;
  const tokens = new YAML.Lexer().lex(input);
  for (const token of tokens) {
    const type = YAML.CST.tokenType(token);
    if (type === "block-scalar-header") blockScalar = true;
    if (type === "scalar") {
      // The next lexeme is the entire plain or block scalar, not syntax.
      tokens.next();
      if (blockScalar) {
        blockScalar = false;
        continue;
      }
    }
    if (type === "newline") {
      indent = 0;
      inlineDepth = 0;
      continue;
    }
    if (type === "space") {
      if (inlineDepth === 0) indent += token.length;
      continue;
    }
    if (type === "doc-mode" || type === "comment") continue;
    if (type === "flow-error-end") {
      flowDepth = 0;
      continue;
    }

    if (inlineDepth === 0 && flowDepth === 0) {
      while (
        indentStack.length > 0 &&
        indentStack[indentStack.length - 1] >= indent
      ) {
        indentStack.pop();
      }
      indentStack.push(indent);
      if (indentStack.length > maxDepth) throwDepth();
    }

    if (type === "flow-seq-start" || type === "flow-map-start") {
      flowDepth++;
      if (indentStack.length + flowDepth > maxDepth) throwDepth();
    } else if (type === "flow-seq-end" || type === "flow-map-end") {
      if (flowDepth > 0) flowDepth--;
    }

    // Count only leading chains of block indicators, e.g. `- -` or `? -`.
    if (
      flowDepth === 0 &&
      inlineDepth !== null &&
      (type === "seq-item-ind" ||
        type === "explicit-key-ind" ||
        type === "map-value-ind")
    ) {
      inlineDepth++;
      // The indentation stack already counts the first indicator on this line.
      if (indentStack.length + inlineDepth - 1 > maxDepth) throwDepth();
    } else {
      inlineDepth = null;
    }
  }
}

/**
 * Parse input data from the given format into a QueryValue
 */
export function parseInput(
  input: string,
  options: FormatOptions,
  limits: SanitizeParsedDataLimits = {},
): QueryValue {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const sanitize = (value: unknown): QueryValue =>
    sanitizeParsedData(value, limits);

  switch (options.inputFormat) {
    case "yaml":
      // SECURITY: bound nesting before parsing to avoid V8 stack overflow,
      // limit alias expansion (billion-laughs defense), and silence YAML warnings
      // so untrusted tags do not emit to host Node.js stderr.
      assertYamlNestingDepth(trimmed, limits);
      return sanitize(
        YAML.parse(trimmed, {
          maxAliasCount: 100,
          logLevel: "error",
          merge: true, // (1ctx yq)
        }),
      );

    case "json":
      return safeJsonParse(trimmed, limits);

    case "xml": {
      const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: options.xmlAttributePrefix,
        textNodeName: options.xmlContentName,
        // Keep values as strings to match real yq behavior
        parseAttributeValue: false,
        parseTagValue: false,
        trimValues: true,
        // SECURITY: Disable DOCTYPE entity processing to prevent entity expansion
        // attacks. External entities already throw, but disabling entirely is safer.
        processEntities: false,
        // Transform empty tags to null to match real yq
        tagValueProcessor: (_name, val) => (val === "" ? null : val),
      });
      return sanitize(parser.parse(trimmed));
    }

    case "ini":
      // SECURITY: sanitizeParsedData converts to null-prototype objects at boundary.
      return sanitize(ini.parse(trimmed));

    case "csv":
      // SECURITY: sanitizeParsedData converts to null-prototype objects at boundary.
      return sanitize(
        parseCsv(trimmed, options.csvDelimiter, options.csvHeader),
      );

    case "toml":
      // SECURITY: sanitizeParsedData converts to null-prototype objects at boundary.
      return sanitize(TOML.parse(trimmed));

    default: {
      const _exhaustive: never = options.inputFormat;
      throw new Error(`Invalid input format: ${_exhaustive}`);
    }
  }
}

/**
 * Parse all YAML documents from input (for slurp mode)
 */
export function parseAllYamlDocuments(
  input: string,
  limits: SanitizeParsedDataLimits = {},
  // the parsed documents, for a write that keeps their comments (1ctx yq)
  parsed?: YAML.Document[],
): QueryValue[] {
  const maxDocuments = limits.maxElements ?? 1_000_000;
  let documents = input.trim() ? 1 : 0;
  let lineStart = 0;
  while (lineStart < input.length) {
    const lineEnd = input.indexOf("\n", lineStart);
    const markerEnd = lineStart + 3;
    const next = input[markerEnd];
    if (
      lineStart > 0 &&
      input.startsWith("---", lineStart) &&
      (next === undefined ||
        next === "\n" ||
        next === "\r" ||
        next === " " ||
        next === "\t" ||
        next === "#")
    ) {
      documents++;
      if (documents > maxDocuments) {
        throw new ExecutionLimitError(
          `query input document limit exceeded (${maxDocuments})`,
          "array_elements",
        );
      }
    }
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }
  assertYamlNestingDepth(input, limits);
  // merge keys (<<: *base) are merged on read, as mikefarah reads them
  // (1ctx yq)
  const docs = YAML.parseAllDocuments(input, {
    logLevel: "error",
    merge: true,
  });
  if (!Array.isArray(docs)) return [];
  if (docs.length > maxDocuments) {
    throw new ExecutionLimitError(
      `query input document limit exceeded (${maxDocuments})`,
      "array_elements",
    );
  }
  const elementBudget = { used: docs.length };
  const values: QueryValue[] = [];
  if (parsed) {
    // each document again as text alone, for a write that keeps every
    // untouched scalar as written (1ctx yq)
    const text = YAML.parseAllDocuments(input, { schema: "failsafe" });
    if (Array.isArray(text)) parsed.push(...text);
  }
  for (const [index, doc] of docs.entries()) {
    // toJS keeps going past a syntax error; a broken document fails the
    // whole stream, so -i never writes a half-read file (1ctx yq)
    const problem = doc.errors[0];
    if (problem) {
      throw new Error(
        `document ${index + 1}: ${problem.message.split("\n")[0]}`,
      );
    }
    // mikefarah's parser takes %YAML on the first document alone, and our
    // writers would print it between two documents (1ctx yq-documents)
    if (index > 0 && doc.directives?.yaml.explicit) {
      throw new Error(
        `document ${index + 1}: found incompatible YAML document`,
      );
    }
    values.push(
      sanitizeParsedData(doc.toJS({ maxAliasCount: 100 }), {
        ...limits,
        elementBudget,
      }) as QueryValue,
    );
  }
  return values;
}

/**
 * The documents of a YAML stream parsed with the failsafe schema, every
 * scalar its source text, for a write or a print that keeps every
 * untouched node as written. Parsed only when a result needs it, since
 * the values were read already. (1ctx yq)
 */
export function parseFailsafeDocuments(input: string): YAML.Document[] {
  const docs = YAML.parseAllDocuments(input, { schema: "failsafe" });
  return Array.isArray(docs) ? docs : [];
}

/**
 * Extract front-matter from content
 * Front-matter is YAML/TOML/JSON at the start of a file between --- or +++ delimiters
 * Returns { frontMatter: parsed data, content: remaining content } or null if no front-matter
 */
export function extractFrontMatter(
  input: string,
  limits: SanitizeParsedDataLimits = {},
): { frontMatter: QueryValue; content: string } | null {
  const trimmed = input.trimStart();

  // YAML front-matter: starts with ---
  if (trimmed.startsWith("---")) {
    const endMatch = trimmed.slice(3).match(/\n---(\n|$)/);
    if (endMatch && endMatch.index !== undefined) {
      const yamlContent = trimmed.slice(3, endMatch.index + 3);
      const remaining = trimmed.slice(endMatch.index + 3 + endMatch[0].length);
      assertYamlNestingDepth(yamlContent, limits);
      return {
        frontMatter: sanitizeParsedData(
          YAML.parse(yamlContent, {
            maxAliasCount: 100,
            logLevel: "error",
            merge: true, // (1ctx yq)
          }),
          limits,
        ),
        content: remaining,
      };
    }
  }

  // TOML front-matter: starts with +++
  if (trimmed.startsWith("+++")) {
    const endMatch = trimmed.slice(3).match(/\n\+\+\+(\n|$)/);
    if (endMatch && endMatch.index !== undefined) {
      const tomlContent = trimmed.slice(3, endMatch.index + 3);
      const remaining = trimmed.slice(endMatch.index + 3 + endMatch[0].length);
      return {
        frontMatter: sanitizeParsedData(
          TOML.parse(tomlContent),
          limits,
        ) as QueryValue,
        content: remaining,
      };
    }
  }

  // JSON front-matter: starts with {{{ (less common)
  if (trimmed.startsWith("{{{")) {
    const endMatch = trimmed.slice(3).match(/\n}}}(\n|$)/);
    if (endMatch && endMatch.index !== undefined) {
      const jsonContent = trimmed.slice(3, endMatch.index + 3);
      const remaining = trimmed.slice(endMatch.index + 3 + endMatch[0].length);
      return {
        frontMatter: safeJsonParse(jsonContent, limits),
        content: remaining,
      };
    }
  }

  return null;
}

/**
 * Format a QueryValue for output in the given format
 */
export function formatOutput(
  value: QueryValue,
  options: FormatOptions,
  maxBytes: number = Number.MAX_SAFE_INTEGER,
): string {
  if (value === undefined) return "";

  // the string itself, its spaces and newlines kept, as mikefarah prints a
  // top-level scalar (1ctx yq)
  if (
    options.outputFormat === "yaml" &&
    typeof value === "string" &&
    options.unwrapScalar !== false
  ) {
    return new BoundedStringBuilder(
      maxBytes,
      "yq output",
      () =>
        new ExecutionLimitError(
          `output size limit exceeded (${maxBytes} bytes)`,
          "output_size",
        ),
    )
      .append(value)
      .build();
  }

  if (options.outputFormat !== "json") {
    assertExternalSerializationFits(value, options, maxBytes);
  }
  let serialized: string;
  switch (options.outputFormat) {
    case "yaml":
      serialized = YAML.stringify(value, {
        ...(options.yaml11 ? { compat: "yaml-1.1" as const } : {}),
        // mikefarah's -I0 and -I1 print with 4 and 2 (1ctx yq)
        indent: options.indent === 0 ? 4 : Math.max(options.indent, 2),
      }).trimEnd();
      break;

    case "json": {
      return formatJsonValue(value, maxBytes, {
        // -I0 is one line, as mikefarah's -o json -I0 (1ctx yq)
        compact: options.compact || options.indent === 0,
        raw: options.raw,
        indent: options.indent,
      });
    }

    case "xml": {
      if (value === null) {
        serialized = "";
        break;
      }
      const builder = new XMLBuilder({
        ignoreAttributes: false,
        attributeNamePrefix: options.xmlAttributePrefix,
        textNodeName: options.xmlContentName,
        format: options.prettyPrint || !options.compact,
        indentBy: " ".repeat(options.indent),
      });
      serialized = builder.build(value);
      break;
    }

    case "ini": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        serialized = "";
        break;
      }
      serialized = ini.stringify(value as Record<string, unknown>);
      break;
    }

    case "csv":
      serialized = formatCsv(value, options.csvDelimiter);
      break;

    case "tsv":
      serialized = formatCsv(value, "\t");
      break;

    case "props":
      serialized = propsText(
        value,
        new BoundedStringBuilder(maxBytes, "yq output"),
      ).trimEnd();
      break;

    case "toml": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        serialized = "";
        break;
      }
      serialized = TOML.stringify(value as Record<string, unknown>);
      break;
    }

    default:
      throw new Error(`Unknown output format: ${options.outputFormat}`);
  }
  const bounded = new BoundedStringBuilder(
    maxBytes,
    "yq output",
    () =>
      new ExecutionLimitError(
        `output size limit exceeded (${maxBytes} bytes)`,
        "output_size",
      ),
  );
  return bounded.append(serialized).build();
}

/** The value as YAML within `maxBytes`, for the query engine (1ctx yq) */
export function boundedYaml(value: QueryValue, maxBytes: number): string {
  const options = { ...defaultFormatOptions, outputFormat: "yaml" as const };
  assertExternalSerializationFits(value, options, maxBytes);
  return YAML.stringify(value, { indent: 2 });
}

/**
 * External format libraries construct their result eagerly. Prove a deliberately
 * conservative expansion bound before invoking them so a tiny configured output
 * limit cannot still permit a large temporary serialization.
 */
function assertExternalSerializationFits(
  value: QueryValue,
  options: FormatOptions,
  maxBytes: number,
): void {
  const escapeFactor =
    options.outputFormat === "yaml" || options.outputFormat === "toml" ? 6 : 2;
  const active = new WeakSet<object>();
  type Frame =
    | { kind: "exit"; value: object }
    | { kind: "value"; value: unknown; depth: number; labelBytes: number };
  const pending: Frame[] = [{ kind: "value", value, depth: 0, labelBytes: 0 }];
  let estimated = 0;
  const add = (bytes: number): void => {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > maxBytes - estimated
    ) {
      throw new ExecutionLimitError(
        `output size limit exceeded (${maxBytes} bytes)`,
        "output_size",
      );
    }
    estimated += bytes;
  };

  while (pending.length > 0) {
    const frame = pending.pop();
    if (!frame) break;
    if (frame.kind === "exit") {
      active.delete(frame.value);
      continue;
    }
    const { value: current, depth, labelBytes } = frame;
    if (depth > MAX_SAFE_YAML_NESTING_DEPTH) {
      throw new ExecutionLimitError(
        `query serialization depth limit exceeded (${MAX_SAFE_YAML_NESTING_DEPTH})`,
        "recursion",
      );
    }
    if (typeof current === "string") {
      add(labelBytes + depth * options.indent);
      add(utf8ByteLength(current) * (depth === 0 ? 1 : escapeFactor));
      continue;
    }
    if (current === null || typeof current !== "object") {
      add(
        labelBytes + depth * options.indent + utf8ByteLength(String(current)),
      );
      continue;
    }
    add(32 + labelBytes + depth * options.indent);
    if (current instanceof Date) {
      add(utf8ByteLength(current.toISOString()) * escapeFactor);
      continue;
    }
    if (active.has(current)) {
      throw new Error("cyclic value cannot be formatted");
    }
    active.add(current);
    pending.push({ kind: "exit", value: current });
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) {
        pending.push({
          kind: "value",
          value: current[index],
          depth: depth + 1,
          labelBytes,
        });
      }
      continue;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index];
      const keyBytes = utf8ByteLength(key);
      add(keyBytes * escapeFactor);
      pending.push({
        kind: "value",
        value: record[key],
        depth: depth + 1,
        labelBytes: keyBytes,
      });
    }
  }
}
