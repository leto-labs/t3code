import * as Schema from "effect/Schema";
import {
  StageFoldedRanges,
  type StagePaneViewport,
  type StageViewport,
} from "@t3tools/contracts/stage";
import { uncoveredHeight } from "@t3tools/shared/scrollPages";

const decodeFolds = Schema.decodeSync(Schema.fromJsonString(StageFoldedRanges));
const SHOWN_FILE = "[data-right-panel-kept-surface]:not([inert])";

/** The lines a pane shows of a source file. Rows outside the pane are mounted too. */
function visibleLines(pane: HTMLElement) {
  // Very large files have a viewer of their own. Its rows count from 0, and a table's are no lines.
  const plainRows = pane.querySelectorAll<HTMLElement>(
    `${SHOWN_FILE} [data-preview-row]:not([role="row"])`,
  );
  const diff = pane.dataset.stageItem?.startsWith("diff");
  const scroller =
    plainRows[0]?.closest("[tabindex]") ??
    pane.querySelector(
      diff ? ".diff-render-surface:not([inert] *)" : `${SHOWN_FILE} .file-preview-virtualizer`,
    );
  // A diff can have several mounted files, each with its own shadow root.
  const hosts = scroller?.querySelectorAll("diffs-container");
  const mountedRows = (host: Element) =>
    host.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]");
  const rows = plainRows.length
    ? plainRows
    : hosts && hosts.length > 1
      ? [...hosts].flatMap((host) => [...(mountedRows(host) ?? [])])
      : hosts?.[0] && mountedRows(hosts[0]);
  const raw = pane.querySelector<HTMLElement>(`${SHOWN_FILE} [data-stage-folds]`)?.dataset
    .stageFolds;
  const foldedRanges = raw ? decodeFolds(raw) : [];
  // A file that is folded away has no rows, and that is what there is to tell.
  if (!scroller || !rows) return foldedRanges.length > 0 ? { foldedRanges } : {};
  const visibleHighlights: Array<{ startLine: number; endLine: number }> = [];
  const { top, bottom: end } = scroller.getBoundingClientRect();
  const bottom = end - scroller.clientHeight + uncoveredHeight(scroller);
  const offsets = new Set<number>();
  let firstVisible: HTMLElement | undefined;
  let multipleFiles = false;
  let startLine = Infinity;
  let endLine = 0;
  for (const row of rows) {
    if (row.tagName === "BUTTON") continue;
    const box = row.getBoundingClientRect();
    const middle = (box.top + box.bottom) / 2;
    if (box.height === 0 || middle < top || middle > bottom) continue;
    offsets.add(box.top);
    firstVisible ??= row;
    if (diff) {
      // Distinct mounted files have independent line numbers, as do the two sides of a diff.
      if (row.getRootNode() !== firstVisible.getRootNode()) multipleFiles = true;
      if (row.dataset.lineType === "change-deletion" || row.closest("[data-deletions]")) continue;
    }
    const line = Number(
      row.dataset.line ?? row.dataset.sourceLine ?? Number(row.dataset.previewRow) + 1,
    );
    if (row.hasAttribute("data-file-link-reveal") || row.dataset.previewReveal === "true") {
      const last = visibleHighlights.at(-1);
      if (last && last.endLine + 1 === line) last.endLine = line;
      else visibleHighlights.push({ startLine: line, endLine: line });
    }
    startLine = Math.min(startLine, line);
    endLine = Math.max(endLine, line);
  }
  const sample = firstVisible ?? rows[0];
  const plainCode = plainRows.length ? sample?.lastElementChild : null;
  const code = plainCode ?? sample;
  const column = sample?.closest<HTMLElement>("[data-code]");
  const numbers = plainCode?.previousElementSibling ?? column?.querySelector("[data-gutter]");
  const gutter = numbers?.getBoundingClientRect().width ?? 0;
  const style = code && getComputedStyle(code);
  const padding = style
    ? Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight)
    : 0;
  const width = diff && column ? column.clientWidth : scroller.clientWidth;
  // Wrapped split diffs use display: contents on [data-code]. The content box excludes the gutter.
  const contentWidth =
    diff && width === 0 ? (sample?.closest("[data-content]")?.clientWidth ?? 0) : width - gutter;
  const codeWidthPx = Math.max(0, Math.round(contentWidth - padding));
  return {
    codeWidthPx,
    visibleRows: offsets.size,
    visibleHighlights,
    foldedRanges,
    ...(!multipleFiles && endLine >= startLine && startLine >= 1
      ? { visibleLines: { startLine, endLine } }
      : {}),
  };
}

function measurePane(pane: HTMLElement): StagePaneViewport[] {
  const { stagePane, stageItem } = pane.dataset;
  if (!stagePane || !stageItem) return [];
  const lines = visibleLines(pane);
  const frame = pane.querySelector<HTMLElement>("[data-html-render]");
  const diagram = pane.querySelector<HTMLElement>("[data-stage-diagram-view]");
  return [
    {
      paneIndex: Number(stagePane) as StagePaneViewport["paneIndex"],
      itemId: stageItem,
      widthPx: pane.clientWidth,
      ...(stageItem.startsWith("file:")
        ? {
            fileTreeVisible: pane.querySelector(`${SHOWN_FILE} [data-file-explorer]`) !== null,
          }
        : {}),
      ...lines,
      ...(frame
        ? {
            // The most a report may have, which a long page at a large scale is past.
            frameHeightPx: Math.min(32_768, Math.round(Number(frame.dataset.pageHeight))),
            loaded: frame.querySelector("[data-html-render-loaded]") !== null,
          }
        : {}),
      ...(diagram ? { loaded: diagram.querySelector("svg[data-stage-diagram]") !== null } : {}),
    },
  ];
}

/** `row` holds the Stage's panes, and `workspace` the chat beside them, unless a sheet covers it. */
export function measureStageViewport(
  row: HTMLElement,
  workspace: HTMLElement | null,
  sizing: Pick<StageViewport, "columnRatios" | "rowRatios" | "codeFontPx"> = {},
): StageViewport | null {
  const view = row.ownerDocument.defaultView;
  if (!view || row.clientWidth === 0) return null;
  const chat = workspace ? 1 - row.clientWidth / workspace.clientWidth : 0;
  return {
    ...sizing,
    viewportWidth: view.innerWidth,
    chatWidthPct: Math.max(0, Math.round(100 * chat)),
    panes: [...row.querySelectorAll<HTMLElement>(":scope > [data-stage-pane]")].flatMap(
      measurePane,
    ),
  };
}
