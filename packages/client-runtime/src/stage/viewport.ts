import type { StageSnapshot, StageSyncInput } from "@t3tools/contracts/stage";

import { sameData } from "../state/sameData.ts";
import { matchesStageArrangement } from "./stage.ts";

const SETTLE_MS = 500;

/** What a client tells the agent about its window. It changes nothing on the Stage. */
export type StageReport = Pick<StageSyncInput, "viewport" | "sidebarVisible">;

/**
 * Tells the server what the Stage measures on screen, once it has been still for a moment and only
 * when that differs from what it was last told. It measures then too, never while the user scrolls.
 */
export function createStageViewportReporter(
  send: (report: StageReport, baseRevision: number) => Promise<boolean>,
) {
  let measure: (() => StageReport | null) | undefined;
  let sent: StageReport | undefined;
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
    const next = measure?.() ?? null;
    if (next === null || sameData(next, sent)) return;
    sent = next;
    void send(next, stage.revision).then((taken) => {
      if (!taken && sent === next) sent = undefined;
    });
  };
  return {
    changed,
    /** Reports what `next` measures until the returned function is called. */
    follow(next: () => StageReport | null) {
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
        next.sidebarRequest?.revision === previous.sidebarRequest?.revision &&
        matchesStageArrangement(previous, {
          layout: next.layout,
          activePane: next.activePane,
          panes: next.panes,
          chatWidthPct: next.chatWidthPct ?? null,
          rows: next.rows ?? 1,
        })
      )
        return;
      sent = undefined;
      changed();
    },
  };
}
