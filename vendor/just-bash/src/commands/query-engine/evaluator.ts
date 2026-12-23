/**
 * Query expression evaluator
 *
 * Evaluates a parsed query AST against any value.
 * Used by jq, yq, and other query-based commands.
 */

import { BoundedStringBuilder } from "../../bounded-builder.js";
import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import { mapToRecord } from "../../helpers/env.js";
import { ExecutionLimitError } from "../../interpreter/errors.js";
import { assertDefenseContext } from "../../security/defense-context.js";
import type { FeatureCoverageWriter } from "../../types.js";
import { utf8ByteLength } from "../printf/escapes.js";
import {
  evalArrayBuiltin,
  evalControlBuiltin,
  evalDateBuiltin,
  evalFormatBuiltin,
  evalIndexBuiltin,
  evalMathBuiltin,
  evalNavigationBuiltin,
  evalObjectBuiltin,
  evalPathBuiltin,
  evalSqlBuiltin,
  evalStringBuiltin,
  evalTypeBuiltin,
} from "./builtins/index.js";
import {
  equalOperands,
  evalDialectBuiltin,
  missingPath,
  mixedOperands,
  unsupported,
} from "./builtins/dialect-builtins.js";
import { formatJsonValue, formatValueForError } from "./json-output.js";
import type { AstNode, DestructurePattern } from "./parser.js";
import { applyAssignment } from "./path-expressions.js";
// (1ctx yq)
import type { PathTag } from "./path-tag.js";
// (1ctx jq-iterate-null)
import { iterated } from "./jq-text.js";
import {
  asQueryRecord,
  isSafeKey,
  nullPrototypeCopy,
  nullPrototypeMerge,
  safeHasOwn,
  safeSet,
} from "./safe-object.js";
import {
  compare,
  compareJq,
  containsDeep,
  deepEqual,
  deepMerge,
  getValueDepth,
  isTruthy,
  type QueryValue,
  registerCompoundValue,
} from "./value-operations.js";

export type { QueryValue } from "./value-operations.js";

// exported for path-expressions.ts (1ctx jq-paths)
export class BreakError extends Error {
  constructor(
    public readonly label: string,
    public readonly partialResults: QueryValue[] = [],
  ) {
    super(`break ${label}`);
    this.name = "BreakError";
  }

  withPrependedResults(results: QueryValue[]): BreakError {
    return new BreakError(this.label, [...results, ...this.partialResults]);
  }
}

// Custom error that preserves the original jq value
class JqError extends Error {
  constructor(
    public readonly value: QueryValue,
    maxBytes = DEFAULT_MAX_STRING_LENGTH,
  ) {
    super(
      typeof value === "string"
        ? value
        : formatJsonValue(value, maxBytes, {
            compact: true,
            limitKind: "string_length",
          }),
    );
    this.name = "JqError";
  }
}

const DEFAULT_MAX_JQ_ITERATIONS = 10000;
const DEFAULT_MAX_STRING_LENGTH = 10 * 1024 * 1024;
// Depth limit for nested structures - must be low enough to avoid V8 stack overflow
// during JSON.stringify/parse which have their own recursion limits (~2000-10000 depending on V8 version)
const DEFAULT_MAX_JQ_DEPTH = 2000;
// Safe JS call-stack ceiling for recursive AST/function evaluation.
// Each recursive evaluate() / def call consumes multiple JS stack frames, so
// capping callDepth at 400 ensures ExecutionLimitError fires before V8 overflows.
// @banned-pattern-ignore: V8 call-stack invariant bounding recursive JS frames below stack overflow
// exported for path-expressions.ts (1ctx jq-paths)
export const MAX_SAFE_EVAL_CALL_DEPTH = 400;

/**
 * Simple math functions that take a single numeric argument and return a single numeric result.
 * Maps jq function names to their JavaScript Math implementations.
 * Uses Map to avoid prototype pollution (e.g., if someone tries to call "constructor" as a function).
 */
const SIMPLE_MATH_FUNCTIONS = new Map<string, (x: number) => number>([
  ["floor", Math.floor],
  ["ceil", Math.ceil],
  ["round", Math.round],
  ["sqrt", Math.sqrt],
  ["log", Math.log],
  ["log10", Math.log10],
  ["log2", Math.log2],
  ["exp", Math.exp],
  ["sin", Math.sin],
  ["cos", Math.cos],
  ["tan", Math.tan],
  ["asin", Math.asin],
  ["acos", Math.acos],
  ["atan", Math.atan],
  ["sinh", Math.sinh],
  ["cosh", Math.cosh],
  ["tanh", Math.tanh],
  ["asinh", Math.asinh],
  ["acosh", Math.acosh],
  ["atanh", Math.atanh],
  ["cbrt", Math.cbrt],
  ["expm1", Math.expm1],
  ["log1p", Math.log1p],
  ["trunc", Math.trunc],
]);

export interface QueryExecutionLimits {
  maxIterations?: number;
  maxDepth?: number;
  maxStringLength?: number;
  maxOutputSize?: number;
  maxArrayElements?: number;
}

export type ResolvedQueryExecutionLimits = Required<QueryExecutionLimits>;

export interface EvalContext {
  vars: Map<string, QueryValue>;
  limits: ResolvedQueryExecutionLimits;
  env?: Map<string, string>;
  /** Named arguments (bare names) exposed via $ARGS.named */
  namedArgs?: Map<string, QueryValue>;
  /** Positional arguments (in order) exposed via $ARGS.positional */
  positionalArgs?: QueryValue[];
  requireDefenseContext?: boolean;
  defenseContextChecked?: boolean;
  /** Original document root for parent/root navigation */
  root?: QueryValue;
  /** Current path from root for parent navigation */
  currentPath?: (string | number)[];
  funcs?: Map<string, UserFunction>; // (1ctx jq-closures)
  labels?: Set<string>;
  /** Feature coverage writer for fuzzing instrumentation */
  coverage?: FeatureCoverageWriter;
  /** Shared across every recursive evaluation and builtin invocation. */
  budget: QueryEvaluationBudget;
  /** jq's rules, or mikefarah's yq where the two part (1ctx query-dialect) */
  dialect?: Dialect;
  /** the document and file a yq run reads, for di, fi, filename, load (1ctx query-dialect) */
  source?: QuerySource;
  /** a value the yq walker handed on, and its path from the root (1ctx query-dialect) */
  sourceNode?: { value: QueryValue; path?: PathTag };
  /** where debug and stderr write (1ctx jq-stderr) */
  log?: (text: string) => void;
  /** the next input, for input and inputs (1ctx jq-inputs) */
  input?: () => { value: QueryValue } | undefined;
}

/** A function the query defined and its scope (1ctx jq-closures) */
type UserFunction = {
  params: string[];
  body: AstNode;
  closure?: Map<string, unknown>;
  vars?: Map<string, QueryValue>;
  /** a filter argument, which never sees itself (1ctx jq-closures) */
  argument?: boolean;
};

/** Where a yq run's input comes from. (1ctx query-dialect) */
export interface QuerySource {
  document: number;
  file: number;
  /** null without input (1ctx jq-stderr) */
  filename: string | null;
  /** the files load() names, read before the run: text, or why not */
  loads: Map<string, { text: string } | { error: string }>;
}

/** Whose rules a builtin follows where jq and mikefarah's yq part. (1ctx query-dialect) */
export type Dialect = "jq" | "yq";

export interface QueryEvaluationBudget {
  operations: number;
  callDepth: number;
  scans?: number; // (1ctx query-scans)
}

function queryLimitError(
  message: string,
  kind: "iterations" | "array_elements" | "recursion",
): ExecutionLimitError {
  return new ExecutionLimitError(message, kind);
}

