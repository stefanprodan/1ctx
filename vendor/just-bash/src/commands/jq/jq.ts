/**
 * jq - RuntimeCommand-line JSON processor
 *
 * Full jq implementation with proper parser and evaluator.
 */

import { decodeBytesToUtf8 } from "../../encoding.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { sanitizeErrorMessage } from "../../fs/sanitize-error.js";
import { processEnv } from "../../helpers/env.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../../interpreter/errors.js";
import {
  assertDefenseContext,
  awaitWithDefenseContext,
} from "../../security/defense-context.js";
import { SecurityViolationError } from "../../security/defense-in-depth-box.js";
import type {
  ExecResult,
  RuntimeCommand,
  RuntimeCommandContext,
} from "../../types.js";
import { readFiles } from "../../utils/file-reader.js";
import { safeJsonParse } from "../../utils/json.js";
import { hasHelpFlag, showHelp, unknownOption } from "../help.js";
import { utf8ByteLength } from "../printf/escapes.js";
import {
  type EvaluateOptions,
  evaluate,
  parse,
  type QueryValue,
} from "../query-engine/index.js";
import { formatJsonValue } from "../query-engine/json-output.js";
import { getValueDepth } from "../query-engine/value-operations.js";

function escapeControlChar(char: string): string {
  switch (char) {
    case "\b":
      return "\\b";
    case "\f":
      return "\\f";
    case "\n":
      return "\\n";
    case "\r":
      return "\\r";
    case "\t":
      return "\\t";
    default:
      return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  }
}

function sanitizeJsonControlChars(input: string): string {
  let output = "";
  let inString = false;
  let isEscaped = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (isEscaped) {
      output += char;
      isEscaped = false;
      continue;
    }

    if (char === "\\") {
      output += char;
      isEscaped = true;
      continue;
    }

    if (char === '"') {
      output += char;
      inString = !inString;
      continue;
    }

    if (inString && char.charCodeAt(0) <= 0x1f) {
      output += escapeControlChar(char);
      continue;
    }

    output += char;
  }

  return output;
}

function parseJsonSlice(
  input: string,
  startPos: number,
  endPos: number,
  limits: { maxDepth: number; maxElements: number },
): unknown {
  return safeJsonParse(
    sanitizeJsonControlChars(input.slice(startPos, endPos)),
    limits,
  );
}

/**
 * Parse a JSON stream (concatenated JSON values).
 * Real jq can handle `{...}{...}` or `{...}\n{...}` or pretty-printed concatenated JSONs.
 */
function parseJsonStream(
  input: string,
  limits: { maxDepth: number; maxElements: number },
  // the values before a parse error stay here, for -n's input (1ctx jq-inputs)
  results: unknown[] = [],
): unknown[] {
  const appendResult = (value: unknown): void => {
    if (results.length >= limits.maxElements) {
      throw new ExecutionLimitError(
        `query result element limit exceeded (${limits.maxElements})`,
        "array_elements",
      );
    }
    results.push(value);
  };
  let pos = 0;
  const len = input.length;

  while (pos < len) {
    // Skip whitespace
    while (pos < len && /\s/.test(input[pos])) pos++;
    if (pos >= len) break;

    const startPos = pos;
    const char = input[pos];

    if (char === "{" || char === "[") {
      // Parse object or array by finding matching close bracket
      const bracketStack: string[] = [char === "{" ? "}" : "]"];
      let inString = false;
      let isEscaped = false;
      pos++;

      while (pos < len && bracketStack.length > 0) {
        const c = input[pos];
        if (isEscaped) {
          isEscaped = false;
        } else if (c === "\\") {
          isEscaped = true;
        } else if (c === '"') {
          inString = !inString;
        } else if (!inString) {
          if (c === "{" || c === "[") {
            bracketStack.push(c === "{" ? "}" : "]");
            if (bracketStack.length > limits.maxDepth) {
              throw new ExecutionLimitError(
                `query depth limit exceeded (${limits.maxDepth})`,
                "recursion",
              );
            }
          } else if (c === "}" || c === "]") {
            if (bracketStack.pop() !== c) {
              throw new Error(`Mismatched JSON delimiter at position ${pos}`);
            }
          }
        }
        pos++;
      }

      if (bracketStack.length !== 0) {
        throw new Error(
          `Unexpected end of JSON input at position ${pos} (unclosed ${char})`,
        );
      }

      appendResult(parseJsonSlice(input, startPos, pos, limits));
    } else if (char === '"') {
      // Parse string
      let isEscaped = false;
      pos++;
      while (pos < len) {
        const c = input[pos];
        if (isEscaped) {
          isEscaped = false;
        } else if (c === "\\") {
          isEscaped = true;
        } else if (c === '"') {
          pos++;
          break;
        }
        pos++;
      }
      appendResult(parseJsonSlice(input, startPos, pos, limits));
    } else if (char === "-" || (char >= "0" && char <= "9")) {
      // Parse number
      while (pos < len && /[\d.eE+-]/.test(input[pos])) pos++;
      appendResult(parseJsonSlice(input, startPos, pos, limits));
    } else if (input.slice(pos, pos + 4) === "true") {
      appendResult(true);
      pos += 4;
    } else if (input.slice(pos, pos + 5) === "false") {
      appendResult(false);
      pos += 5;
    } else if (input.slice(pos, pos + 4) === "null") {
      appendResult(null);
      pos += 4;
    } else {
      // Try to provide context about what we found
      const context = input.slice(pos, pos + 10);
      throw new Error(
        `Invalid JSON at position ${startPos}: unexpected '${context.split(/\s/)[0]}'`,
      );
    }
  }

  return results;
}

