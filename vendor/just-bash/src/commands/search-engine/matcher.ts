/**
 * Core content matching logic for search commands
 */

import { BoundedStringBuilder } from "../../bounded-builder.js";
import { utf8ByteLength } from "../../encoding.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../../interpreter/errors.js";
import type { UserRegex } from "../../regex/index.js";
import type { LineCondition, PreFilter } from "./regex.js";

/**
 * Substring fast-path check: returns true if at least one needle is present
 * in the line, meaning the regex *might* match. False means provably no match.
 *
 * For case-insensitive filters, the line is lowercased once per call. Both the
 * needles and the line are compared in lowercase.
 */
function preFilterMatches(preFilter: PreFilter, line: string): boolean {
  const haystack = preFilter.ignoreCase ? line.toLowerCase() : line;
  if (hasNeedle(preFilter.needles, haystack)) return true;
  // (1ctx rg) -i folds ſ to s, and toLowerCase keeps it; the needles are
  // ASCII under -i, and ſ and the Kelvin sign (which lowercases to k) are
  // the only letters outside ASCII that fold into it
  return (
    preFilter.ignoreCase &&
    haystack.includes("ſ") &&
    hasNeedle(preFilter.needles, haystack.replaceAll("ſ", "s"))
  );
}

function hasNeedle(needles: string[], haystack: string): boolean {
  for (let i = 0; i < needles.length; i++) {
    if (haystack.indexOf(needles[i]) !== -1) return true;
  }
  return false;
}

/**
 * Apply a replacement pattern using capture groups from a regex match
 * Supports: $& (full match), $1-$9 (numbered groups), $<name> (named groups)
 */
function applyReplacement(
  replacement: string,
  match: RegExpExecArray,
  maxBytes?: number,
): string {
  const builder =
    maxBytes !== undefined
      ? new BoundedStringBuilder(
          Math.max(0, maxBytes),
          "search replacement",
          () =>
            new ExecutionLimitError(
              `search: output size limit exceeded (${maxBytes} bytes)`,
              "output_size",
            ),
        )
      : null;
  const tokenRe = /\$(&|\d+|<([^>]+)>)/g;
  let lastIndex = 0;
  let result = "";
  for (
    let tok = tokenRe.exec(replacement);
    tok !== null;
    tok = tokenRe.exec(replacement)
  ) {
    const literal = replacement.slice(lastIndex, tok.index);
    const ref = tok[1];
    const namedGroup = tok[2];
    let sub: string;
    if (ref === "&") {
      sub = match[0];
    } else if (namedGroup !== undefined) {
      sub = match.groups?.[namedGroup] ?? "";
    } else {
      const groupNum = parseInt(ref, 10);
      sub = match[groupNum] ?? "";
    }
    if (builder) {
      builder.append(literal);
      builder.append(sub);
    } else {
      result += literal + sub;
    }
    lastIndex = tok.index + tok[0].length;
  }
  const tail = replacement.slice(lastIndex);
  if (builder) {
    builder.append(tail);
    return builder.build();
  }
  return result + tail;
}