export function chargeQueryWork(ctx: EvalContext, count = 1): void {
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    ctx.budget.operations > ctx.limits.maxIterations - count
  ) {
    throw queryLimitError(
      `query evaluation: too many iterations (${ctx.limits.maxIterations})`,
      "iterations",
    );
  }
  ctx.budget.operations += count;
}

const SCANS_PER_ITERATION = 1000;

/**
 * Charges work that only walks values the array and size caps already bound:
 * a comparison inside a sort, an element add or index passes. It has a count
 * of its own, since sorting 12,000 names spent every iteration
 * (1ctx query-scans)
 */
export function chargeQueryScan(ctx: EvalContext, count = 1): void {
  const scans = (ctx.budget.scans ?? 0) + count;
  if (scans > ctx.limits.maxIterations * SCANS_PER_ITERATION) {
    throw queryLimitError(
      `query evaluation: too many iterations (${ctx.limits.maxIterations})`,
      "iterations",
    );
  }
  ctx.budget.scans = scans;
}

export function maxLogicalValueNodes(ctx: EvalContext): number {
  const maxElements = ctx.limits.maxArrayElements;
  if (!Number.isFinite(maxElements)) return Number.POSITIVE_INFINITY;
  return maxElements * 4;
}

export function assertQueryResultCapacity(
  ctx: EvalContext,
  current: number,
  additional = 1,
): void {
  const maxElements = ctx.limits.maxArrayElements;
  if (
    !Number.isSafeInteger(current) ||
    !Number.isSafeInteger(additional) ||
    current < 0 ||
    additional < 0 ||
    current > maxElements - additional
  ) {
    throw queryLimitError(
      `query result element limit exceeded (${maxElements})`,
      "array_elements",
    );
  }
}

function appendQueryResults(
  ctx: EvalContext,
  target: QueryValue[],
  values: readonly QueryValue[],
): void {
  assertQueryResultCapacity(ctx, target.length, values.length);
  for (const value of values) target.push(value);
}

function boundedFlatMap(
  ctx: EvalContext,
  values: readonly QueryValue[],
  mapper: (value: QueryValue) => QueryValue[],
): QueryValue[] {
  const results: QueryValue[] = [];
  for (const value of values) {
    chargeQueryWork(ctx);
    const mapped = mapper(value);
    appendQueryResults(ctx, results, mapped);
  }
  return results;
}

// exported for the yq walker in yq/documents.ts (1ctx yq)
export function createContext(options?: EvaluateOptions): EvalContext {
  const vars = new Map<string, QueryValue>();
  if (options?.namedArgs) {
    // Seed $NAME variables; jq stores variable references with the $ prefix.
    for (const [name, value] of options.namedArgs) {
      vars.set(`$${name}`, value);
    }
  }
  return {
    vars,
    limits: {
      maxIterations:
        options?.limits?.maxIterations ?? DEFAULT_MAX_JQ_ITERATIONS,
      maxDepth: options?.limits?.maxDepth ?? DEFAULT_MAX_JQ_DEPTH,
      maxStringLength:
        options?.limits?.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH,
      maxOutputSize:
        options?.limits?.maxOutputSize ?? DEFAULT_MAX_STRING_LENGTH,
      maxArrayElements: options?.limits?.maxArrayElements ?? 100_000,
    },
    env: options?.env,
    namedArgs: options?.namedArgs,
    positionalArgs: options?.positionalArgs,
    coverage: options?.coverage,
    requireDefenseContext: options?.requireDefenseContext,
    defenseContextChecked: false,
    budget: options?.budget ?? { operations: 0, callDepth: 0 },
    dialect: options?.dialect,
    source: options?.source,
    log: options?.log,
    input: options?.input,
  };
}

function withVar(
  ctx: EvalContext,
  name: string,
  value: QueryValue,
): EvalContext {
  const newVars = new Map(ctx.vars);
  newVars.set(name, value);
  return {
    vars: newVars,
    limits: ctx.limits,
    env: ctx.env,
    namedArgs: ctx.namedArgs,
    positionalArgs: ctx.positionalArgs,
    requireDefenseContext: ctx.requireDefenseContext,
    defenseContextChecked: ctx.defenseContextChecked,
    root: ctx.root,
    currentPath: ctx.currentPath,
    funcs: ctx.funcs,
    labels: ctx.labels,
    coverage: ctx.coverage,
    budget: ctx.budget,
    dialect: ctx.dialect,
    source: ctx.source,
    sourceNode: ctx.sourceNode,
    log: ctx.log,
    input: ctx.input,
  };
}

/**
 * Bind variables according to a destructuring pattern
 * Returns null if the pattern doesn't match the value
 */
export function bindPattern(
  ctx: EvalContext,
  pattern: DestructurePattern,
  value: QueryValue,
): EvalContext | null {
  switch (pattern.type) {
    case "var":
      return withVar(ctx, pattern.name, value);

    case "array": {
      if (!Array.isArray(value)) return null;
      let newCtx = ctx;
      for (let i = 0; i < pattern.elements.length; i++) {
        const elem = pattern.elements[i];
        const elemValue = i < value.length ? value[i] : null;
        const result = bindPattern(newCtx, elem, elemValue);
        if (result === null) return null;
        newCtx = result;
      }
      return newCtx;
    }

    case "object": {
      const obj = asQueryRecord(value);
      if (!obj) return null;
      let newCtx = ctx;
      for (const field of pattern.fields) {
        // Get the key - could be a string or a computed expression
        let key: string;
        if (typeof field.key === "string") {
          key = field.key;
        } else {
          // Computed key - evaluate it
          const keyVals = evaluate(value, field.key, ctx);
          if (keyVals.length === 0) return null;
          key = String(keyVals[0]);
        }
        const fieldValue = safeHasOwn(obj, key) ? obj[key] : null;
        // If keyVar is set (e.g., $b:[$c,$d]), also bind the key variable to the whole value
        if (field.keyVar) {
          newCtx = withVar(newCtx, field.keyVar, fieldValue);
        }
        const result = bindPattern(newCtx, field.pattern, fieldValue);
        if (result === null) return null;
        newCtx = result;
      }
      return newCtx;
    }
  }
}

function getValueAtPath(
  root: QueryValue,
  path: (string | number)[],
): QueryValue {
  let v = root;
  for (const key of path) {
    if (v && typeof v === "object") {
      if (Array.isArray(v)) {
        if (typeof key === "number") {
          v = v[key];
        } else {
          return undefined;
        }
      } else {
        // Defense against prototype pollution: only access own properties
        const obj = asQueryRecord(v);
        if (obj && typeof key === "string" && Object.hasOwn(obj, key)) {
          v = obj[key];
        } else {
          return undefined;
        }
      }
    } else {
      return undefined;
    }
  }
  return v;
}

/**
 * Extract a simple path from an AST node (e.g., .a.b.c -> ["a", "b", "c"])
 * Returns null if the AST is not a simple path expression.
 * Handles Pipe nodes with parent/root to track path adjustments.
 */
// exported for the yq walker in yq/documents.ts (1ctx yq)
export function extractPathFromAst(
  ast: AstNode,
): (string | number)[] | null {
  if (ast.type === "Identity") return [];
  if (ast.type === "Field") {
    const basePath = ast.base ? extractPathFromAst(ast.base) : [];
    if (basePath === null) return null;
    return [...basePath, ast.name];
  }
  if (ast.type === "Index" && ast.index.type === "Literal") {
    const basePath = ast.base ? extractPathFromAst(ast.base) : [];
    if (basePath === null) return null;
    const idx = ast.index.value;
    if (typeof idx === "number" || typeof idx === "string") {
      return [...basePath, idx];
    }
    return null;
  }
  // Handle Pipe nodes to track path through parent/root calls
  if (ast.type === "Pipe") {
    const leftPath = extractPathFromAst(ast.left);
    if (leftPath === null) return null;
    // Apply right side transformation to the path
    return applyPathTransform(leftPath, ast.right);
  }
  // Handle parent/root builtins for path adjustment
  if (ast.type === "Call") {
    if (ast.name === "parent") {
      // parent without context returns null (needs base path from pipe)
      return null;
    }
    if (ast.name === "root") {
      // root resets to document root
      return null;
    }
    // first without args is .[0], last without args is .[-1]
    if (ast.name === "first" && ast.args.length === 0) {
      return [0];
    }
    if (ast.name === "last" && ast.args.length === 0) {
      return [-1];
    }
  }
  // For other node types, we can't extract a simple path
  return null;
}

