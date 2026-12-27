import type { StageLineRange, StagePaneViewport, StageViewport } from "@t3tools/contracts/stage";

const SHOWN_FILE = "[data-right-panel-kept-surface]:not([inert])";

/** The lines a pane shows of a source file. Rows outside the pane are mounted too. */
function visibleLines(pane: HTMLElement): StageLineRange | undefined {
  // Very large files have a viewer of their own. Its rows count from 0, and a table's are no lines.
  const plainRows = pane.querySelectorAll<HTMLElement>(
    `${SHOWN_FILE} [data-preview-row]:not([role="row"])`,
  );
  const scroller =
    plainRows[0]?.closest("[tabindex]") ??
    pane.querySelector(`${SHOWN_FILE} .file-preview-virtualizer`);
  const rows = plainRows.length
    ? plainRows
    : scroller
        ?.querySelector("diffs-container")
        ?.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]");
  if (!scroller || !rows) return undefined;
  const { top, bottom } = scroller.getBoundingClientRect();
  let startLine = Infinity;
  let endLine = 0;
  for (const row of rows) {
    const box = row.getBoundingClientRect();
    const middle = (box.top + box.bottom) / 2;
    if (box.height === 0 || middle < top || middle > bottom) continue;
    const line = Number(row.dataset.line ?? Number(row.dataset.previewRow) + 1);
    startLine = Math.min(startLine, line);
    endLine = Math.max(endLine, line);
  }
  return endLine >= startLine && startLine >= 1 ? { startLine, endLine } : undefined;
}

function measurePane(pane: HTMLElement): StagePaneViewport[] {
  const { stagePane, stageItem } = pane.dataset;
  if (!stagePane || !stageItem) return [];
  const lines = visibleLines(pane);
  const frame = pane.querySelector<HTMLElement>("[data-html-render]");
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
      ...(lines ? { visibleLines: lines } : {}),
      ...(frame
        ? {
            frameHeightPx: frame.clientHeight,
            loaded: frame.querySelector("[data-html-render-loaded]") !== null,
          }
        : {}),
    },
  ];
}

/** `row` holds the Stage's panes, and `workspace` the chat beside them, unless a sheet covers it. */
export function measureStageViewport(
  row: HTMLElement,
  workspace: HTMLElement | null,
): StageViewport | null {
  const view = row.ownerDocument.defaultView;
  if (!view || row.clientWidth === 0) return null;
  const chat = workspace ? 1 - row.clientWidth / workspace.clientWidth : 0;
  return {
    viewportWidth: view.innerWidth,
    chatWidthPct: Math.max(0, Math.round(100 * chat)),
    panes: [...row.querySelectorAll<HTMLElement>(":scope > [data-stage-pane]")].flatMap(
      measurePane,
    ),
  };
}