export interface SearchOptions {
  /** Select non-matching lines */
  invertMatch?: boolean;
  /** Print line number with output lines */
  showLineNumbers?: boolean;
  /** Print only a count of matching lines */
  countOnly?: boolean;
  /** Count individual matches instead of lines (--count-matches) */
  countMatches?: boolean;
  /** Filename prefix for output (empty string for no prefix) */
  filename?: string;
  /** Show only the matching parts of lines */
  onlyMatching?: boolean;
  /** Print NUM lines of leading context */
  beforeContext?: number;
  /** Print NUM lines of trailing context */
  afterContext?: number;
  /**
   * (1ctx search-engine) Stop after NUM selected lines: undefined or negative is no
   * limit, 0 selects nothing
   */
  maxCount?: number;
  /** Classify matches in trailing context after maxCount; false for grep. */
  matchBeyondMaxCount?: boolean;
  /** Separator between context groups (default: --); (1ctx search-engine) null for none */
  contextSeparator?: string | null;
  /**
   * (1ctx search-engine) Separate groups even with zero lines of context, as GNU grep
   * does when a context option was given
   */
  groupSeparators?: boolean;
  /** (1ctx search-engine) An earlier file printed lines, so a first group is separated */
  separateFirstGroup?: boolean;
  /** Show column number of first match */
  showColumn?: boolean;
  /** Output each match separately (vimgrep format) */
  vimgrep?: boolean;
  /** Show byte offset of each match */
  showByteOffset?: boolean;
  /** Replace matched text with this string */
  replace?: string | null;
  /** (1ctx rg) Builds each replacement in place of `replace`'s own syntax */
  expand?: (match: RegExpExecArray, maxBytes?: number) => string;
  /** Print all lines (matches use :, non-matches use -) */
  passthru?: boolean;
  /** Enable multiline matching (patterns can span lines) */
  multiline?: boolean;
  /** If \K was used, this is the capture group index containing the "real" match */
  kResetGroup?: number;
  /** (1ctx search-engine) A match counts only with no word character on either side */
  wholeWord?: boolean;
  /** (1ctx rg) A match starts a word, rg's leading \< */
  wordStart?: boolean;
  /** (1ctx rg) A match ends a word, rg's trailing \> */
  wordEnd?: boolean;
  /** (1ctx rg) A line's final \r is left out of matching, rg --crlf */
  crlf?: boolean;
  /**
   * (1ctx rg) What a printed line becomes, rg's -M and --trim: `starts` are
   * where matches begin in `text`, for the words that count them, and
   * `ends` the bytes of the line's terminator, which -M counts
   */
  display?: (
    text: string,
    kind: LineKind,
    starts: number[],
    ends: number,
  ) => string;
  /** (1ctx grep) Patterns a line must also match, grep -P's leading lookaheads */
  conditions?: LineCondition[];
  /** (1ctx rg) -o with -v prints the selected lines whole, as ripgrep */
  invertedLines?: boolean;
  /** (1ctx search-engine) -o prints an empty line for an empty match, as ripgrep */
  printEmptyMatches?: boolean;
  /** (1ctx search-engine) -o still prints context lines whole, as ripgrep; GNU grep not */
  contextWithOnlyMatching?: boolean;
  /** (1ctx search-engine) -c with -o counts matches, as ripgrep; GNU grep counts lines */
  countOnlyMatching?: boolean;
  /** (1ctx rg) Written in place of : and - after each field (rg's separators) */
  fieldSeparators?: { match: string; context: string };
  /** (1ctx grep) Written after the file name in place of : and - (grep -Z) */
  nameSeparator?: string;
  /** (1ctx grep) A tab after the line's head (grep -T) */
  initialTab?: boolean;
  /** (1ctx grep) Line numbers and byte offsets padded to this width (grep -T) */
  offsetWidth?: number;
  /** (1ctx grep) What ends a line in and out: newline, or NUL for grep -z */
  lineTerminator?: string;
  /** (1ctx rg) Decide only whether and how often lines are selected */
  selectOnly?: boolean;
  /**
   * Optional substring fast-path: skip RE2 entirely for lines where no needle
   * is present. Pre-computed by buildRegex from the source pattern.
   */
  preFilter?: PreFilter | null;
  /** Maximum synchronous matching/formatting work units. */
  maxWork?: number;
  /** Maximum retained match objects. */
  maxMatches?: number;
  /** Maximum formatted output size in UTF-8 bytes. */
  maxOutputBytes?: number;
  /** Cooperative cancellation signal checked during long scans. */
  signal?: AbortSignal;
}

/**
 * (1ctx rg) A printed line: a selected one, a context one, one -o match, or
 * a selected one whose matches are drawn apart (replaced, --vimgrep or
 * --column).
 */
export type LineKind = "match" | "context" | "only" | "spans";

export interface SearchResult {
  /** The formatted output string */
  output: string;
  /** Whether any matches were found */
  matched: boolean;
  /** Number of matches found */
  matchCount: number;
}

/** (1ctx grep) One match in a line, in UTF-16 offsets. */
interface Hit {
  /** the reported match: the \K or kept group when there is one */
  start: number;
  end: number;
  /** the whole match, where a replacement is read from */
  fullStart: number;
  fullEnd: number;
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** (1ctx search-engine) The code point ending just before `index`, or "" at the start. */
function charBefore(line: string, index: number): string {
  if (index <= 0) return "";
  const low = line.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = line.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return line.slice(index - 2, index);
  }
  return line[index - 1];
}

/** (1ctx search-engine) The index one code point after `index`. */
function nextIndex(line: string, index: number): number {
  const code = line.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < line.length) {
    const low = line.charCodeAt(index + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return index + 2;
  }
  return index + 1;
}

function isWordBefore(line: string, index: number): boolean {
  const ch = charBefore(line, index);
  return ch !== "" && WORD_CHAR.test(ch);
}

function isWordAt(line: string, index: number): boolean {
  if (index >= line.length) return false;
  return WORD_CHAR.test(String.fromCodePoint(line.codePointAt(index) ?? 0));
}

/** (1ctx search-engine) No word character touches the span on either side. */
export function isWholeWord(line: string, start: number, end: number): boolean {
  return !isWordBefore(line, start) && !isWordAt(line, end);
}

/** (1ctx search-engine rg) The word checks a match must pass: -w, and rg's \< and \>. */
export interface WordEdges {
  whole?: boolean;
  start?: boolean;
  end?: boolean;
}

function startOk(edges: WordEdges, line: string, index: number): boolean {
  if ((edges.whole || edges.start) && isWordBefore(line, index)) return false;
  return !edges.start || isWordAt(line, index);
}

