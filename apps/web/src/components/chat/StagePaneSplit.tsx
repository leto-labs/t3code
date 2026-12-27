import { type CSSProperties, type ReactNode, useRef, useState } from "react";
import { useGT } from "gt-react";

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

/** Panes in a grid filled row by row. The last one takes what is left of its row. */
export function StagePaneSplit({
  panes,
  columns,
  attachRow,
  onPaneResize,
}: {
  readonly panes: readonly {
    key: number;
    paneIndex: number | undefined;
    itemId: string | null | undefined;
    content: ReactNode;
  }[];
  readonly columns: number;
  readonly attachRow: (row: HTMLDivElement) => (() => void) | undefined;
  readonly onPaneResize: () => void;
}) {
  const gt = useGT();
  const [sizes, setSizes] = useState<Readonly<Record<Axis, readonly number[]>>>({
    columns: [],
    rows: [],
  });
  const grid = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    index: number;
    start: number;
    sizes: readonly number[];
    total: number;
  } | null>(null);
  const rows = Math.ceil(panes.length / columns);
  const sized = (axis: Axis, count: number) =>
    sizes[axis].length === count ? sizes[axis] : Array.from({ length: count }, () => 1 / count);
  const fractions = { columns: sized("columns", columns), rows: sized("rows", rows) };
  const resize = (axis: Axis, index: number, ratio: number, baseline: readonly number[]) => {
    const before = baseline[index - 1] ?? 0;
    const after = baseline[index] ?? 0;
    const min = Math.min(0.16, (before + after) / 2);
    const change = Math.min(after - min, Math.max(min - before, ratio));
    const next = baseline.map((size, part) =>
      part === index - 1 ? size + change : part === index ? size - change : size,
    );
    setSizes((current) => ({ ...current, [axis]: next }));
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
        onPointerDown={(event) => {
          if (event.button !== 0 || !grid.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            index,
            start: pointer(event),
            sizes: fractions[axis],
            total: axis === "columns" ? grid.current.clientWidth : grid.current.clientHeight,
          };
        }}
        onPointerMove={(event) => {
          const current = drag.current;
          if (current && current.total > 0)
            resize(axis, index, (pointer(event) - current.start) / current.total, current.sizes);
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
        onKeyDown={(event) => {
          const step = Object.entries(keys).find(([key]) => key === event.key)?.[1];
          if (step === undefined) return;
          event.preventDefault();
          resize(axis, index, step, fractions[axis]);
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
  const inLastRow = panes.length - columns * (rows - 1);
  return (
    <div
      ref={setGrid}
      className="grid min-h-0 min-w-0 flex-1"
      style={{
        gridTemplateColumns: tracks(fractions.columns),
        gridTemplateRows: tracks(fractions.rows),
      }}
      data-stage-pane-split
    >
      {panes.map(({ key, paneIndex, itemId, content }, index) => {
        const column = 2 * (index % columns) + 1;
        return (
          <section
            key={key}
            ref={observePane}
            data-stage-pane={paneIndex}
            data-stage-item={itemId}
            className="flex min-h-0 min-w-0 flex-col overflow-hidden"
            style={{
              gridRow: 2 * Math.floor(index / columns) + 1,
              gridColumn: index === panes.length - 1 ? `${column} / -1` : column,
            }}
          >
            {content}
          </section>
        );
      })}
      {fractions.columns.slice(1).map((_, gap) =>
        divider("columns", gap + 1, {
          gridColumn: 2 * (gap + 1),
          gridRow: gap + 1 < inLastRow ? "1 / -1" : 1,
        }),
      )}
      {rows === 2 ? divider("rows", 1, { gridColumn: "1 / -1", gridRow: 2 }) : null}
    </div>
  );
}
