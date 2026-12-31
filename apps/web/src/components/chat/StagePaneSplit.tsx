import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { stageGridCells } from "@t3tools/client-runtime/stage";
import { stageRatios, STAGE_MIN_RATIO, type StageSnapshot } from "@t3tools/contracts/stage";
import { useGT } from "gt-react";

import { StageCodeFontPx, StageCodeLineHeight } from "../diffs/stageCodeMetrics";
import { observeResize } from "~/lib/observeResize";

type Axis = "columns" | "rows";

const DIVIDER = {
  columns: {
    orientation: "vertical",
    className: "cursor-col-resize",
    keys: { ArrowLeft: -0.04, ArrowRight: 0.04 },
  },
  rows: {
    orientation: "horizontal",
    className: "cursor-row-resize",
    keys: { ArrowUp: -0.04, ArrowDown: 0.04 },
  },
} as const;

const tracks = (fractions: readonly number[]) =>
  fractions.map((fraction) => `minmax(0, ${fraction * 100}fr)`).join(" 0.25rem ");

const codeLineHeight = (fontPx: number | undefined) =>
  fontPx && fontPx > 18 ? Math.ceil(fontPx * 1.4) : 20;

const codeFontStyle = (fontPx: number | undefined): Record<string, string> =>
  fontPx === undefined
    ? {}
    : {
        "--font-size-code": `${fontPx}px`,
        "--diffs-font-size": `${fontPx}px`,
        "--diffs-line-height": `${codeLineHeight(fontPx)}px`,
      };