function endOk(edges: WordEdges, line: string, index: number): boolean {
  if ((edges.whole || edges.end) && isWordAt(line, index)) return false;
  return !edges.end || isWordBefore(line, index);
}

/** (1ctx search-engine rg) Whether a span passes the word checks. */
export function edgesOk(
  edges: WordEdges,
  line: string,
  start: number,
  end: number,
): boolean {
  return startOk(edges, line, start) && endOk(edges, line, end);
}

/**
 * (1ctx grep search-engine) Finds matches in one line: the \K group, the -w check done in code
 * as GNU grep does (no word character on either side, a shorter match at
 * the same start tried before a later start), and RE2 never asked past the
 * end of the line.
 */
class LineMatcher {
  constructor(
    private readonly regex: UserRegex,
    private readonly keepGroup: number | undefined,
    private readonly edges: WordEdges,
    private readonly charge: (amount?: number) => void,
    private readonly conditions: LineCondition[] = [],
  ) {}

  private raw(line: string, from: number): Hit | null {
    if (from > line.length) return null;
    this.charge();
    if (this.keepGroup === undefined) {
      const span = this.regex.scan(line, from);
      if (span === null) return null;
      return {
        start: span.start,
        end: span.end,
        fullStart: span.start,
        fullEnd: span.end,
      };
    }
    const spans = this.regex.groups(line, from);
    if (spans === null) return null;
    const kept = spans[this.keepGroup] ?? spans[0];
    const start = kept.start < 0 ? spans[0].end : kept.start;
    const end = kept.start < 0 ? spans[0].end : kept.end;
    return { start, end, fullStart: spans[0].start, fullEnd: spans[0].end };
  }

  find(line: string, from: number): Hit | null {
    for (const { regex, negated } of this.conditions) {
      this.charge();
      if ((regex.scan(line, 0) === null) !== negated) return null;
    }
    const { whole, start: atStart, end: atEnd } = this.edges;
    if (!whole && !atStart && !atEnd) return this.raw(line, from);
    let pos = from;
    while (pos <= line.length) {
      const hit = this.raw(line, pos);
      if (hit === null) return null;
      const start = hit.start;
      if (startOk(this.edges, line, start)) {
        if (endOk(this.edges, line, hit.end)) return hit;
        const shorter = this.shorter(line, hit);
        if (shorter !== null) return shorter;
      }
      // the next start with no word character before it
      pos = start < line.length ? nextIndex(line, start) : start + 1;
      while (pos <= line.length && (whole || atStart) && isWordBefore(line, pos)) {
        pos = nextIndex(line, pos);
      }
    }
    return null;
  }

  /** The longest match at the same start that ends before a non-word character. */
  private shorter(line: string, hit: Hit): Hit | null {
    if (this.keepGroup !== undefined) return null;
    for (let k = hit.end - 1; k >= hit.start; k--) {
      if (!endOk(this.edges, line, k)) continue;
      // (1ctx search-engine) a retry re-reads the prefix: cubic on a hostile line, so it
      // pays toward the work limit and fails in seconds, not minutes
      this.charge(1 + ((k - hit.start) >> 6));
      const candidate = this.raw(line.slice(0, k), hit.start);
      if (candidate === null || candidate.start !== hit.start) return null;
      if (endOk(this.edges, line, candidate.end)) return candidate;
      k = candidate.end;
    }
    return null;
  }

  /**
   * Every match in the line in order. An empty match right where the last
   * one ended is skipped, and the search then moves one code point on.
   */
  *all(line: string): Generator<Hit> {
    let pos = 0;
    let lastEnd = -1;
    while (pos <= line.length) {
      const hit = this.find(line, pos);
      if (hit === null) return;
      const empty = hit.end === hit.start;
      if (!(empty && hit.start === lastEnd)) yield hit;
      lastEnd = hit.end;
      const resume = Math.max(hit.end, hit.start);
      pos =
        empty || resume <= pos
          ? resume < line.length
            ? nextIndex(line, resume)
            : resume + 1
          : resume;
    }
  }
}

/** (1ctx search-engine) UTF-8 byte offsets of positions in one line, walked forward. */
class ByteCounter {
  private index = 0;
  private bytes = 0;
  constructor(private readonly line: string) {}
  at(index: number): number {
    if (index < this.index) {
      this.index = 0;
      this.bytes = 0;
    }
    this.bytes += utf8ByteLength(this.line.slice(this.index, index));
    this.index = index;
    return this.bytes;
  }
}

/**
 * Search content for regex matches and format output
 *
 * Handles:
 * - Count only mode (-c)
 * - Line numbers (-n)
 * - Invert match (-v)
 * - Only matching (-o)
 * - Context lines (-A, -B, -C)
 * - Max count (-m)
 */
