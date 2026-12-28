import { stageQuoteOnLine } from "@t3tools/client-runtime/stage";
import type { StageMark } from "@t3tools/contracts/stage";

import { FILE_LINK_REVEAL_ATTRIBUTE } from "./fileSurfaceChrome";
import { pointInRow } from "./sourceSelection";

/** The name `::highlight()` styles quoted code by, in the viewer's own stylesheet. */
const QUOTE_HIGHLIGHT = "t3-stage-quote";
const DIM_ATTRIBUTE = "data-stage-dim";

/** What each viewer has painted. The registry is one for the whole document, whatever shows in it. */
const painted = new WeakMap<HTMLElement, Range[]>();

/** The document's own registry: a thread pop-out is another document. */
function quoteHighlight(container: HTMLElement): Highlight | null {
  const view = container.ownerDocument.defaultView;
  if (!view?.CSS?.highlights || !view.Highlight) return null;
  const existing = view.CSS.highlights.get(QUOTE_HIGHLIGHT);
  if (existing) return existing;
  const created = new view.Highlight();
  view.CSS.highlights.set(QUOTE_HIGHLIGHT, created);
  return created;
}

function quoteInRow(row: HTMLElement, line: number, mark: StageMark): Range | null {
  if (mark.text === undefined) return null;
  const quote = stageQuoteOnLine(mark, line, row.textContent.replace(/[\r\n]+$/, ""));
  if (!quote) return null;
  const start = pointInRow(row, quote.start);
  const end = pointInRow(row, quote.end);
  const range = row.ownerDocument.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/**
 * Marks the rows a viewer has mounted. Call after each of its renders, which bring new rows and
 * replace the text in others. Quotes are painted over the rows and add nothing to them. A line whose
 * quote cannot be painted is marked whole.
 */
export function markStageLines(
  container: HTMLElement,
  marks: readonly StageMark[],
  dimOthers = false,
): void {
  const root = container.shadowRoot ?? container;
  const highlight = quoteHighlight(container);
  for (const range of painted.get(container) ?? []) highlight?.delete(range);
  painted.delete(container);
  container.toggleAttribute(DIM_ATTRIBUTE, dimOthers && marks.length > 0);
  if (marks.length === 0 && !root.querySelector(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) return;
  const ranges: Range[] = [];
  const quoted = new Set<number>();
  for (const row of root.querySelectorAll<HTMLElement>("[data-line]")) {
    const line = Number(row.dataset.line);
    const held = marks.filter(({ startLine, endLine }) => line >= startLine && line <= endLine);
    const quotes = highlight ? held.flatMap((mark) => quoteInRow(row, line, mark) ?? []) : [];
    ranges.push(...quotes);
    if (held.length > 0 && quotes.length === held.length) quoted.add(line);
  }
  for (const element of root.querySelectorAll<HTMLElement>("[data-line], [data-column-number]")) {
    const line = Number(element.dataset.line ?? element.dataset.columnNumber);
    if (marks.some(({ startLine, endLine }) => line >= startLine && line <= endLine))
      element.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, quoted.has(line) ? "text" : "");
    else element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (ranges.length === 0) return;
  for (const range of ranges) highlight?.add(range);
  painted.set(container, ranges);
}
