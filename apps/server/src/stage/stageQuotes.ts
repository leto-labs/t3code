import type { StageLineRange, StageMark } from "@t3tools/contracts/stage";

export interface StageQuoteRequest {
  readonly text: string;
  /** The first line it may be on or, without `endLine`, the one it starts on. */
  readonly startLine?: number | undefined;
  /** The last line it may be on. Without either, it may be anywhere in the file. */
  readonly endLine?: number | undefined;
}

export type StageQuoteMatch =
  | { readonly _tag: "Found"; readonly mark: StageMark }
  | {
      readonly _tag: "NotFound" | "Ambiguous";
      /** The first lines it is on: those it could mean, or, when none could, those outside. */
      readonly lines: readonly number[];
      /** Whether it is on lines after those too. */
      readonly more: boolean;
    };

/** A file to look quotes up in, whose lines all end in `\n`. */
export interface QuotableFile {
  readonly text: string;
  readonly lineCount: number;
  /** Where every `INDEX_STEP`th line starts, so that the index of a file of line breaks stays small. */
  readonly starts: readonly number[];
}

const INDEX_STEP = 256;
/** As many lines as an answer names. A search ends there, however often the file has the text. */
const MAX_LINES = 8;

const uniformBreaks = (text: string) => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);

/** Goes over the file once, for all the quotes of a request. */
export function indexFile(contents: string): QuotableFile {
  const text = uniformBreaks(contents);
  const starts = [0];
  let breaks = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
    breaks++;
    if (breaks % INDEX_STEP === 0) starts.push(at + 1);
  }
  return { text, lineCount: breaks + 1, starts };
}

/** Where a line starts, and past the last line the end of the file. Lines count from 1. */
function startOf({ text, lineCount, starts }: QuotableFile, line: number): number {
  if (line > lineCount) return text.length;
  let at = starts[Math.floor((line - 1) / INDEX_STEP)]!;
  for (let left = (line - 1) % INDEX_STEP; left > 0; left--) at = text.indexOf("\n", at) + 1;
  return at;
}

/** Numbered boundaries, with the first line outside the highlight kept separate. */
export function previewRange(
  file: QuotableFile,
  { startLine, endLine }: StageLineRange,
  width = 60,
) {
  const line = (number: number) => {
    if (number > file.lineCount) return `${number} (past EOF)`;
    const from = startOf(file, number);
    const to = startOf(file, number + 1);
    const text = file.text.slice(from, to).trim();
    return `${number} ${text.length > width ? text.slice(0, width).toWellFormed() + "…" : text}`;
  };
  const last = endLine === startLine ? "" : ` … ${line(endLine)}`;
  const next = endLine < file.lineCount ? ` | next ${line(endLine + 1)}` : "";
  return line(startLine) + last + next;
}

function lineAt({ text, starts }: QuotableFile, offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  let line = low * INDEX_STEP + 1;
  for (let at = text.indexOf("\n", starts[low]); at !== -1 && at < offset;) {
    line++;
    at = text.indexOf("\n", at + 1);
  }
  return line;
}

/**
 * Finds the one place in a file that holds a quote, line breaks at its ends included. The mark leaves
 * those out, because there is nothing of them to paint, and a quote's lines are those of its mark.
 */
export function findQuote(file: QuotableFile, request: StageQuoteRequest): StageQuoteMatch {
  const quote = uniformBreaks(request.text);
  const text = quote.replace(/^\n+|\n+$/g, "");
  if (text === "") return { _tag: "NotFound", lines: [], more: false };
  const before = quote.indexOf(text);
  const after = quote.length - before - text.length;
  const breaks = text.split("\n").length - 1;

  /** The first match with its text between two offsets, and the lines matches start on. */
  const search = (from: number, to: number) => {
    // Matches are looked for in this part alone, so a miss costs no more than the part is long.
    const part = file.text.slice(Math.max(0, from - before), to + after);
    const offset = Math.max(0, from - before) + before;
    const lines: Array<number> = [];
    let first: number | undefined;
    let at = part.indexOf(quote);
    // Two on one line are as ambiguous as two on two.
    const repeats = at !== -1 && part.indexOf(quote, at + 1) !== -1;
    while (at !== -1 && lines.length < MAX_LINES) {
      first ??= at + offset;
      const line = lineAt(file, at + offset);
      lines.push(line);
      const next = startOf(file, line + 1);
      at = line < file.lineCount ? part.indexOf(quote, next - offset) : -1;
    }
    return { first, repeats, lines, more: at !== -1 };
  };

  const { startLine, endLine } = request;
  const bounded = startLine !== undefined || endLine !== undefined;
  const from = startOf(file, startLine ?? 1);
  const to =
    endLine !== undefined
      ? startOf(file, endLine + 1)
      : startLine === undefined
        ? file.text.length
        : // It has to start on this line and can end on a later one.
          Math.min(file.text.length, startOf(file, startLine + 1) - 1 + text.length);
  const { first, repeats, lines, more } = search(from, to);
  if (first === undefined) {
    const elsewhere = bounded ? search(0, file.text.length) : { lines, more };
    return { _tag: "NotFound", lines: elsewhere.lines, more: elsewhere.more };
  }
  if (repeats) return { _tag: "Ambiguous", lines, more };
  const line = lines[0]!;
  return {
    _tag: "Found",
    mark: {
      startLine: line,
      endLine: line + breaks,
      text,
      startColumn: first - startOf(file, line) + 1,
      endColumn: first + text.length - startOf(file, line + breaks) + 1,
    },
  };
}