export function searchContent(
  content: string,
  regex: UserRegex,
  options: SearchOptions = {},
): SearchResult {
  const {
    invertMatch = false,
    showLineNumbers = false,
    countOnly = false,
    countMatches = false,
    filename = "",
    onlyMatching = false,
    beforeContext = 0,
    afterContext = 0,
    countOnlyMatching = false,
    maxCount,
    matchBeyondMaxCount = countOnlyMatching,
    contextSeparator = "--",
    groupSeparators = beforeContext > 0 || afterContext > 0,
    separateFirstGroup = false,
    showColumn = false,
    vimgrep = false,
    showByteOffset = false,
    replace = null,
    expand,
    passthru = false,
    multiline = false,
    kResetGroup,
    wholeWord = false,
    wordStart = false,
    wordEnd = false,
    crlf = false,
    display,
    conditions = [],
    printEmptyMatches = false,
    invertedLines = false,
    contextWithOnlyMatching = false,
    nameSeparator,
    fieldSeparators,
    initialTab = false,
    offsetWidth = 0,
    lineTerminator = "\n",
    selectOnly = false,
    preFilter,
    maxWork,
    maxMatches,
    maxOutputBytes,
    signal,
  } = options;

  // (1ctx search-engine) -m 0 selects nothing
  const limit =
    maxCount === undefined || !(maxCount >= 0)
      ? Number.POSITIVE_INFINITY
      : maxCount;
  if (limit === 0) return { output: "", matched: false, matchCount: 0 };

  // Multiline mode: search entire content as one string
  if (multiline) {
    return searchContentMultiline(content, regex, {
      invertMatch,
      showLineNumbers,
      countOnly,
      countMatches,
      filename,
      onlyMatching,
      beforeContext,
      afterContext,
      maxCount: limit,
      contextSeparator,
      showColumn,
      showByteOffset,
      replace,
      expand,
      kResetGroup,
      preFilter,
      maxWork,
      maxMatches,
      maxOutputBytes,
      signal,
    });
  }

  let work = 0;
  const chargeWork = (amount = 1): void => {
    if (signal?.aborted) throw new ExecutionAbortedError();
    work += amount;
    if (maxWork !== undefined && work > maxWork) {
      throw new ExecutionLimitError(
        `search: matching work limit exceeded (${maxWork})`,
        "iterations",
      );
    }
  };
  const outputLines: string[] = [];
  let outputBytes = 0;
  const pushOutput = (value: string): void => {
    if (maxMatches !== undefined && outputLines.length >= maxMatches) {
      throw new ExecutionLimitError(
        `search: result limit exceeded (${maxMatches})`,
        "array_elements",
      );
    }
    if (maxOutputBytes !== undefined) {
      const lineBytes = utf8ByteLength(value) + 1;
      if (lineBytes > maxOutputBytes - outputBytes) {
        throw new ExecutionLimitError(
          `search: output size limit exceeded (${maxOutputBytes} bytes)`,
          "output_size",
        );
      }
      outputBytes += lineBytes;
    }
    outputLines.push(value);
  };

  const counting = countOnly || countMatches;
  // (1ctx rg) rg --crlf ends the lines it writes itself with \r\n
  const eol = crlf ? "\r" : "";
  const countResult = (count: number): SearchResult => {
    const name = filename ? `${filename}${nameSeparator ?? ":"}` : "";
    return {
      output: `${name}${count}${eol}\n`,
      matched: count > 0,
      matchCount: count,
    };
  };

  // File-level fast path: no needle anywhere means no line can match.
  if (preFilter && !invertMatch && !preFilterMatches(preFilter, content)) {
    return counting
      ? countResult(0)
      : { output: "", matched: false, matchCount: 0 };
  }

  let prospectiveLineCount = 1;
  const terminatorCode = lineTerminator.charCodeAt(0);
  for (let index = 0; index < content.length; index++) {
    if ((index & 1023) === 0) chargeWork();
    if (content.charCodeAt(index) === terminatorCode) {
      prospectiveLineCount++;
      if (maxMatches !== undefined && prospectiveLineCount > maxMatches) {
        throw new ExecutionLimitError(
          `search: line limit exceeded (${maxMatches})`,
          "array_elements",
        );
      }
    }
  }

  const lines = content.split(lineTerminator);
  const lineCount = lines.length;
  // Handle trailing empty line from split if content ended with newline
  const lastIdx =
    lineCount > 0 && lines[lineCount - 1] === "" ? lineCount - 1 : lineCount;

  const matcher = new LineMatcher(
    regex,
    kResetGroup,
    { whole: wholeWord, start: wordStart, end: wordEnd },
    chargeWork,
    conditions,
  );
  // (1ctx rg) what the pattern sees of a line: without its \r under --crlf
  const subject = (i: number): string =>
    crlf && lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
  const show = (
    text: string,
    kind: LineKind,
    starts: number[],
    i?: number,
  ): string => {
    if (!display) return text;
    const ends = i !== undefined && i < lineCount - 1 ? lineTerminator.length : 0;
    return display(text, kind, starts, ends);
  };
  const lineMatches = (line: string): boolean => {
    if (preFilter && !preFilterMatches(preFilter, line)) return false;
    return matcher.find(line, 0) !== null;
  };
  const isSelected = (i: number): boolean => {
    chargeWork();
    return lineMatches(subject(i)) !== invertMatch;
  };

  // Count modes: selected lines, or with --count-matches their matches
  if (counting || selectOnly) {
    const perMatch = (countMatches || (onlyMatching && countOnlyMatching)) &&
      !invertMatch;
    let selected = 0;
    let count = 0;
    for (let i = 0; i < lastIdx && selected < limit; i++) {
      if (!isSelected(i)) continue;
      selected++;
      if (!counting) break;
      if (!perMatch) {
        count++;
        continue;
      }
      for (const _ of matcher.all(subject(i))) {
        chargeWork();
        count++;
      }
    }
    if (counting) return countResult(count);
    return { output: "", matched: selected > 0, matchCount: selected };
  }

  // Byte offsets are UTF-8, of the line's start or with -o the match's.
  const lineStarts: number[] = [];
  if (showByteOffset) {
    let offset = 0;
    for (let i = 0; i < lastIdx; i++) {
      lineStarts.push(offset);
      offset += utf8ByteLength(lines[i]) + utf8ByteLength(lineTerminator);
    }
  }

  const head = (i: number, mark: string, byte: number | null, col?: number) => {
    const sep = fieldSeparators
      ? mark === ":"
        ? fieldSeparators.match
        : fieldSeparators.context
      : mark;
    let prefix = "";
    if (filename) prefix += `${filename}${nameSeparator ?? sep}`;
    if (showLineNumbers) {
      prefix += `${String(i + 1).padStart(offsetWidth)}${sep}`;
    }
    if (col !== undefined) prefix += `${col}${sep}`;
    if (byte !== null) prefix += `${String(byte).padStart(offsetWidth)}${sep}`;
    if (initialTab && prefix !== "") prefix += "\t";
    return prefix;
  };

  const replaceHit = (
    line: string,
    hit: Hit,
    rep: string,
    lineBytes = 0,
  ): string => {
    regex.lastIndex = hit.fullStart;
    const match = regex.exec(line);
    if (match === null) return rep;
    const remaining =
      maxOutputBytes === undefined
        ? undefined
        : Math.max(0, maxOutputBytes - outputBytes - lineBytes);
    return expand
      ? expand(match, remaining)
      : applyReplacement(rep, match, remaining);
  };

  /** (1ctx rg) The line with every match replaced, and where each begins. */
  const replaced = (i: number, rep: string): [string, number[]] => {
    const line = lines[i];
    const sub = subject(i);
    let out = "";
    let last = 0;
    let lineBytes = 0;
    const starts: number[] = [];
    for (const hit of matcher.all(sub)) {
      chargeWork();
      if (hit.end === hit.start && !printEmptyMatches) continue;
      out += line.slice(last, hit.start);
      starts.push(out.length);
      const piece = replaceHit(sub, hit, rep, lineBytes);
      lineBytes += utf8ByteLength(piece);
      out += piece;
      last = hit.end;
    }
    return [out + line.slice(last), starts];
  };

  const hitStarts = (i: number): number[] => {
    const starts: number[] = [];
    if (!display) return starts;
    for (const hit of matcher.all(subject(i))) {
      chargeWork();
      starts.push(hit.start);
    }
    return starts;
  };

  const printSelected = (i: number): void => {
    const line = lines[i];
    const sub = subject(i);
    if (onlyMatching && !(invertMatch && invertedLines)) {
      const bytes = new ByteCounter(sub);
      for (const hit of matcher.all(sub)) {
        chargeWork();
        if (hit.end === hit.start && !printEmptyMatches) continue;
        const text =
          replace !== null
            ? replaceHit(sub, hit, replace)
            : sub.slice(hit.start, hit.end);
        const byte = showByteOffset
          ? lineStarts[i] + bytes.at(hit.start)
          : null;
        const col = showColumn ? bytes.at(hit.start) + 1 : undefined;
        pushOutput(head(i, ":", byte, col) + show(text, "only", [0]) + eol);
      }
      return;
    }
    const byte = showByteOffset ? lineStarts[i] : null;
    if (vimgrep) {
      // (1ctx rg) replaced once, printed once per match
      const [text, starts] =
        replace !== null ? replaced(i, replace) : [line, hitStarts(i)];
      const shown = show(text, "spans", starts, i);
      const bytes = new ByteCounter(sub);
      for (const hit of matcher.all(sub)) {
        chargeWork();
        pushOutput(head(i, ":", byte, bytes.at(hit.start) + 1) + shown);
      }
      return;
    }
    let text = line;
    let col: number | undefined;
    let kind: LineKind = "match";
    let starts: number[] = [];
    if ((showColumn || replace !== null) && !invertMatch) {
      const first = matcher.find(sub, 0);
      if (showColumn) {
        col = first ? utf8ByteLength(sub.slice(0, first.start)) + 1 : 1;
      }
      kind = "spans";
      if (replace !== null) [text, starts] = replaced(i, replace);
      else starts = hitStarts(i);
    } else if (showColumn) {
      col = 1;
    }
    pushOutput(head(i, ":", byte, col) + show(text, kind, starts, i));
  };

  const printContext = (i: number): void => {
    if (onlyMatching && !contextWithOnlyMatching) return;
    const byte = showByteOffset ? lineStarts[i] : null;
    pushOutput(head(i, "-", byte, undefined) + show(lines[i], "context", [], i));
  };

  let matchCount = 0;

  // Passthru mode: print all lines, matches use :, non-matches use -
  if (passthru) {
    for (let i = 0; i < lastIdx; i++) {
      if (matchCount < limit && isSelected(i)) {
        matchCount++;
        printSelected(i);
      } else {
        printContext(i);
      }
    }
    return {
      output: joinOutput(outputLines, lineTerminator),
      matched: matchCount > 0,
      matchCount,
    };
  }

  // A selected line is always printed as one, even inside an earlier
  // line's after-context; context lines are placed as GNU grep places them.
  let lastPrinted = -1;
  let pendingAfter = 0;
  const separate = (start: number) => {
    if (!groupSeparators || contextSeparator === null) return;
    const gap =
      lastPrinted >= 0 ? start > lastPrinted + 1 : separateFirstGroup;
    if (gap) pushOutput(contextSeparator);
  };
  for (let i = 0; i < lastIdx; i++) {
    if (matchCount >= limit) {
      // After the last counted line, rg still labels a matching trailing line
      // as a match. GNU grep leaves every trailing line as context.
      if (pendingAfter <= 0) break;
      if (matchBeyondMaxCount && isSelected(i)) printSelected(i);
      else printContext(i);
      lastPrinted = i;
      pendingAfter--;
      continue;
    }
    if (isSelected(i)) {
      const start = Math.max(i - beforeContext, lastPrinted + 1);
      separate(start);
      for (let j = start; j < i; j++) {
        printContext(j);
        lastPrinted = j;
      }
      printSelected(i);
      lastPrinted = i;
      matchCount++;
      pendingAfter = afterContext;
    } else if (pendingAfter > 0) {
      printContext(i);
      lastPrinted = i;
      pendingAfter--;
    }
  }

  return {
    output: joinOutput(outputLines, lineTerminator),
    matched: matchCount > 0,
    matchCount,
  };
}