/**
 * Error result for external-argument option parsing failures.
 * jq uses exit code 2 for command-line option errors.
 */
function jqArgError(message: string): ExecResult {
  // with jq's pointer to its help (1ctx jq-inputs)
  return {
    stdout: "",
    stderr: `jq: ${message}\n${JQ_USAGE_HINT}`,
    exitCode: 2,
  };
}

const JQ_USAGE_HINT =
  "Use jq --help for help with command-line options,\nor see the jq manpage, or online docs at https://jqlang.org\n";

const jqHelp = {
  name: "jq",
  summary: "command-line JSON processor",
  usage: "jq [OPTIONS] FILTER [FILE...]",
  options: [
    "-R, --raw-input   read each line as string instead of JSON",
    "-r, --raw-output  output strings without quotes",
    "-c, --compact-output  compact instead of pretty-printed output",
    "-e, --exit-status set exit status based on output",
    "-s, --slurp       read entire input into array",
    "-n, --null-input  don't read any input",
    "-j, --join-output don't print newlines after each output",
    "-a, --ascii       force ASCII output",
    "-S, --sort-keys   sort object keys",
    "-f, --from-file   read the filter from the first file argument", // (1ctx jq-inputs)
    "-C, --color       colorize output (ignored)",
    "-M, --monochrome  monochrome output (ignored)",
    "    --tab         use tabs for indentation",
    "    --arg NAME VALUE      bind $NAME to the string VALUE",
    "    --argjson NAME JSON   bind $NAME to the JSON-decoded value JSON",
    "    --rawfile NAME FILE   bind $NAME to the raw contents of FILE",
    "    --slurpfile NAME FILE bind $NAME to the array of JSON values in FILE",
    "    --args        remaining arguments are string positional args ($ARGS.positional)",
    "    --jsonargs    remaining arguments are JSON positional args ($ARGS.positional)",
    "-V, --version     show the version and exit",
    "    --help        display this help and exit",
  ],
};

const JQ_VERSION =
  "jq-1.8.2 (just-bash, compatible)\n" +
  "A sandboxed jq that answers as jq 1.8.2 does; see jq --help.\n";

