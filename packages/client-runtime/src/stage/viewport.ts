import type { StageSnapshot, StageViewport } from "@t3tools/contracts/stage";

import { sameData } from "../state/sameData.ts";
import { matchesStageArrangement } from "./stage.ts";

const SETTLE_MS = 500;

/**
 * Tells the server what the Stage measures on screen, once it has been still for a moment and only
 * when that differs from what it was last told. It measures then too, never while the user scrolls.
 */
export function createStageViewportReporter(
  send: (viewport: StageViewport, baseRevision: number) => Promise<boolean>,
) {
  let measure: (() => StageViewport | null) | undefined;
  let sent: StageViewport | undefined;
  let stage: StageSnapshot | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const changed = () => {
    clearTimeout(timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- owned by the mounted Stage, which clears it on release
    timer = measure && setTimeout(report, SETTLE_MS);
  };
  const report = () => {
    timer = undefined;
    // Without a Stage there is no revision to measure it on, and the first one asks again.
    if (stage === undefined) return;
    const viewport = measure?.() ?? null;
    if (viewport === null || sameData(viewport, sent)) return;
    sent = viewport;
    void send(viewport, stage.revision).then((taken) => {
      if (!taken && sent === viewport) sent = undefined;
    });
  };
  return {
    changed,
    /** Reports what `next` measures until the returned function is called. */
    follow(next: () => StageViewport | null) {
      measure = next;
      changed();
      return () => {
        if (measure !== next) return;
        measure = undefined;
        clearTimeout(timer);
      };
    },
    /**
     * The server forgets a report once more than the selection changes, or when it restarts, so
     * it is told again, even if the change was undone and everything measures the same.
     */
    receive(next: StageSnapshot) {
      const previous = stage;
      stage = next;
      if (
        previous !== undefined &&
        next.revision === previous.revision + 1 &&
        matchesStageArrangement(previous, {
          layout: next.layout,
          activePane: next.activePane,
          panes: next.panes,
          chatWidthPct: next.chatWidthPct ?? null,
          rows: next.rows ?? 1,
          sidebarVisible: next.sidebarVisible ?? null,
        })
      )
        return;
      sent = undefined;
      changed();
    },
  };
}
