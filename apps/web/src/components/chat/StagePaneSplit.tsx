import { Fragment, useRef, useState, type ReactNode } from "react";
import { useGT } from "gt-react";

export function StagePaneSplit({
  panes,
}: {
  readonly panes: readonly { key: number; content: ReactNode }[];
}) {
  const gt = useGT();
  const [widths, setWidths] = useState<readonly number[]>([]);
  const row = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    index: number;
    x: number;
    widths: readonly number[];
    total: number;
  } | null>(null);
  const fractions = widths.length === panes.length ? widths : panes.map(() => 1 / panes.length);
  const resize = (index: number, ratio: number, baseline: readonly number[]) => {
    const left = baseline[index - 1] ?? 0;
    const right = baseline[index] ?? 0;
    const min = Math.min(0.16, (left + right) / 2);
    const change = Math.min(right - min, Math.max(min - left, ratio));
    setWidths(
      baseline.map((width, part) =>
        part === index - 1 ? width + change : part === index ? width - change : width,
      ),
    );
  };
  return (
    <div ref={row} className="flex min-h-0 min-w-0 flex-1" data-stage-pane-split>
      {panes.map(({ key, content }, index) => (
        <Fragment key={key}>
          {index > 0 ? (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={gt`Resize Stage panes`}
              aria-valuenow={Math.round((fractions[index - 1] ?? 0) * 100)}
              tabIndex={0}
              className="z-10 w-1 shrink-0 cursor-col-resize touch-none bg-border outline-none hover:bg-primary/60 focus-visible:bg-primary/60"
              onPointerDown={(event) => {
                if (event.button !== 0 || !row.current) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = {
                  index,
                  x: event.clientX,
                  widths: fractions,
                  total: row.current.clientWidth,
                };
              }}
              onPointerMove={(event) => {
                const current = drag.current;
                if (current?.index === index && current.total > 0)
                  resize(index, (event.clientX - current.x) / current.total, current.widths);
              }}
              onLostPointerCapture={() => {
                drag.current = null;
              }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                resize(index, event.key === "ArrowRight" ? 0.04 : -0.04, fractions);
              }}
            />
          ) : null}
          <section
            className="flex min-h-0 min-w-0 flex-col overflow-hidden"
            style={{ flex: `${fractions[index]} 1 0` }}
          >
            {content}
          </section>
        </Fragment>
      ))}
    </div>
  );
}