export const jqCommand: RuntimeCommand = {
  name: "jq",

  async execute(
    args: string[],
    ctx: RuntimeCommandContext,
  ): Promise<ExecResult> {
    assertDefenseContext(ctx.requireDefenseContext, "jq", "execution entry");
    const withDefenseContext = <T>(
      phase: string,
      op: () => Promise<T>,
    ): Promise<T> =>
      awaitWithDefenseContext(ctx.requireDefenseContext, "jq", phase, op);

    if (hasHelpFlag(args)) return showHelp(jqHelp);

    let raw = false;
    let rawInput = false;
    let compact = false;
    let exitStatus = false;
    let slurp = false;
    let nullInput = false;
    let joinOutput = false;
    let sortKeys = false;
    let useTab = false;
    // (1ctx jq-inputs)
    let stream = false;
    let ascii = false;
    let nulOutput = false;
    let indent = 2;
    let fromFile = false; // (1ctx jq-inputs)
    let filter = ".";
    let filterSet = false;
    let positionalMode: "none" | "args" | "jsonargs" = "none";
    const files: string[] = [];
    const namedArgs = new Map<string, QueryValue>();
    const positionalArgs: QueryValue[] = [];
    const fileBindings: {
      name: string;
      file: string;
      mode: "raw" | "slurp";
    }[] = [];
    const jsonLimits = {
      maxDepth: ctx.limits.maxQueryDepth,
      maxElements: ctx.limits.maxQueryElements,
    };

    const operand = (a: string): ExecResult | undefined => {
      if (!filterSet) {
        // The first non-option token is always the filter, even when a
        // positional mode has already been enabled by --args/--jsonargs.
        filter = a;
        filterSet = true;
      } else if (positionalMode === "args") {
        positionalArgs.push(a);
      } else if (positionalMode === "jsonargs") {
        let parsed: unknown[];
        try {
          parsed = parseJsonStream(a.trim(), jsonLimits);
        } catch (e) {
          rethrowFatalExecutionError(e);
          return jqArgError("invalid JSON text passed to --jsonargs");
        }
        if (parsed.length !== 1) {
          return jqArgError("invalid JSON text passed to --jsonargs");
        }
        positionalArgs.push(parsed[0] as QueryValue);
      } else {
        files.push(a);
      }
      return undefined;
    };

    let optionsEnded = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      // (1ctx end-of-options) `--` ends the options, as in jq 1.8
      if (optionsEnded || a === "--") {
        const error = optionsEnded ? operand(a) : undefined;
        if (error) return error;
        optionsEnded = true;
        continue;
      }
      if (a === "-R" || a === "--raw-input") rawInput = true;
      else if (a === "-r" || a === "--raw-output") raw = true;
      else if (a === "-c" || a === "--compact-output") compact = true;
      else if (a === "-e" || a === "--exit-status") exitStatus = true;
      else if (a === "-s" || a === "--slurp") slurp = true;
      else if (a === "-n" || a === "--null-input") nullInput = true;
      else if (a === "-j" || a === "--join-output") joinOutput = true;
      else if (a === "-a" || a === "--ascii-output" || a === "--ascii") {
        ascii = true;
      } else if (a === "-S" || a === "--sort-keys") sortKeys = true;
      else if (a === "--stream") stream = true;
      else if (a === "--raw-output0") nulOutput = true;
      // (1ctx jq-inputs) a flag, as in jq: the first operand is the file
      else if (a === "-f" || a === "--from-file") fromFile = true;
      else if (a === "--indent") {
        // jq's range, -1 is a tab, and the last of --indent, --tab and -c
        // wins (1ctx jq-inputs)
        if (args[i + 1] === undefined) {
          return jqArgError("--indent takes one parameter");
        }
        const n = Number(args[i + 1]);
        if (!/^[+-]?\d+$/.test(args[i + 1]) || n < -1 || n > 7) {
          return jqArgError("--indent takes a number between -1 and 7");
        }
        useTab = n === -1;
        if (n !== -1) indent = n;
        compact = false;
        i += 1;
      }
      else if (a === "-C" || a === "--color") {
        /* ignored */
      } else if (a === "-M" || a === "--monochrome") {
        /* ignored */
      } else if (a === "--tab") {
        useTab = true;
        compact = false;
      }
      else if (a === "--arg") {
        const name = args[i + 1];
        const value = args[i + 2];
        if (name === undefined || value === undefined) {
          return jqArgError(
            "--arg takes two parameters (e.g. --arg varname value)",
          );
        }
        namedArgs.set(name, value);
        i += 2;
      } else if (a === "--argjson") {
        const name = args[i + 1];
        const json = args[i + 2];
        if (name === undefined || json === undefined) {
          return jqArgError(
            "--argjson takes two parameters (e.g. --argjson varname text)",
          );
        }
        let parsed: unknown[];
        try {
          parsed = parseJsonStream(json.trim(), jsonLimits);
        } catch (e) {
          rethrowFatalExecutionError(e);
          return jqArgError("invalid JSON text passed to --argjson");
        }
        if (parsed.length !== 1) {
          return jqArgError("invalid JSON text passed to --argjson");
        }
        namedArgs.set(name, parsed[0]);
        i += 2;
      } else if (a === "--rawfile") {
        const name = args[i + 1];
        const file = args[i + 2];
        if (name === undefined || file === undefined) {
          return jqArgError(
            "--rawfile takes two parameters (e.g. --rawfile varname filename)",
          );
        }
        fileBindings.push({ name, file, mode: "raw" });
        i += 2;
      } else if (a === "--slurpfile") {
        const name = args[i + 1];
        const file = args[i + 2];
        if (name === undefined || file === undefined) {
          return jqArgError(
            "--slurpfile takes two parameters (e.g. --slurpfile varname filename)",
          );
        }
        fileBindings.push({ name, file, mode: "slurp" });
        i += 2;
      } else if (a === "--args") {
        // Remaining non-option tokens (after the filter) become string
        // positional args instead of input files.
        positionalMode = "args";
      } else if (a === "--jsonargs") {
        // Remaining non-option tokens (after the filter) are JSON-parsed and
        // become positional args instead of input files.
        positionalMode = "jsonargs";
      } else if (a === "--version" || a === "-V") {
        // (1ctx jq-version) jq's own line first, so a script reading it works
        return { stdout: JQ_VERSION, stderr: "", exitCode: 0 };
      } else if (a === "-") files.push("-");
      else if (a.startsWith("--")) return unknownOption("jq", a);
      else if (a.startsWith("-")) {
        for (const c of a.slice(1)) {
          if (c === "R") rawInput = true;
          else if (c === "r") raw = true;
          else if (c === "c") compact = true;
          else if (c === "e") exitStatus = true;
          else if (c === "s") slurp = true;
          else if (c === "n") nullInput = true;
          else if (c === "j") joinOutput = true;
          else if (c === "a") ascii = true;
          else if (c === "S") sortKeys = true;
          else if (c === "f") fromFile = true; // (1ctx jq-inputs)
          else if (c === "C") {
            /* ignored */
          } else if (c === "M") {
            /* ignored */
          } else return unknownOption("jq", `-${c}`);
        }
      } else {
        const error = operand(a);
        if (error) return error;
      }
    }

    // (1ctx jq-inputs) -f reads the filter from the first operand, and
    // without one prints the usage, never running the "." default
    if (fromFile) {
      if (!filterSet) {
        return { stdout: "", stderr: showHelp(jqHelp).stdout, exitCode: 2 };
      }
      const result = await withDefenseContext("filter file read", () =>
        readFiles(ctx, [filter], { cmdName: "jq", stopOnError: true }),
      );
      if (result.exitCode !== 0 || !result.files[0]) {
        return {
          stdout: "",
          stderr: result.stderr.replace(/^jq: /, "jq: Could not open "),
          exitCode: 2,
        };
      }
      filter = decodeBytesToUtf8(result.files[0].content);
    }

    // Read files bound via --rawfile/--slurpfile through the shared file
    // reader so they get the same security posture as normal input files.
    if (fileBindings.length > 0) {
      const result = await withDefenseContext("arg file read", () =>
        readFiles(
          ctx,
          fileBindings.map((b) => b.file),
          { cmdName: "jq", stopOnError: true },
        ),
      );
      if (result.exitCode !== 0) {
        return { stdout: "", stderr: result.stderr, exitCode: 2 };
      }
      for (let b = 0; b < fileBindings.length; b++) {
        const { name, mode } = fileBindings[b];
        const text = decodeBytesToUtf8(result.files[b].content);
        if (mode === "raw") {
          namedArgs.set(name, text);
        } else {
          const trimmed = text.trim();
          try {
            namedArgs.set(
              name,
              trimmed ? parseJsonStream(trimmed, jsonLimits) : [],
            );
          } catch (e) {
            rethrowFatalExecutionError(e);
            return jqArgError("invalid JSON text passed to --slurpfile");
          }
        }
      }
    }

    // Build list of inputs: stdin or files. jq parses JSON, so the input
    // bytes are decoded to UTF-8 before parsing — without this, multi-byte
    // sequences inside string values get re-encoded twice and emit mojibake.
    let inputs: { source: string; content: string; missing?: string }[] = [];
    // -n still reads them, for input and inputs, and a file that cannot be
    // read is told only when input reaches it, as jq does (1ctx jq-inputs)
    if (files.length === 0 || (files.length === 1 && files[0] === "-")) {
      inputs.push({ source: "stdin", content: decodeBytesToUtf8(ctx.stdin) });
    } else if (nullInput) {
      for (const file of files) {
        const result = await withDefenseContext("file read", () =>
          readFiles(ctx, [file], { cmdName: "jq", stopOnError: true }),
        );
        const read = result.files[0];
        inputs.push(
          result.exitCode !== 0 || !read
            ? {
                source: file,
                content: "",
                missing: result.stderr.replace(
                  /^jq: /,
                  "jq: error: Could not open file ",
                ),
              }
            : {
                source: read.filename || "stdin",
                content: decodeBytesToUtf8(read.content),
              },
        );
      }
    } else {
      // Read all files in parallel using shared utility
      const result = await withDefenseContext("file read", () =>
        readFiles(ctx, files, {
          cmdName: "jq",
          stopOnError: true,
        }),
      );
      if (result.exitCode !== 0) {
        return {
          stdout: "",
          stderr: result.stderr,
          exitCode: 2, // jq uses exit code 2 for file errors
        };
      }
      inputs = result.files.map((f) => ({
        source: f.filename || "stdin",
        content: decodeBytesToUtf8(f.content),
      }));
    }

    try {
      const ast = parse(filter, {
        maxDepth: ctx.limits.maxQueryDepth,
        maxTokens: ctx.limits.maxQueryTokens,
        maxSourceLength: ctx.limits.maxStringLength,
      });
      let values: QueryValue[] = [];

      // debug and stderr write here, and an input's error is told here
      // while the next input still runs, as jq goes on; the exit status is
      // the last input's (1ctx jq-stderr)
      const stderrParts: string[] = [];
      let stderrBytes = 0;
      let lastFailed = false;
      // under -n: a file input could not read, and the input last reached,
      // which an error names (1ctx jq-inputs)
      let fileFailed = false;
      let current: string | null = null;
      const evalOptions: EvaluateOptions = {
        limits: ctx.limits
          ? {
              maxIterations: ctx.limits.maxJqIterations,
              maxStringLength: ctx.limits.maxStringLength,
              maxOutputSize: ctx.limits.maxOutputSize,
              maxArrayElements: ctx.limits.maxQueryElements,
              maxDepth: ctx.limits.maxQueryDepth,
            }
          : undefined,
        // (1ctx exported-env) $ENV and env hold the exported variables only
        env: processEnv(ctx),
        namedArgs,
        positionalArgs,
        coverage: ctx.coverage,
        requireDefenseContext: ctx.requireDefenseContext,
        budget: { operations: 0, callDepth: 0 },
        log: (text) => {
          stderrBytes += utf8ByteLength(text);
          if (stderrBytes > ctx.limits.maxOutputSize) {
            throw new ExecutionLimitError(
              `output size limit exceeded (${ctx.limits.maxOutputSize} bytes)`,
              "string_length",
            );
          }
          stderrParts.push(text);
        },
      };
      const run = (input: QueryValue, source: string | null): void => {
        try {
          appendValues(
            values,
            evaluate(input, ast, {
              ...evalOptions,
              source: {
                document: 0,
                file: 0,
                filename: source,
                loads: new Map(),
              },
            }),
          );
          lastFailed = false;
        } catch (e) {
          rethrowFatalExecutionError(e);
          const msg = sanitizeErrorMessage((e as Error).message);
          if (msg.includes("Unknown function") || msg.endsWith("is not defined")) {
            throw e;
          }
          const where = source ?? current ?? "<unknown>";
          evalOptions.log?.(`jq: error (at ${where}): ${msg}\n`);
          lastFailed = true;
        }
      };
      const named = (source: string) => (source === "stdin" ? "<stdin>" : source);
      const last = named(inputs[inputs.length - 1]?.source ?? "stdin");
      const appendValues = (target: QueryValue[], next: QueryValue[]): void => {
        if (next.length > ctx.limits.maxQueryElements - target.length) {
          throw new ExecutionLimitError(
            `query result element limit exceeded (${ctx.limits.maxQueryElements})`,
            "array_elements",
          );
        }
        for (const value of next) target.push(value);
      };

      // every input is queued and run in turn, and input and inputs take
      // the next ones from the same queue, as jq reads them; -n runs once
      // on null, --stream queues each value's events; under -n a file that
      // could not be read and a parse error wait in the queue until input
      // reaches them (1ctx jq-inputs)
      type Queued = {
        value: QueryValue;
        source: string | null;
        error?: string;
        missing?: string;
      };
      const queue: Queued[] = [];
      const enqueue = (
        value: QueryValue,
        source: string | null,
        held: Partial<Queued> = {},
      ): void => {
        if (queue.length >= ctx.limits.maxQueryElements) {
          throw new ExecutionLimitError(
            `query result element limit exceeded (${ctx.limits.maxQueryElements})`,
            "array_elements",
          );
        }
        queue.push({ value, source, ...held });
      };
      const held = (e: unknown): string => {
        if (
          !nullInput ||
          e instanceof SecurityViolationError ||
          e instanceof ExecutionLimitError
        ) {
          throw e;
        }
        return sanitizeErrorMessage((e as Error).message);
      };
      for (const { source, missing } of inputs) {
        if (missing !== undefined && slurp) {
          enqueue(null, named(source), { missing });
        }
      }
      const events = (value: QueryValue): QueryValue[] =>
        evaluate(value, { type: "Call", name: "tostream", args: [] }, evalOptions);
      if (rawInput && slurp) {
        // Raw slurp: the entire concatenated input becomes one JSON string.
        enqueue(inputs.map(({ content }) => content).join(""), last);
      } else if (rawInput) {
        // Raw input: real jq concatenates all inputs into a single stream and
        // splits on newlines, so a line can span a file boundary when a file
        // lacks a trailing newline. A trailing newline does not yield a final
        // empty string, but interior blank lines are preserved.
        let remainder = "";
        for (const { content, source, missing } of inputs) {
          if (missing !== undefined) enqueue(null, named(source), { missing });
          const text = remainder + content;
          let start = 0;
          let nl = text.indexOf("\n", start);
          while (nl !== -1) {
            enqueue(text.slice(start, nl), named(source));
            start = nl + 1;
            nl = text.indexOf("\n", start);
          }
          remainder = text.slice(start);
        }
        if (remainder !== "") enqueue(remainder, last);
      } else {
        // Use JSON stream parser to handle concatenated JSON (e.g., cat file1.json file2.json | jq .)
        const items: QueryValue[] = [];
        let slurpError: string | undefined;
        for (const { content, source, missing } of inputs) {
          if (missing !== undefined && !slurp) {
            enqueue(null, named(source), { missing });
          }
          const trimmed = content.trim();
          if (!trimmed) continue;
          const parsed: unknown[] = [];
          let error: string | undefined;
          try {
            parseJsonStream(trimmed, jsonLimits, parsed);
          } catch (e) {
            error = held(e);
          }
          for (const jsonValue of parsed as QueryValue[]) {
            for (const value of stream ? events(jsonValue) : [jsonValue]) {
              if (slurp) appendValues(items, [value]);
              else enqueue(value, named(source));
            }
          }
          if (error !== undefined && slurp) slurpError ??= error;
          else if (error !== undefined) {
            enqueue(null, named(source), { error });
          }
        }
        if (slurp) {
          enqueue(slurpError === undefined ? items : null, last, {
            error: slurpError,
          });
        }
      }
      let at = 0;
      evalOptions.input = () => {
        while (at < queue.length) {
          const next = queue[at++];
          current = next.source;
          if (next.missing !== undefined) {
            evalOptions.log?.(next.missing);
            fileFailed = true;
          } else if (next.error !== undefined) {
            throw new Error(next.error);
          } else return next;
        }
        return undefined;
      };
      if (nullInput) {
        run(null, null);
      } else {
        while (at < queue.length) {
          const { value, source } = queue[at++];
          run(value, source);
        }
      }

      // each output ends with a newline, nothing under -j, a NUL under
      // --raw-output0; -j and --raw-output0 print strings raw, and -a
      // prints every string as JSON (1ctx jq-inputs)
      const end = nulOutput ? "\0" : joinOutput ? "" : "\n";
      const rawStrings = (raw || joinOutput || nulOutput) && !ascii;
      const maxStringLength = Math.min(
        ctx.limits.maxStringLength,
        ctx.limits.maxOutputSize,
      );
      const formatted: string[] = [];
      let outputBytes = 0;
      for (const value of values) {
        const remainingBytes = maxStringLength - outputBytes - end.length;
        if (remainingBytes < 0) {
          throw new ExecutionLimitError(
            `output size limit exceeded (${maxStringLength} bytes)`,
            "string_length",
          );
        }
        if (
          getValueDepth(value, ctx.limits.maxQueryDepth + 1) >
          ctx.limits.maxQueryDepth
        ) {
          throw new ExecutionLimitError(
            `query depth limit exceeded (${ctx.limits.maxQueryDepth})`,
            "recursion",
          );
        }
        if (nulOutput && typeof value === "string" && value.includes("\0")) {
          stderrParts.push(
            "jq: error (at <stdin>:0): Cannot dump a string containing NUL with --raw-output0 option\n",
          );
          lastFailed = true;
          break;
        }
        const text = formatJsonValue(value, remainingBytes, {
          compact,
          raw: rawStrings,
          sortKeys,
          useTab,
          indent,
          ascii,
          limitKind: "string_length",
        });
        const textBytes = utf8ByteLength(text);
        if (outputBytes + textBytes + end.length > maxStringLength) {
          throw new ExecutionLimitError(
            `output size limit exceeded (${maxStringLength} bytes)`,
            "string_length",
          );
        }
        outputBytes += textBytes + end.length;
        formatted.push(text + end);
      }
      const output = formatted.join("");

      // -e reads the last output: 1 for null or false, 4 for none
      // (1ctx jq-stderr)
      const final = values[values.length - 1];
      const exitCode = fileFailed
        ? 2
        : lastFailed
          ? 5
        : !exitStatus
          ? 0
          : values.length === 0
            ? 4
            : final === null || final === undefined || final === false
              ? 1
              : 0;

      // jq emits text; the pipeline handles encoding.
      const stdoutText = output;
      return {
        stdout: stdoutText,
        stderr: stderrParts.join(""),
        exitCode,
      };
    } catch (e) {
      if (
        e instanceof SecurityViolationError ||
        e instanceof ExecutionAbortedError
      ) {
        throw e;
      }
      if (e instanceof ExecutionLimitError) {
        const message = sanitizeErrorMessage(e.message);
        return {
          stdout: "",
          stderr: `jq: ${message}\n`,
          exitCode: ExecutionLimitError.EXIT_CODE,
        };
      }
      const msg = sanitizeErrorMessage((e as Error).message);
      if (msg.includes("Unknown function") || msg.endsWith("is not defined")) {
        return {
          stdout: "",
          stderr: `jq: error: ${msg}\n`,
          exitCode: 3,
        };
      }
      return {
        stdout: "",
        stderr: `jq: parse error: ${msg}\n`,
        exitCode: 5,
      };
    }
  },
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "jq",
  flags: [
    { flag: "-R", type: "boolean" },
    { flag: "-r", type: "boolean" },
    { flag: "-c", type: "boolean" },
    { flag: "-e", type: "boolean" },
    { flag: "-s", type: "boolean" },
    { flag: "-n", type: "boolean" },
    { flag: "-j", type: "boolean" },
    { flag: "-S", type: "boolean" },
    { flag: "--tab", type: "boolean" },
  ],
  stdinType: "json",
  needsArgs: true,
};