function joinOutput(lines: string[], terminator: string): string {
  if (lines.length === 0) return "";
  return `${lines.join(terminator)}${terminator}`;
}

/**
 * Multiline search - searches entire content as one string
 * Patterns can match across line boundaries (e.g., 'foo\nbar')
 */
function searchContentMultiline(
  content: string,
  regex: UserRegex,
  options: {
    invertMatch: boolean;
    showLineNumbers: boolean;
    countOnly: boolean;
    countMatches: boolean;
    filename: string;
    onlyMatching: boolean;
    beforeContext: number;
    afterContext: number;
    maxCount: number;
    contextSeparator: string | null;
    showColumn: boolean;
    showByteOffset: boolean;
    replace: string | null;
    expand?: (match: RegExpExecArray, maxBytes?: number) => string;
    kResetGroup?: number;
    preFilter?: PreFilter | null;
    maxWork?: number;
    maxMatches?: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
  },
): SearchResult {
  const {
    invertMatch,
    showLineNumbers,
    countOnly,
    countMatches,
    filename,
    onlyMatching,
    beforeContext,
    afterContext,
    maxCount,
    contextSeparator,
    showColumn,
    showByteOffset,
    replace,
    expand,
    kResetGroup,
    preFilter,
    maxWork,
    maxMatches,
    maxOutputBytes,
    signal,
  } = options;

  let work = 0;
  const chargeWork = (amount = 1): void => {
    if (signal?.aborted) throw new ExecutionAbortedError();
    work += amount;
    if (maxWork !== undefined && work > maxWork) {
      throw new ExecutionLimitError(
        `search: matching work limit exceeded (${maxWork})`,
        "iterations",
      );
    }
  };
  const outputLines: string[] = [];
  let outputBytes = 0;
  const pushOutput = (value: string): void => {
    if (maxOutputBytes !== undefined) {
      const lineBytes = utf8ByteLength(value) + 1;
      if (lineBytes > maxOutputBytes - outputBytes) {
        throw new ExecutionLimitError(
          `search: output size limit exceeded (${maxOutputBytes} bytes)`,
          "output_size",
        );
      }
      outputBytes += lineBytes;
    }
    outputLines.push(value);
  };

  // File-level preFilter: if no needle appears anywhere in the content, no line can match.
  // Only safe when not inverting — an invert-match scan must check every line.
  if (preFilter && !invertMatch && !preFilterMatches(preFilter, content)) {
    if (countOnly || countMatches) {
      const countStr = filename ? `${filename}:0` : "0";
      return { output: `${countStr}\n`, matched: false, matchCount: 0 };
    }
    return { output: "", matched: false, matchCount: 0 };
  }

  // Build line offset map: lineOffsets[i] = byte offset where line i starts
  const lineOffsets: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if ((i & 1023) === 0) chargeWork();
    if (content[i] === "\n") {
      if (maxMatches !== undefined && lineOffsets.length >= maxMatches) {
        throw new ExecutionLimitError(
          `search: line index limit exceeded (${maxMatches})`,
          "array_elements",
        );
      }
      lineOffsets.push(i + 1);
    }
  }

  const lines = content.split("\n");
  const lineCount = lines.length;
  const lastIdx =
    lineCount > 0 && lines[lineCount - 1] === "" ? lineCount - 1 : lineCount;

  // Helper: convert byte offset to line number (0-indexed)
  const getLineIndex = (byteOffset: number): number => {
    let low = 0;
    let high = lineOffsets.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (lineOffsets[middle] <= byteOffset) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return Math.max(0, low - 1);
  };

  // Helper: get column within line (1-indexed)
  const getColumn = (byteOffset: number): number => {
    const lineIdx = getLineIndex(byteOffset);
    return byteOffset - lineOffsets[lineIdx] + 1;
  };

  // Count modes do not need to retain every match. Regex matches are ordered
  // by start offset, so a single high-water mark is sufficient to count the
  // union of lines touched by matches without a potentially huge Set.
  if (countOnly || countMatches) {
    let individualMatchCount = 0;
    let matchedLineCount = 0;
    let lastMatchedLine = -1;

    regex.lastIndex = 0;
    for (
      let match = regex.exec(content);
      match !== null;
      match = regex.exec(content)
    ) {
      chargeWork();
      if (individualMatchCount >= maxCount) break;

      individualMatchCount++;
      if (!countMatches) {
        const startLine = getLineIndex(match.index);
        const endLine = getLineIndex(
          match.index + Math.max(0, match[0].length - 1),
        );
        const firstNewLine = Math.max(startLine, lastMatchedLine + 1);
        if (firstNewLine <= endLine) {
          matchedLineCount += endLine - firstNewLine + 1;
          lastMatchedLine = endLine;
        }
      }

      if (match[0].length === 0) regex.lastIndex++;
    }

    const matchCount = countMatches
      ? invertMatch
        ? 0
        : individualMatchCount
      : invertMatch
        ? lastIdx - matchedLineCount
        : matchedLineCount;
    const countStr = filename
      ? `${filename}:${matchCount}`
      : String(matchCount);
    return { output: `${countStr}\n`, matched: matchCount > 0, matchCount };
  }

  // First pass: find all match spans
  const matchSpans: Array<{
    startLine: number;
    endLine: number;
    byteOffset: number;
    column: number;
    matchText: string;
    /** (1ctx rg) the whole match's length and what replaces it */
    length: number;
    replacement: string;
  }> = [];

  let replacedBytes = 0;
  const replacementOf = (match: RegExpExecArray): string => {
    if (replace === null) return "";
    const remaining =
      maxOutputBytes === undefined
        ? undefined
        : Math.max(0, maxOutputBytes - replacedBytes);
    const text = expand
      ? expand(match, remaining)
      : applyReplacement(replace, match, remaining);
    replacedBytes += utf8ByteLength(text);
    return text;
  };

  regex.lastIndex = 0;
  for (
    let match = regex.exec(content);
    match !== null;
    match = regex.exec(content)
  ) {
    chargeWork();
    if (matchSpans.length >= maxCount) break;
    if (maxMatches !== undefined && matchSpans.length >= maxMatches) {
      throw new ExecutionLimitError(
        `search: match limit exceeded (${maxMatches})`,
        "array_elements",
      );
    }

    const startLine = getLineIndex(match.index);
    const endLine = getLineIndex(
      match.index + Math.max(0, match[0].length - 1),
    );
    // If \K was used, extract from the capture group instead of full match
    const extractedMatch =
      kResetGroup !== undefined ? (match[kResetGroup] ?? "") : match[0];
    matchSpans.push({
      startLine,
      endLine,
      byteOffset: match.index,
      column: getColumn(match.index),
      matchText: extractedMatch,
      length: match[0].length,
      replacement: replacementOf(match),
    });

    // Prevent infinite loop on zero-length matches
    if (match[0].length === 0) regex.lastIndex++;
  }

  // Inverted match: output lines not part of any match
  if (invertMatch) {
    const matchedLines = new Set<number>();
    for (const span of matchSpans) {
      for (let i = span.startLine; i <= span.endLine; i++) {
        chargeWork();
        matchedLines.add(i);
      }
    }

    for (let i = 0; i < lastIdx; i++) {
      chargeWork();
      if (!matchedLines.has(i)) {
        let line = lines[i];
        if (showLineNumbers) line = `${i + 1}:${line}`;
        if (filename) line = `${filename}:${line}`;
        pushOutput(line);
      }
    }

    return {
      output: outputLines.length > 0 ? `${outputLines.join("\n")}\n` : "",
      matched: outputLines.length > 0,
      matchCount: outputLines.length,
    };
  }

  // No matches found
  if (matchSpans.length === 0) {
    return { output: "", matched: false, matchCount: 0 };
  }

  // Output with context
  const printedLines = new Set<number>();
  let lastPrintedLine = -1;

  // (1ctx rg) prefixes for each line of a printed piece, numbered on
  const printPiece = (
    text: string,
    firstLine: number,
    span: { byteOffset: number; column: number },
  ): void => {
    const pieces = text.split("\n");
    for (let n = 0; n < pieces.length; n++) {
      let prefix = filename ? `${filename}:` : "";
      if (showByteOffset && n === 0) prefix += `${span.byteOffset}:`;
      if (showLineNumbers) prefix += `${firstLine + n + 1}:`;
      if (showColumn && n === 0) prefix += `${span.column}:`;
      pushOutput(prefix + pieces[n]);
    }
  };

  for (let k = 0; k < matchSpans.length; k++) {
    const span = matchSpans[k];
    chargeWork();
    // (1ctx rg) a replacement rewrites every match on the lines it prints
    let endLine = span.endLine;
    let lastSpan = k;
    if (replace !== null && !onlyMatching) {
      while (
        lastSpan + 1 < matchSpans.length &&
        matchSpans[lastSpan + 1].startLine <= endLine + 1
      ) {
        lastSpan++;
        endLine = Math.max(endLine, matchSpans[lastSpan].endLine);
      }
    }
    const contextStart = Math.max(0, span.startLine - beforeContext);
    const contextEnd = Math.min(lastIdx - 1, endLine + afterContext);

    // Add separator if there's a gap
    if (
      contextSeparator !== null &&
      (beforeContext > 0 || afterContext > 0) &&
      lastPrintedLine >= 0 &&
      contextStart > lastPrintedLine + 1
    ) {
      pushOutput(contextSeparator);
    }

    // Before context
    for (let i = contextStart; i < span.startLine; i++) {
      chargeWork();
      if (!printedLines.has(i)) {
        printedLines.add(i);
        lastPrintedLine = i;
        let line = lines[i];
        if (showLineNumbers) line = `${i + 1}-${line}`;
        if (filename) line = `${filename}-${line}`;
        pushOutput(line);
      }
    }

    // Match lines
    if (onlyMatching) {
      // Output only the matched text
      printPiece(
        replace !== null ? span.replacement : span.matchText,
        span.startLine,
        span,
      );
      // Mark lines as printed to handle context correctly
      for (let i = span.startLine; i <= span.endLine; i++) {
        chargeWork();
        printedLines.add(i);
        lastPrintedLine = i;
      }
    } else if (replace !== null) {
      const from = lineOffsets[span.startLine];
      const to =
        endLine + 1 < lineOffsets.length
          ? lineOffsets[endLine + 1]
          : content.length;
      let block = "";
      let pos = from;
      for (let m = k; m <= lastSpan; m++) {
        chargeWork();
        const each = matchSpans[m];
        block += content.slice(pos, each.byteOffset) + each.replacement;
        pos = Math.max(pos, each.byteOffset + each.length);
      }
      block += content.slice(pos, to);
      printPiece(
        block.endsWith("\n") ? block.slice(0, -1) : block,
        span.startLine,
        span,
      );
      for (let i = span.startLine; i <= endLine; i++) {
        chargeWork();
        printedLines.add(i);
        lastPrintedLine = i;
      }
      k = lastSpan;
    } else {
      // Output full lines containing the match
      for (let i = span.startLine; i <= span.endLine && i < lastIdx; i++) {
        chargeWork();
        if (!printedLines.has(i)) {
          printedLines.add(i);
          lastPrintedLine = i;
          let prefix = filename ? `${filename}:` : "";
          if (showByteOffset && i === span.startLine)
            prefix += `${span.byteOffset}:`;
          if (showLineNumbers) prefix += `${i + 1}:`;
          if (showColumn && i === span.startLine) prefix += `${span.column}:`;
          pushOutput(prefix + lines[i]);
        }
      }
    }

    // After context
    for (let i = endLine + 1; i <= contextEnd; i++) {
      chargeWork();
      if (!printedLines.has(i)) {
        printedLines.add(i);
        lastPrintedLine = i;
        let line = lines[i];
        if (showLineNumbers) line = `${i + 1}-${line}`;
        if (filename) line = `${filename}-${line}`;
        pushOutput(line);
      }
    }
  }

  return {
    output: outputLines.length > 0 ? `${outputLines.join("\n")}\n` : "",
    matched: true,
    matchCount: matchSpans.length,
  };
}