/**
 * Apply a path transformation (like parent or root) to a base path.
 */
function applyPathTransform(
  basePath: (string | number)[],
  ast: AstNode,
): (string | number)[] | null {
  if (ast.type === "Call") {
    if (ast.name === "parent") {
      // Get levels - default is 1, or extract from literal arg
      let levels = 1;
      if (ast.args.length > 0 && ast.args[0].type === "Literal") {
        const arg = ast.args[0].value;
        if (typeof arg === "number") levels = arg;
      }
      if (levels >= 0) {
        // Positive: go up n levels
        return basePath.slice(0, Math.max(0, basePath.length - levels));
      } else {
        // Negative: index from root (-1 = root, -2 = one below root)
        const targetLen = -levels - 1;
        return basePath.slice(0, Math.min(targetLen, basePath.length));
      }
    }
    if (ast.name === "root") {
      return [];
    }
    if (ast.name === "first" && ast.args.length === 0) {
      return [...basePath, 0];
    }
    if (ast.name === "last" && ast.args.length === 0) {
      return [...basePath, -1];
    }
  }
  // For Field/Index on right side, extend the path
  if (ast.type === "Field") {
    const rightPath = extractPathFromAst(ast);
    if (rightPath !== null) {
      return [...basePath, ...rightPath];
    }
  }
  if (ast.type === "Index" && ast.index.type === "Literal") {
    const rightPath = extractPathFromAst(ast);
    if (rightPath !== null) {
      return [...basePath, ...rightPath];
    }
  }
  // For nested pipes, recurse
  if (ast.type === "Pipe") {
    const afterLeft = applyPathTransform(basePath, ast.left);
    if (afterLeft === null) return null;
    return applyPathTransform(afterLeft, ast.right);
  }
  // Identity doesn't change path
  if (ast.type === "Identity") {
    return basePath;
  }
  // For other transformations, we lose path tracking
  return null;
}

export interface EvaluateOptions {
  limits?: QueryExecutionLimits;
  env?: Map<string, string>;
  /** Named arguments (bare names) bound to $NAME and exposed via $ARGS.named */
  namedArgs?: Map<string, QueryValue>;
  /** Positional arguments (in order) exposed via $ARGS.positional */
  positionalArgs?: QueryValue[];
  coverage?: FeatureCoverageWriter;
  requireDefenseContext?: boolean;
  /** Reuse across multiple input documents to enforce one command budget. */
  budget?: QueryEvaluationBudget;
  /** mikefarah's yq rules where they part from jq's (1ctx query-dialect) */
  dialect?: Dialect;
  source?: QuerySource;
  /** where debug and stderr write (1ctx jq-stderr) */
  log?: (text: string) => void;
  /** the next input, for input and inputs (1ctx jq-inputs) */
  input?: () => { value: QueryValue } | undefined;
}

/**
 * Evaluate an expression and return partial results even if an error occurs.
 * Used for functions like isempty() that need to know if ANY value was produced.
 */
function evaluateWithPartialResults(
  value: QueryValue,
  ast: AstNode,
  ctx: EvalContext,
): QueryValue[] {
  // For comma expressions, try to get partial results
  if (ast.type === "Comma") {
    const results: QueryValue[] = [];
    try {
      const left = evaluate(value, ast.left, ctx);
      appendQueryResults(ctx, results, left);
    } catch (e) {
      rethrowFatalExecutionError(e);
      // Left side errored, check if we have any results
      if (results.length > 0) return results;
      throw new Error("evaluation failed");
    }
    try {
      const right = evaluate(value, ast.right, ctx);
      appendQueryResults(ctx, results, right);
    } catch (e) {
      rethrowFatalExecutionError(e);
      // Right side errored, return what we have from left
      return results;
    }
    return results;
  }
  // For other expressions, use normal evaluation
  return evaluate(value, ast, ctx);
}

export function evaluate(
  value: QueryValue,
  ast: AstNode,
  ctxOrOptions?: EvalContext | EvaluateOptions,
): QueryValue[] {
  let ctx: EvalContext =
    ctxOrOptions && "vars" in ctxOrOptions
      ? ctxOrOptions
      : createContext(ctxOrOptions as EvaluateOptions | undefined);

  if (!ctx.defenseContextChecked) {
    assertDefenseContext(
      ctx.requireDefenseContext,
      "query-engine",
      "evaluation",
    );
    ctx = { ...ctx, defenseContextChecked: true };
  }

  // Initialize root if not set (first evaluation)
  if (ctx.root === undefined) {
    ctx = { ...ctx, root: value, currentPath: [] };
  }

  chargeQueryWork(ctx);
  const maxCallDepth = Math.min(ctx.limits.maxDepth, MAX_SAFE_EVAL_CALL_DEPTH);
  ctx.budget.callDepth++;
  if (ctx.budget.callDepth > maxCallDepth) {
    ctx.budget.callDepth--;
    throw queryLimitError(
      `query depth limit exceeded (${maxCallDepth})`,
      "recursion",
    );
  }

  try {
    const results = evaluateNode(value, ast, ctx);
    // Enforce the public evaluator contract as well as individual builders.
    // Direct nodes such as `.[]` can otherwise return an attacker-owned array
    // without passing through an internal append helper.
    assertQueryResultCapacity(ctx, 0, results.length);
    return results;
  } finally {
    ctx.budget.callDepth--;
  }
}

