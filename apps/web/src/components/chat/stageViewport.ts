import * as Schema from "effect/Schema";
import {
  StageFoldedRanges,
  type StagePaneViewport,
  type StageViewport,
} from "@t3tools/contracts/stage";

const decodeFolds = Schema.decodeSync(Schema.fromJsonString(StageFoldedRanges));
const SHOWN_FILE = "[data-right-panel-kept-surface]:not([inert])";

/** The lines a pane shows of a source file. Rows outside the pane are mounted too. */
function visibleLines(pane: HTMLElement) {
  // Very large files have a viewer of their own. Its rows count from 0, and a table's are no lines.
  const plainRows = pane.querySelectorAll<HTMLElement>(
    `${SHOWN_FILE} [data-preview-row]:not([role="row"])`,
  );
  const scroller =
    plainRows[0]?.closest("[tabindex]") ??
    pane.querySelector(`${SHOWN_FILE} .file-preview-virtualizer`);
  const root = scroller?.querySelector("diffs-container")?.shadowRoot;
  const rows = plainRows.length ? plainRows : root?.querySelectorAll<HTMLElement>("[data-line]");
  const raw = pane.querySelector<HTMLElement>(`${SHOWN_FILE} [data-stage-folds]`)?.dataset
    .stageFolds;
  const foldedRanges = raw ? decodeFolds(raw) : [];
  // A file that is folded away has no rows, and that is what there is to tell.
  if (!scroller || !rows) return foldedRanges.length > 0 ? { foldedRanges } : {};
  const plainCode = [...plainRows].find((row) => row.tagName !== "BUTTON")?.lastElementChild;
  const code = plainCode ?? rows[0];
  const numbers = plainCode?.previousElementSibling ?? root?.querySelector("[data-gutter]");
  const gutter = numbers?.getBoundingClientRect().width ?? 0;
  const style = code && getComputedStyle(code);
  const padding = style
    ? Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight)
    : 0;
  const codeWidthPx = Math.max(0, Math.round(scroller.clientWidth - gutter - padding));
  const visibleHighlights: Array<{ startLine: number; endLine: number }> = [];
  const { top, bottom } = scroller.getBoundingClientRect();
  let startLine = Infinity;
  let endLine = 0;
  for (const row of rows) {
    if (row.tagName === "BUTTON") continue;
    const box = row.getBoundingClientRect();
    const middle = (box.top + box.bottom) / 2;
    if (box.height === 0 || middle < top || middle > bottom) continue;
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
  return {
    codeWidthPx,
    visibleHighlights,
    foldedRanges,
    ...(endLine >= startLine && startLine >= 1 ? { visibleLines: { startLine, endLine } } : {}),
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
            frameHeightPx: frame.clientHeight,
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