/** Panes in a grid filled row by row. The last one takes what is left of its row. */
export function StagePaneSplit({
  panes,
  layoutKey,
  columnRatios,
  rowRatios,
  onChange,
  codeFontPx,
  scale = 1,
  attachRow,
  onPaneResize,
}: {
  readonly layoutKey: string;
  readonly panes: readonly {
    key: number;
    paneIndex: number | undefined;
    itemId: string | null | undefined;
    /** Where the pane has a zoom of its own. */
    codeFontPx?: number | undefined;
    content: ReactNode;
  }[];
  readonly columnRatios: readonly number[];
  readonly rowRatios: readonly number[];
  readonly codeFontPx: number | undefined;
  readonly scale?: number;
  readonly onChange: (change: Pick<StageSnapshot, "columnRatios" | "rowRatios">) => void;
  readonly attachRow: (row: HTMLDivElement) => (() => void) | undefined;
  readonly onPaneResize: () => void;
}) {
  const gt = useGT();
  const grid = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    pointerId: number;
    axis: Axis;
    next?: readonly number[];
    start: number;
    sizes: readonly number[];
    total: number;
  } | null>(null);
  const [preview, setPreview] = useState<Partial<Record<Axis, readonly number[]>>>({});
  const cancelDrag = () => {
    if (!drag.current) return;
    drag.current = null;
    setPreview({});
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new shared layout or a viewport breakpoint invalidates the pointer's baseline
  useLayoutEffect(cancelDrag, [layoutKey, columnRatios.length, rowRatios.length]);
  const commit = (axis: Axis, next: readonly number[]) =>
    onChange(axis === "columns" ? { columnRatios: next } : { rowRatios: next });
  const finishDrag = ({ pointerId }: { pointerId: number }) => {
    const current = drag.current;
    if (current?.pointerId !== pointerId) return;
    cancelDrag();
    if (current.next) commit(current.axis, current.next);
  };
  const equalize = () => {
    cancelDrag();
    onChange({
      columnRatios: stageRatios(columnRatios.length),
      rowRatios: stageRatios(rowRatios.length),
    });
  };
  const fractions = { columns: columnRatios, rows: rowRatios, ...preview };
  const { cells, lengths } = stageGridCells(panes.length, rowRatios.length);
  const resize = (index: number, ratio: number, baseline: readonly number[]) => {
    const before = baseline[index - 1] ?? 0;
    const after = baseline[index] ?? 0;
    const min = Math.min(STAGE_MIN_RATIO, (before + after) / 2);
    const change = Math.min(after - min, Math.max(min - before, ratio));
    return baseline.map((size, part) =>
      part === index - 1 ? size + change : part === index ? size - change : size,
    );
  };
  const divider = (axis: Axis, index: number, style: CSSProperties) => {
    const { orientation, className, keys } = DIVIDER[axis];
    const pointer = (event: { clientX: number; clientY: number }) =>
      axis === "columns" ? event.clientX : event.clientY;
    return (
      <div
        key={`${axis}:${index}`}
        role="separator"
        aria-orientation={orientation}
        aria-label={gt`Resize Stage panes`}
        aria-valuenow={Math.round((fractions[axis][index - 1] ?? 0) * 100)}
        tabIndex={0}
        className={`z-10 touch-none bg-border outline-none hover:bg-primary/60 focus-visible:bg-primary/60 ${className}`}
        style={style}
        onDoubleClick={equalize}
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current || !grid.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            pointerId: event.pointerId,
            axis,
            start: pointer(event),
            sizes: fractions[axis],
            total: axis === "columns" ? grid.current.clientWidth : grid.current.clientHeight,
          };
        }}
        onPointerMove={(event) => {
          const current = drag.current;
          if (current?.pointerId !== event.pointerId || current.total <= 0) return;
          current.next = resize(
            index,
            (pointer(event) - current.start) / current.total,
            current.sizes,
          );
          setPreview({ [axis]: current.next });
        }}
        onPointerUp={finishDrag}
        onLostPointerCapture={finishDrag}
        onPointerCancel={cancelDrag}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            equalize();
            return;
          }
          const step = Object.entries(keys).find(([key]) => key === event.key)?.[1];
          if (step === undefined) return;
          event.preventDefault();
          commit(axis, resize(index, step, fractions[axis]));
        }}
      />
    );
  };
  const observePane = (pane: HTMLElement) => observeResize(pane, onPaneResize);
  const setGrid = (element: HTMLDivElement) => {
    grid.current = element;
    const detach = attachRow(element);
    return () => {
      grid.current = null;
      detach?.();
    };
  };

  return (
    <div
      ref={setGrid}
      className="grid min-h-0 min-w-0 flex-1"
      style={{
        ...codeFontStyle(codeFontPx),
        ["--stage-scale" as string]: scale,
        gridTemplateColumns: tracks(fractions.columns),
        gridTemplateRows: tracks(fractions.rows),
      }}
      data-stage-pane-split
    >
      {panes.map(({ key, paneIndex, itemId, codeFontPx: own = codeFontPx, content }, index) => {
        const cell = cells[index]!;
        const column = 2 * cell.column + 1;
        return (
          <section
            key={key}
            ref={observePane}
            data-stage-pane={paneIndex}
            data-stage-item={itemId}
            data-stage-last-row={cell.row === rowRatios.length - 1 || undefined}
            className="flex min-h-0 min-w-0 flex-col overflow-hidden"
            style={{
              ...(own === codeFontPx ? {} : codeFontStyle(own)),
              gridRow: 2 * cell.row + 1,
              gridColumn: cell.last ? `${column} / -1` : column,
            }}
          >
            <StageCodeLineHeight value={codeLineHeight(own)}>
              <StageCodeFontPx value={own}>{content}</StageCodeFontPx>
            </StageCodeLineHeight>
          </section>
        );
      })}
      {fractions.columns.slice(1).map((_, gap) =>
        divider("columns", gap + 1, {
          gridColumn: 2 * (gap + 1),
          gridRow: `1 / ${2 * lengths.filter((length) => length > gap + 1).length}`,
        }),
      )}
      {rowRatios
        .slice(1)
        .map((_, gap) =>
          divider("rows", gap + 1, { gridColumn: "1 / -1", gridRow: 2 * (gap + 1) }),
        )}
    </div>
  );
}