function evaluateNode(
  value: QueryValue,
  ast: AstNode,
  ctx: EvalContext,
): QueryValue[] {
  ctx.coverage?.hit(`jq:node:${ast.type}`);
  switch (ast.type) {
    case "Identity":
      return [value];

    case "Field": {
      const bases = ast.base ? evaluate(value, ast.base, ctx) : [value];
      return boundedFlatMap(ctx, bases, (v) => {
        const obj = asQueryRecord(v);
        if (obj) {
          // Defense against prototype pollution: only return own properties
          // This prevents access to inherited methods like __defineGetter__, constructor, etc.
          if (!Object.hasOwn(obj, ast.name)) {
            return [null];
          }
          const result = obj[ast.name];
          return [result === undefined ? null : result];
        }
        // jq: indexing null always returns null
        if (v === null) {
          return [null];
        }
        // mikefarah's yq answers nothing for a step into a scalar, so the
        // other documents still print (1ctx query-dialect)
        if (ctx.dialect === "yq" && !Array.isArray(v)) return [];
        // jq throws an error when accessing a field on non-objects (arrays, numbers, strings, booleans)
        // This allows Try (.foo?) to catch it and return empty
        const typeName = Array.isArray(v) ? "array" : typeof v;
        throw new Error(`Cannot index ${typeName} with string "${ast.name}"`);
      });
    }

    case "Index": {
      // jq evaluates the index against the input, not the base, and before
      // the base; the base varies fastest
      const indices = evaluate(value, ast.index, ctx);
      if (indices.length === 0) return [];
      const bases = ast.base ? evaluate(value, ast.base, ctx) : [value];
      return boundedFlatMap(ctx, indices, (idx) =>
        boundedFlatMap(ctx, bases, (v) => {
          // An index into a scalar is empty in mikefarah's yq and an error
          // in jq. (1ctx query-dialect)
          if (v !== null && typeof v !== "object") {
            if (ctx.dialect === "yq") return [];
            throw new Error(
              `Cannot index ${typeof v} with ${typeof idx === "string" ? "string" : "number"}`,
            );
          }
          if (typeof idx === "number" && Array.isArray(v)) {
            // Handle NaN - return null for NaN index
            if (Number.isNaN(idx)) {
              return [null];
            }
            // Truncate float index to integer (jq behavior)
            const truncated = Math.trunc(idx);
            const i = truncated < 0 ? v.length + truncated : truncated;
            return i >= 0 && i < v.length ? [v[i]] : [null];
          }
          if (typeof idx === "string") {
            // Defense against prototype pollution: only return own properties
            const obj = asQueryRecord(v);
            if (!obj || !Object.hasOwn(obj, idx)) {
              return [null];
            }
            return [obj[idx]];
          }
          return [null];
        }),
      );
    }

    case "Slice": {
      const bases = ast.base ? evaluate(value, ast.base, ctx) : [value];
      return boundedFlatMap(ctx, bases, (v) => {
        // null can be sliced and returns null
        if (v === null) return [null];
        if (!Array.isArray(v) && typeof v !== "string") {
          throw new Error(
            `Cannot slice ${typeof v} (${formatValueForError(v)})`,
          );
        }
        const len = v.length;
        const starts = ast.start ? evaluate(value, ast.start, ctx) : [0];
        const ends = ast.end ? evaluate(value, ast.end, ctx) : [len];
        assertQueryResultCapacity(ctx, 0, starts.length * ends.length);
        return boundedFlatMap(ctx, starts, (s) =>
          ends.map((e) => {
            // jq uses floor for start and ceil for end (for fractional indices)
            // null / NaN in start position → 0, null / NaN in end position → length
            if (
              (s !== null && typeof s !== "number") ||
              (e !== null && typeof e !== "number")
            ) {
              throw new Error(
                "Start and end indices of an array slice must be numbers",
              );
            }
            const sNum = s === null ? 0 : s;
            const eNum = e === null ? len : e;
            const startRaw = Number.isNaN(sNum)
              ? 0
              : Number.isInteger(sNum)
                ? sNum
                : Math.floor(sNum);
            const endRaw = Number.isNaN(eNum)
              ? len
              : Number.isInteger(eNum)
                ? eNum
                : Math.ceil(eNum);
            const start = normalizeIndex(startRaw, len);
            const end = normalizeIndex(endRaw, len);
            return Array.isArray(v) ? v.slice(start, end) : v.slice(start, end);
          }),
        );
      });
    }

    case "Iterate": {
      const bases = ast.base ? evaluate(value, ast.base, ctx) : [value];
      return boundedFlatMap(ctx, bases, (v) => {
        if (Array.isArray(v)) return v;
        if (v && typeof v === "object") return Object.values(v);
        // jq stops on a scalar or null, where upstream and mikefarah's
        // yq answer nothing (1ctx jq-iterate-null)
        if (ctx.dialect !== "yq") {
          throw new Error(`Cannot iterate over ${iterated(v)}`);
        }
        return [];
      });
    }

    case "Pipe": {
      // Flatten left-leaning pipe chains iteratively so long pipelines
      // (a | b | c | ...) do not consume O(N) JS call-stack frames.
      const stages: AstNode[] = [];
      let current: AstNode = ast;
      while (current.type === "Pipe") {
        stages.push(current.right);
        current = current.left;
      }
      stages.push(current);
      stages.reverse();

      let currentItems: Array<{ value: QueryValue; ctx: EvalContext }> = [
        { value, ctx },
      ];
      for (let stageIdx = 0; stageIdx < stages.length; stageIdx++) {
        const stage = stages[stageIdx];
        const hasNextStage = stageIdx < stages.length - 1;
        const nextItems: Array<{ value: QueryValue; ctx: EvalContext }> = [];
        for (const item of currentItems) {
          try {
            const produced = evaluate(item.value, stage, item.ctx);
            assertQueryResultCapacity(ctx, nextItems.length, produced.length);
            const nextPath = hasNextStage
              ? applyPathTransform(item.ctx.currentPath ?? [], stage)
              : null;
            const nextCtx =
              nextPath !== null
                ? {
                    ...item.ctx,
                    currentPath: nextPath,
                  }
                : item.ctx;
            for (const v of produced) {
              nextItems.push({ value: v, ctx: nextCtx });
            }
          } catch (e) {
            if (e instanceof BreakError) {
              throw e.withPrependedResults(nextItems.map((it) => it.value));
            }
            throw e;
          }
        }
        currentItems = nextItems;
      }
      return currentItems.map((it) => it.value);
    }
    case "Comma": {
      // Flatten left-leaning comma chains iteratively to avoid O(N) stack frames.
      const branches: AstNode[] = [];
      let current: AstNode = ast;
      while (current.type === "Comma") {
        branches.push(current.right);
        current = current.left;
      }
      branches.push(current);
      branches.reverse();

      const results: QueryValue[] = [];
      for (const branch of branches) {
        appendQueryResults(ctx, results, evaluate(value, branch, ctx));
      }
      return results;
    }

    case "Literal":
      return [ast.value];

    case "Array": {
      if (!ast.elements) return [[]];
      const elements = evaluate(value, ast.elements, ctx);
      return [registerCompoundValue(elements, maxLogicalValueNodes(ctx))];
    }

    case "Object": {
      const results: Record<string, unknown>[] = [Object.create(null)];

      for (const entry of ast.entries) {
        const keys =
          typeof entry.key === "string"
            ? [entry.key]
            : evaluate(value, entry.key, ctx);
        const values = evaluate(value, entry.value, ctx);

        // @banned-pattern-ignore: array declaration, objects added via nullPrototypeCopy
        const newResults: Record<string, unknown>[] = [];
        const safeKeyCount = keys.filter(
          (key): key is string => typeof key === "string" && isSafeKey(key),
        ).length;
        const keyAlternatives = safeKeyCount + (keys.length - safeKeyCount);
        const prospective = results.length * keyAlternatives * values.length;
        assertQueryResultCapacity(ctx, 0, prospective);
        for (const obj of results) {
          for (const k of keys) {
            // jq requires object keys to be strings
            if (typeof k !== "string") {
              const typeName =
                k === null ? "null" : Array.isArray(k) ? "array" : typeof k;
              throw new Error(
                `Cannot use ${typeName} (${formatValueForError(k)}) as object key`,
              );
            }
            // Defense against prototype pollution: skip dangerous keys
            if (!isSafeKey(k)) {
              // Still produce output but without the dangerous key
              for (const _v of values) {
                newResults.push(nullPrototypeCopy(obj));
              }
              continue;
            }
            for (const v of values) {
              const newObj = nullPrototypeCopy(obj);
              safeSet(newObj, k, v);
              registerCompoundValue(newObj, maxLogicalValueNodes(ctx));
              newResults.push(newObj);
            }
          }
        }
        results.length = 0;
        appendQueryResults(ctx, results, newResults);
      }

      return results;
    }

    case "Paren":
      return evaluate(value, ast.expr, ctx);

    case "BinaryOp":
      return evalBinaryOp(value, ast.op, ast.left, ast.right, ctx);

    case "UnaryOp": {
      const operands = evaluate(value, ast.operand, ctx);
      return operands.map((v) => {
        if (ast.op === "-") {
          if (typeof v === "number") return -v;
          if (typeof v === "string") {
            // jq: strings cannot be negated - format truncates long strings
            // jq format: "string (\"truncated...) - no closing quote when truncated
            const formatStr = (s: string) =>
              // @banned-pattern-ignore: bounded <=5-char primitive string literal
              s.length > 5 ? `"${s.slice(0, 3)}...` : JSON.stringify(s);
            throw new Error(`string (${formatStr(v)}) cannot be negated`);
          }
          return null;
        }
        if (ast.op === "not") return !isTruthy(v);
        return null;
      });
    }

    case "Cond": {
      const conds = evaluate(value, ast.cond, ctx);
      return boundedFlatMap(ctx, conds, (c) => {
        if (isTruthy(c)) {
          return evaluate(value, ast.then, ctx);
        }
        for (const elif of ast.elifs) {
          const elifConds = evaluate(value, elif.cond, ctx);
          if (elifConds.some(isTruthy)) {
            return evaluate(value, elif.then, ctx);
          }
        }
        if (ast.else) {
          return evaluate(value, ast.else, ctx);
        }
        // jq: if no else clause and condition is false, return input unchanged
        return [value];
      });
    }

    case "Try": {
      try {
        return evaluate(value, ast.body, ctx);
      } catch (e) {
        rethrowFatalExecutionError(e);
        if (ast.catch) {
          // jq: In catch handler, input is the error value (preserved if JqError)
          const errorVal =
            e instanceof JqError
              ? e.value
              : e instanceof Error
                ? e.message
                : String(e);
          return evaluate(errorVal, ast.catch, ctx);
        }
        return [];
      }
    }

    case "Call": {
      const results = evalBuiltin(value, ast.name, ast.args, ctx);
      const maxNodes = maxLogicalValueNodes(ctx);
      for (let i = 0; i < results.length; i++) {
        registerCompoundValue(results[i], maxNodes);
      }
      return results;
    }

    case "VarBind": {
      const values = evaluate(value, ast.value, ctx);
      return boundedFlatMap(ctx, values, (v) => {
        let newCtx: EvalContext | null = null;

        // Build list of patterns to try: primary pattern + alternatives
        const patternsToTry: DestructurePattern[] = [];
        if (ast.pattern) {
          patternsToTry.push(ast.pattern);
        } else if (ast.name) {
          patternsToTry.push({ type: "var", name: ast.name });
        }
        if (ast.alternatives) {
          for (const alternative of ast.alternatives) {
            patternsToTry.push(alternative);
          }
        }

        // Try each pattern until one matches
        for (const pattern of patternsToTry) {
          newCtx = bindPattern(ctx, pattern, v);
          if (newCtx !== null) {
            break; // Pattern matched
          }
        }

        if (newCtx === null) {
          // No pattern matched - skip this value
          return [];
        }

        return evaluate(value, ast.body, newCtx);
      });
    }

    case "VarRef": {
      // Special case: $ENV returns environment variables
      // Note: ast.name includes the $ prefix (e.g., "$ENV")
      if (ast.name === "$ENV") {
        // Convert Map to object for jq's internal representation (null-prototype prevents prototype pollution)
        return [ctx.env ? mapToRecord(ctx.env) : Object.create(null)];
      }
      // $ARGS exposes named/positional external arguments. jq orders the keys
      // as { positional, named }.
      if (ast.name === "$ARGS") {
        // Faithful to real jq: every named arg is kept as an ordinary data key
        // in insertion order, including prototype-sensitive names like
        // "__proto__". The null-prototype object makes this safe (no pollution).
        const named: Record<string, QueryValue> = Object.create(null);
        if (ctx.namedArgs) {
          for (const [name, value] of ctx.namedArgs) {
            // defineProperty (vs `named[name] = value`) stores a "__proto__" key
            // as a plain own data property instead of hitting the accessor.
            // @banned-pattern-ignore: null-prototype target; keys are inert data.
            Object.defineProperty(named, name, {
              value,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        const argsObj: Record<string, QueryValue> = Object.create(null);
        argsObj.positional = ctx.positionalArgs ? [...ctx.positionalArgs] : [];
        argsObj.named = named;
        return [argsObj];
      }
      const v = ctx.vars.get(ast.name);
      if (v !== undefined) return [v];
      // an unbound variable is jq's error, where a quiet null misled (1ctx query-dialect)
      if (ast.name === "$__loc__" && ctx.dialect !== "yq") {
        const loc: Record<string, QueryValue> = Object.create(null);
        loc.file = "<top-level>";
        loc.line = 1;
        return [loc];
      }
      throw new Error(`${ast.name} is not defined`);
    }

    case "Recurse": {
      const results: QueryValue[] = [];
      const seen = new WeakSet<object>();
      const stack: Array<{ val: QueryValue; depth: number }> = [
        { val: value, depth: 0 },
      ];
      while (stack.length > 0) {
        const entry = stack.pop();
        if (!entry) break;
        const { val, depth } = entry;
        chargeQueryWork(ctx);
        if (depth > ctx.limits.maxDepth) {
          throw queryLimitError(
            `query depth limit exceeded (${ctx.limits.maxDepth})`,
            "recursion",
          );
        }
        if (val && typeof val === "object") {
          if (seen.has(val as object)) continue;
          seen.add(val as object);
        }
        assertQueryResultCapacity(ctx, results.length);
        results.push(val);
        if (Array.isArray(val)) {
          for (let index = val.length - 1; index >= 0; index--) {
            stack.push({ val: val[index], depth: depth + 1 });
          }
        } else if (val && typeof val === "object") {
          const keys = Object.keys(val);
          for (let index = keys.length - 1; index >= 0; index--) {
            stack.push({
              // @banned-pattern-ignore: iterating via Object.keys() which only returns own properties
              val: (val as Record<string, unknown>)[keys[index]],
              depth: depth + 1,
            });
          }
        }
      }
      return results;
    }

    case "Optional": {
      const step = ast.expr;
      // jq's `?` after a step guards that step alone, so `.[].b?` keeps
      // the .b of the elements that have one; the step runs on the whole
      // term's input over each base, as a literal; mikefarah's yq guards
      // the whole path (1ctx jq-optional-step)
      if (
        ctx.dialect !== "yq" &&
        (step.type === "Field" ||
          step.type === "Index" ||
          step.type === "Slice" ||
          step.type === "Iterate") &&
        step.base
      ) {
        const bases = evaluate(value, step.base, ctx);
        return boundedFlatMap(ctx, bases, (b) => {
          try {
            return evaluate(
              value,
              { ...step, base: { type: "Literal", value: b } },
              ctx,
            );
          } catch (error) {
            rethrowFatalExecutionError(error);
            return [];
          }
        });
      }
      try {
        return evaluate(value, ast.expr, ctx);
      } catch (error) {
        rethrowFatalExecutionError(error);
        return [];
      }
    }

    case "StringInterp": {
      // one string per combination of the interpolations' outputs, the
      // first varying fastest, as jq builds them; upstream joined every
      // output into one string. A format (`@sh "..."`) renders each
      // value (1ctx jq-format-strings)
      const limit = ctx.limits.maxStringLength;
      let built: { text: string; bytes: number }[] = [{ text: "", bytes: 0 }];
      const append = (
        into: { text: string; bytes: number }[],
        from: { text: string; bytes: number },
        piece: string,
      ) => {
        const bytes = from.bytes + utf8ByteLength(piece);
        if (bytes > limit) {
          throw new ExecutionLimitError(
            `string size limit exceeded (${limit} bytes)`,
            "string_length",
          );
        }
        into.push({ text: from.text + piece, bytes });
      };
      for (const part of ast.parts) {
        const next: { text: string; bytes: number }[] = [];
        if (typeof part === "string") {
          for (const from of built) append(next, from, part);
          built = next;
          continue;
        }
        const vals = evaluate(value, part, ctx);
        assertQueryResultCapacity(ctx, 0, vals.length * built.length);
        for (const v of vals) {
          chargeQueryWork(ctx);
          if (getValueDepth(v, ctx.limits.maxDepth + 1) > ctx.limits.maxDepth) {
            throw queryLimitError(
              `query depth limit exceeded (${ctx.limits.maxDepth})`,
              "recursion",
            );
          }
          let piece: string;
          if (ast.format) {
            const formatted = evaluate(
              v,
              { type: "Call", name: ast.format, args: [] },
              ctx,
            )[0];
            piece = typeof formatted === "string" ? formatted : "";
          } else {
            piece =
              typeof v === "string"
                ? v
                : formatJsonValue(v, limit, {
                    compact: true,
                    limitKind: "string_length",
                  });
          }
          for (const from of built) append(next, from, piece);
        }
        built = next;
      }
      return built.map((b) => b.text);
    }

    case "UpdateOp": {
      // jq semantics through path(): one output per value of the right side (1ctx jq-paths)
      const updated = applyAssignment(value, ast.path, ast.op, ast.value, ctx);
      const maxNodes = maxLogicalValueNodes(ctx);
      for (const v of updated) registerCompoundValue(v, maxNodes);
      return updated;
    }

    case "Reduce": {
      const items = evaluate(value, ast.expr, ctx);
      let accumulator = evaluate(value, ast.init, ctx)[0];
      const maxDepth = ctx.limits.maxDepth ?? DEFAULT_MAX_JQ_DEPTH;
      for (const item of items) {
        let newCtx: EvalContext | null;
        if (ast.pattern) {
          newCtx = bindPattern(ctx, ast.pattern, item);
          if (newCtx === null) continue; // Pattern doesn't match, skip
        } else {
          newCtx = withVar(ctx, ast.varName, item);
        }
        accumulator = evaluate(accumulator, ast.update, newCtx)[0];
        // Check depth limit to prevent stack overflow with deeply nested structures
        if (getValueDepth(accumulator, maxDepth + 1) > maxDepth) {
          return [null];
        }
      }
      return [accumulator];
    }

    case "Foreach": {
      const items = evaluate(value, ast.expr, ctx);
      let state = evaluate(value, ast.init, ctx)[0];
      const foreachResults: QueryValue[] = [];
      for (const item of items) {
        try {
          let newCtx: EvalContext | null;
          if (ast.pattern) {
            newCtx = bindPattern(ctx, ast.pattern, item);
            if (newCtx === null) continue; // Pattern doesn't match, skip
          } else {
            newCtx = withVar(ctx, ast.varName, item);
          }
          state = evaluate(state, ast.update, newCtx)[0];
          if (ast.extract) {
            const extracted = evaluate(state, ast.extract, newCtx);
            appendQueryResults(ctx, foreachResults, extracted);
          } else {
            assertQueryResultCapacity(ctx, foreachResults.length);
            foreachResults.push(state);
          }
        } catch (e) {
          if (e instanceof BreakError) {
            throw e.withPrependedResults(foreachResults);
          }
          throw e;
        }
      }
      return foreachResults;
    }

    case "Label": {
      try {
        return evaluate(value, ast.body, {
          ...ctx,
          labels: new Set([...(ctx.labels ?? []), ast.name]),
        });
      } catch (e) {
        if (e instanceof BreakError && e.label === ast.name) {
          return e.partialResults;
        }
        throw e;
      }
    }

    case "Break": {
      throw new BreakError(ast.name);
    }

    case "Def": {
      // Register the function in context and evaluate the body
      // Functions are keyed by name/arity to allow overloading (e.g., def f: ...; def f(a): ...)
      // Store closure (current funcs map) for lexical scoping
      const newFuncs = new Map(ctx.funcs ?? []);
      const funcKey = `${ast.name}/${ast.params.length}`;
      // Capture the current funcs map as the closure for this function
      newFuncs.set(funcKey, {
        params: ast.params,
        body: ast.funcBody,
        closure: new Map(ctx.funcs ?? []),
        vars: ctx.vars,
      });
      const newCtx: EvalContext = { ...ctx, funcs: newFuncs };
      return evaluate(value, ast.body, newCtx);
    }

    default: {
      const _exhaustive: never = ast;
      throw new Error(
        `Unknown AST node type: ${(_exhaustive as AstNode).type}`,
      );
    }
  }
}

function normalizeIndex(idx: number, len: number): number {
  if (idx < 0) return Math.max(0, len + idx);
  return Math.min(idx, len);
}

const ARITHMETIC = new Set(["+", "-", "*", "/", "%"]);

export function evalBinaryOp(
  value: QueryValue,
  op: string,
  left: AstNode,
  right: AstNode,
  ctx: EvalContext,
): QueryValue[] {
  // (1ctx jq-compare)
  const order = ctx.dialect === "yq" ? compare : compareJq;
  // Short-circuit for 'and' and 'or'
  if (op === "and") {
    const leftVals = evaluate(value, left, ctx);
    return boundedFlatMap(ctx, leftVals, (l) => {
      if (!isTruthy(l)) return [false];
      const rightVals = evaluate(value, right, ctx);
      return boundedFlatMap(ctx, rightVals, (r) => [isTruthy(r)]);
    });
  }

  if (op === "or") {
    const leftVals = evaluate(value, left, ctx);
    return boundedFlatMap(ctx, leftVals, (l) => {
      if (isTruthy(l)) return [true];
      const rightVals = evaluate(value, right, ctx);
      return boundedFlatMap(ctx, rightVals, (r) => [isTruthy(r)]);
    });
  }

  if (op === "//") {
    const leftVals = evaluate(value, left, ctx);
    const nonNull = leftVals.filter(
      (v) => v !== null && v !== undefined && v !== false,
    );
    if (nonNull.length > 0) return nonNull;
    return evaluate(value, right, ctx);
  }

  // mikefarah's yq reads an operand's path without creating what is
  // missing: a missing key drops the result, or in + leaves the other
  // side (1ctx query-dialect)
  if (ctx.dialect === "yq" && ARITHMETIC.has(op)) {
    const leftMissing = missingPath(value, left);
    const rightMissing = missingPath(value, right);
    if (leftMissing || rightMissing) {
      if (op !== "+" || (leftMissing && rightMissing)) return [];
      return evaluate(value, leftMissing ? right : left, ctx);
    }
  }

  const leftVals = evaluate(value, left, ctx);
  const rightVals = evaluate(value, right, ctx);

  const resultCount = leftVals.length * rightVals.length;
  assertQueryResultCapacity(ctx, 0, resultCount);
  chargeQueryWork(ctx, resultCount);

  return leftVals.flatMap((l) =>
    rightVals.flatMap((r): QueryValue[] => {
      // mikefarah's concatenation and null rules, jq's errors (1ctx query-dialect)
      const mixed = mixedOperands(op, l, r, ctx.dialect);
      if (mixed !== undefined) return mixed;
      return [(() => {
      switch (op) {
        case "+":
          // jq: null + x = x, x + null = x
          if (l === null) return r;
          if (r === null) return l;
          if (typeof l === "number" && typeof r === "number") return l + r;
          if (typeof l === "string" && typeof r === "string") {
            const maxStringLength = ctx.limits.maxStringLength;
            const combinedBytes = utf8ByteLength(l) + utf8ByteLength(r);
            if (combinedBytes > maxStringLength) {
              throw new ExecutionLimitError(
                `string size limit exceeded (${maxStringLength} bytes)`,
                "string_length",
              );
            }
            return l + r;
          }
          if (Array.isArray(l) && Array.isArray(r)) {
            assertQueryResultCapacity(ctx, l.length, r.length);
            return registerCompoundValue(
              [...l, ...r],
              maxLogicalValueNodes(ctx),
            );
          }
          if (
            l &&
            r &&
            typeof l === "object" &&
            typeof r === "object" &&
            !Array.isArray(l) &&
            !Array.isArray(r)
          ) {
            return registerCompoundValue(
              nullPrototypeMerge(l, r),
              maxLogicalValueNodes(ctx),
            );
          }
          return unsupported(op, l, r);
        case "-":
          if (typeof l === "number" && typeof r === "number") return l - r;
          if (Array.isArray(l) && Array.isArray(r)) {
            const maxBytes = Math.min(
              ctx.limits.maxStringLength,
              ctx.limits.maxOutputSize,
            );
            const keyOf = (x: QueryValue): string =>
              formatJsonValue(x, maxBytes, {
                compact: true,
                limitKind: "string_length",
              });
            const rSet = new Set(r.map(keyOf));
            return l.filter((x) => !rSet.has(keyOf(x)));
          }
          if (typeof l === "string" && typeof r === "string") {
            // jq: strings cannot be subtracted - format truncates long strings
            // jq format: "string (\"truncated...) - no closing quote when truncated
            const formatStr = (s: string) =>
              // @banned-pattern-ignore: bounded <=10-char primitive string literal
              s.length > 10 ? `"${s.slice(0, 10)}...` : JSON.stringify(s);
            throw new Error(
              `string (${formatStr(l)}) and string (${formatStr(r)}) cannot be subtracted`,
            );
          }
          return unsupported(op, l, r);
        case "*":
          if (typeof l === "number" && typeof r === "number") return l * r;
          if (typeof l === "string" && typeof r === "number") {
            if (!Number.isFinite(r)) {
              throw new Error(`invalid string repetition count: ${r}`);
            }
            const repeatCount = Math.trunc(r);
            if (repeatCount < 0) return null;
            const inputBytes = utf8ByteLength(l);
            const maxStringLength = ctx.limits.maxStringLength;
            if (
              inputBytes > 0 &&
              repeatCount > Math.floor(maxStringLength / inputBytes)
            ) {
              throw new ExecutionLimitError(
                `string size limit exceeded (${maxStringLength} bytes)`,
                "string_length",
              );
            }
            return l.repeat(repeatCount);
          }
          {
            const lObj = asQueryRecord(l);
            const rObj = asQueryRecord(r);
            if (lObj && rObj) {
              return registerCompoundValue(
                deepMerge(lObj, rObj, {
                  maxDepth: ctx.limits.maxDepth,
                  visit: () => chargeQueryWork(ctx),
                }),
                maxLogicalValueNodes(ctx),
              );
            }
          }
          return unsupported(op, l, r);
        case "/":
          if (typeof l === "number" && typeof r === "number") {
            if (r === 0) {
              throw new Error(
                `number (${l}) and number (${r}) cannot be divided because the divisor is zero`,
              );
            }
            return l / r;
          }
          if (typeof l === "string" && typeof r === "string") {
            const parts = l.split(r);
            assertQueryResultCapacity(ctx, 0, parts.length);
            return parts;
          }
          return unsupported(op, l, r);
        case "%":
          if (typeof l === "number" && typeof r === "number") {
            if (r === 0) {
              throw new Error(
                `number (${l}) and number (${r}) cannot be divided (remainder) because the divisor is zero`,
              );
            }
            // jq: special handling for infinity modulo (but not NaN)
            if (!Number.isFinite(l) && !Number.isNaN(l)) {
              if (!Number.isFinite(r) && !Number.isNaN(r)) {
                // -infinity % infinity = -1, others = 0
                return l < 0 && r > 0 ? -1 : 0;
              }
              // infinity % finite = 0
              return 0;
            }
            return l % r;
          }
          return unsupported(op, l, r);
        case "==":
          return equalOperands(l, r, ctx);
        case "!=":
          return !equalOperands(l, r, ctx);
        // jq orders every pair of values, where upstream ordered only two
        // numbers or two strings (1ctx jq-compare)
        case "<":
          return order(l, r) < 0;
        case "<=":
          return order(l, r) <= 0;
        case ">":
          return order(l, r) > 0;
        case ">=":
          return order(l, r) >= 0;
        default:
          return null;
      }
      })()];
    }),
  );
}

// ============================================================================
// Builtins
// ============================================================================

function evalBuiltin(
  value: QueryValue,
  name: string,
  args: AstNode[],
  ctx: EvalContext,
): QueryValue[] {
  // where jq and mikefarah's yq part, and jq 1.8's errors (1ctx query-dialect)
  const dialectResult = evalDialectBuiltin(value, name, args, ctx, evaluate);
  if (dialectResult !== null) return dialectResult;

  // Handle simple single-argument math functions via lookup table
  const simpleMathFn = SIMPLE_MATH_FUNCTIONS.get(name);
  if (simpleMathFn) {
    if (typeof value === "number") return [simpleMathFn(value)];
    return [null];
  }

  // Delegate to extracted builtin handlers
  const mathResult = evalMathBuiltin(value, name, args, ctx, evaluate);
  if (mathResult !== null) return mathResult;

  const stringResult = evalStringBuiltin(value, name, args, ctx, evaluate);
  if (stringResult !== null) return stringResult;

  const dateResult = evalDateBuiltin(value, name, args, ctx, evaluate);
  if (dateResult !== null) return dateResult;

  const formatResult = evalFormatBuiltin(
    value,
    name,
    ctx.limits.maxDepth,
    Math.min(ctx.limits.maxStringLength, ctx.limits.maxOutputSize),
  );
  if (formatResult !== null) return formatResult;

  const typeResult = evalTypeBuiltin(value, name);
  if (typeResult !== null) return typeResult;

  const objectResult = evalObjectBuiltin(value, name, args, ctx, evaluate);
  if (objectResult !== null) return objectResult;

  const traversalOptions = {
    maxDepth: ctx.limits.maxDepth,
    visit: () => chargeQueryScan(ctx), // (1ctx query-scans)
  };
  const boundedCompareJq = (a: QueryValue, b: QueryValue): number =>
    compareJq(a, b, traversalOptions);
  const boundedContainsDeep = (a: QueryValue, b: QueryValue): boolean =>
    containsDeep(a, b, traversalOptions);
  const boundedDeepEqual = (a: QueryValue, b: QueryValue): boolean =>
    deepEqual(a, b, traversalOptions);

  const arrayResult = evalArrayBuiltin(
    value,
    name,
    args,
    ctx,
    evaluate,
    evaluateWithPartialResults,
    boundedCompareJq,
    isTruthy,
    boundedContainsDeep,
    ExecutionLimitError,
  );
  if (arrayResult !== null) return arrayResult;

  const pathResult = evalPathBuiltin(
    value,
    name,
    args,
    ctx,
    evaluate,
    isTruthy,
  );
  if (pathResult !== null) return pathResult;

  const indexResult = evalIndexBuiltin(
    value,
    name,
    args,
    ctx,
    evaluate,
    boundedDeepEqual,
  );
  if (indexResult !== null) return indexResult;

  const controlResult = evalControlBuiltin(
    value,
    name,
    args,
    ctx,
    evaluate,
    evaluateWithPartialResults,
    isTruthy,
    ExecutionLimitError,
  );
  if (controlResult !== null) return controlResult;

  const navigationResult = evalNavigationBuiltin(
    value,
    name,
    args,
    ctx,
    evaluate,
    isTruthy,
    getValueAtPath,
    evalBuiltin,
  );
  if (navigationResult !== null) return navigationResult;

  const sqlResult = evalSqlBuiltin(
    value,
    name,
    args,
    ctx,
    evaluate,
    boundedDeepEqual,
  );
  if (sqlResult !== null) return sqlResult;

  switch (name) {
    // keys, keys_unsorted, length, utf8bytelength, type, to_entries, from_entries,
    // with_entries, reverse, flatten, unique, tojson, tojsonstream, fromjson,
    // tostring, tonumber, toboolean, tostream, fromstream, truncate_stream
    // handled by evalObjectBuiltin
    //
    // sort, sort_by, bsearch, unique_by, group_by, max, max_by, min, min_by,
    // add, any, all, select, map, map_values, has, in, contains, inside
    // handled by evalArrayBuiltin
    //
    // getpath, setpath, delpaths, path, del, pick, paths, leaf_paths
    // handled by evalPathBuiltin
    //
    // index, rindex, indices handled by evalIndexBuiltin
    //
    // first, last, nth, range, limit, isempty, isvalid, skip, until, while, repeat
    // handled by evalControlBuiltin
    //
    // recurse, recurse_down, walk, transpose, combinations, parent, parents, root
    // handled by evalNavigationBuiltin
    //
    // IN, INDEX, JOIN handled by evalSqlBuiltin

    case "builtins":
      // Return list of all builtin functions with arity
      return [
        [
          "add/0",
          "all/0",
          "all/1",
          "all/2",
          "any/0",
          "any/1",
          "any/2",
          "arrays/0",
          "ascii/0",
          "ascii_downcase/0",
          "ascii_upcase/0",
          "booleans/0",
          "bsearch/1",
          "builtins/0",
          "combinations/0",
          "combinations/1",
          "contains/1",
          "debug/0",
          "del/1",
          "delpaths/1",
          "empty/0",
          "env/0",
          "error/0",
          "error/1",
          "explode/0",
          "first/0",
          "first/1",
          "flatten/0",
          "flatten/1",
          "floor/0",
          "from_entries/0",
          "fromdate/0",
          "fromjson/0",
          "getpath/1",
          "gmtime/0",
          "group_by/1",
          "gsub/2",
          "gsub/3",
          "has/1",
          "implode/0",
          "IN/1",
          "IN/2",
          "INDEX/1",
          "INDEX/2",
          "index/1",
          "indices/1",
          "infinite/0",
          "inside/1",
          "isempty/1",
          "isnan/0",
          "isnormal/0",
          "isvalid/1",
          "iterables/0",
          "join/1",
          "keys/0",
          "keys_unsorted/0",
          "last/0",
          "last/1",
          "length/0",
          "limit/2",
          "ltrimstr/1",
          "map/1",
          "map_values/1",
          "match/1",
          "match/2",
          "max/0",
          "max_by/1",
          "min/0",
          "min_by/1",
          "mktime/0",
          "modulemeta/1",
          "nan/0",
          "not/0",
          "nth/1",
          "nth/2",
          "null/0",
          "nulls/0",
          "numbers/0",
          "objects/0",
          "path/1",
          "paths/0",
          "paths/1",
          "pick/1",
          "range/1",
          "range/2",
          "range/3",
          "recurse/0",
          "recurse/1",
          "recurse_down/0",
          "repeat/1",
          "reverse/0",
          "rindex/1",
          "rtrimstr/1",
          "scalars/0",
          "scan/1",
          "scan/2",
          "select/1",
          "setpath/2",
          "skip/2",
          "sort/0",
          "sort_by/1",
          "split/1",
          "splits/1",
          "splits/2",
          "sqrt/0",
          "startswith/1",
          "strftime/1",
          "strings/0",
          "strptime/1",
          "sub/2",
          "sub/3",
          "test/1",
          "test/2",
          "to_entries/0",
          "toboolean/0",
          "todate/0",
          "tojson/0",
          "tostream/0",
          "fromstream/1",
          "truncate_stream/1",
          "tonumber/0",
          "tostring/0",
          "transpose/0",
          "trim/0",
          "ltrim/0",
          "rtrim/0",
          "type/0",
          "unique/0",
          "unique_by/1",
          "until/2",
          "utf8bytelength/0",
          "values/0",
          "walk/1",
          "while/2",
          "with_entries/1",
        ],
      ];

    // empty, not, null, true, false handled by evalTypeBuiltin

    case "error": {
      const msg = args.length > 0 ? evaluate(value, args[0], ctx)[0] : value;
      throw new JqError(
        msg,
        Math.min(ctx.limits.maxStringLength, ctx.limits.maxOutputSize),
      );
    }

    // first, last, nth, range handled by evalControlBuiltin

    // sort, sort_by, bsearch, unique_by, group_by, max, max_by, min, min_by,
    // add, any, all, select, map, map_values, has, in, contains, inside
    // handled by evalArrayBuiltin

    // getpath, setpath, delpaths, path, del, pick, paths, leaf_paths
    // handled by evalPathBuiltin

    // index, rindex, indices handled by evalIndexBuiltin

    case "env":
      // Convert Map to object for jq's internal representation (null-prototype prevents prototype pollution)
      return [ctx.env ? mapToRecord(ctx.env) : Object.create(null)];

    // recurse, recurse_down, walk, transpose, combinations, parent, parents, root
    // handled by evalNavigationBuiltin
    //
    // limit, isempty, isvalid, skip, until, while, repeat
    // handled by evalControlBuiltin

    case "debug":
      return [value];

    case "input_line_number":
      return [1];

    // parents, root handled by evalNavigationBuiltin
    // IN, INDEX, JOIN handled by evalSqlBuiltin

    default: {
      // Check for user-defined function by name/arity
      const funcKey = `${name}/${args.length}`;
      const userFunc = ctx.funcs?.get(funcKey) as
        | UserFunction // (1ctx jq-closures)
        | undefined;
      if (userFunc) {
        // User-defined function: bind parameters
        // In jq, parameters are "filters" that can produce multiple values.
        // We evaluate them in the calling context and store as literal values.
        //
        // Use the function's closure for lexical scoping, not the current context's funcs.
        // This ensures that functions capture the scope at definition time.
        const baseFuncs = (userFunc.closure ?? ctx.funcs ?? new Map()) as Map<
          string,
          UserFunction // (1ctx jq-closures)
        >;
        const newFuncs = new Map(baseFuncs);
        // Also add the current function itself so recursion works
        // an argument named as its caller's def must not call itself (1ctx jq-closures)
        if (!userFunc.argument) newFuncs.set(funcKey, userFunc);
        for (let i = 0; i < userFunc.params.length; i++) {
          const paramName = userFunc.params[i];
          const argExpr = args[i];
          if (argExpr) {
            // a filter argument runs where the body calls it, in the
            // caller's scope, as jq's closures; upstream pasted in its
            // outputs on the call's input (1ctx jq-closures)
            newFuncs.set(`${paramName}/0`, {
              params: [],
              body: argExpr,
              closure: ctx.funcs,
              vars: ctx.vars,
              argument: true,
            });
          }
        }
        // (1ctx jq-closures)
        const vars = userFunc.vars ?? ctx.vars;
        const newCtx: EvalContext = { ...ctx, funcs: newFuncs, vars };
        // `def f($x)` is `def f(x): x as $x`: the body runs once per value,
        // with $x bound, which upstream left unbound (null) (1ctx jq-paths)
        const dollars = userFunc.params.filter((p) => p.startsWith("$"));
        const bindDollars = (at: number, inner: EvalContext): QueryValue[] => {
          if (at === dollars.length) return evaluate(value, userFunc.body, inner);
          const param = dollars[at];
          const choices = evaluate(
            value,
            { type: "Call", name: param, args: [] },
            inner,
          );
          return boundedFlatMap(ctx, choices, (choice) => {
            const funcs = new Map(inner.funcs ?? []);
            funcs.set(`${param.slice(1)}/0`, {
              params: [],
              body: { type: "Literal", value: choice },
            });
            return bindDollars(
              at + 1,
              withVar({ ...inner, funcs }, param, choice),
            );
          });
        };
        return bindDollars(0, newCtx);
      }
      throw new Error(`Unknown function: ${name}`);
    }
  }
}
