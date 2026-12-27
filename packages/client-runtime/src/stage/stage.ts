import {
  STAGE_MAX_PANE_ITEMS,
  STAGE_MAX_PANES,
  type StageFileItem,
  type StageItem,
  type StageLineRange,
  type StagePane,
  type StagePaneIndex,
  type StageSnapshot,
} from "@t3tools/contracts/stage";

import { sameData } from "../state/sameData.ts";

export type StageChange = Partial<
  Pick<StageSnapshot, "layout" | "activePane" | "panes" | "selection" | "chatWidthPct">
>;

export function matchesStageArrangement(snapshot: StageSnapshot, change: StageChange): boolean {
  return (
    (change.layout === undefined || snapshot.layout === change.layout) &&
    (change.activePane === undefined || snapshot.activePane === change.activePane) &&
    (change.chatWidthPct === undefined ||
      (snapshot.chatWidthPct ?? null) === change.chatWidthPct) &&
    (change.panes === undefined || sameData(snapshot.panes, change.panes))
  );
}

export function isStageWorkspacePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.includes("\0") &&
    !/^(?:[A-Za-z]:|[/\\]|~[/\\])/.test(path) &&
    !path.split(/[/\\]/).includes("..")
  );
}

export function resolveMaxVisibleStagePanes(viewportWidth: number): number {
  return viewportWidth >= 1600 ? 3 : viewportWidth >= 980 ? 2 : 1;
}

/** The chat's share while two or more panes sit beside it and nobody has chosen one. */
const SPLIT_CHAT_WIDTH_PCT = 35;

/** The chat's share of a split Stage, or null to keep the width the panel has on its own. */
export function resolveStageChatWidthPct(stage: StageSnapshot): number | null {
  return stage.chatWidthPct ?? (stage.panes.length >= 2 ? SPLIT_CHAT_WIDTH_PCT : null);
}

export function stageFileRanges({
  highlight,
  highlights,
}: Pick<StageFileItem, "highlight" | "highlights">): readonly StageLineRange[] {
  return highlights ?? (highlight ? [highlight] : []);
}

export function focusedStagePane(stage: StageSnapshot): StagePane | undefined {
  return stage.panes.find(({ paneIndex }) => paneIndex === stage.activePane);
}

export function focusStageItem(stage: StageSnapshot, itemId: string): StageChange {
  const pane = stage.panes.find(({ items }) => items.some(({ id }) => id === itemId));
  if (!pane) return {};
  return {
    activePane: pane.paneIndex,
    panes: stage.panes.map((entry) => (entry === pane ? { ...pane, activeItemId: itemId } : entry)),
  };
}

export function replaceStagePaneItems(pane: StagePane, items: readonly StageItem[]): StagePane {
  const kept = items.slice(-STAGE_MAX_PANE_ITEMS);
  const oldIndex = Math.max(
    0,
    pane.items.findIndex(({ id }) => id === pane.activeItemId),
  );
  return {
    ...pane,
    items: kept,
    activeItemId: kept.some(({ id }) => id === pane.activeItemId)
      ? pane.activeItemId
      : (kept[Math.min(oldIndex, kept.length - 1)]?.id ?? null),
  };
}

export function settleStagePanes(
  stage: StageSnapshot,
  panes: readonly StagePane[],
  focused: StagePaneIndex,
): StageChange {
  const open = panes.filter(({ items }) => items.length > 0);
  const position = Math.max(
    0,
    open.findLastIndex(({ paneIndex }) => paneIndex <= focused),
  );
  return {
    layout: open.length === 0 ? "chat" : stage.layout,
    activePane: (position + 1) as StagePaneIndex,
    panes: open.map((pane, index) => ({ ...pane, paneIndex: (index + 1) as StagePaneIndex })),
  };
}

export function splitStageItem(stage: StageSnapshot, itemId: string): StageChange {
  if (stage.panes.length >= STAGE_MAX_PANES) return {};
  const source = stage.panes.find(({ items }) => items.some(({ id }) => id === itemId));
  const item = source?.items.find(({ id }) => id === itemId);
  if (!source || !item || source.items.length < 2) return {};
  const paneIndex = (stage.panes.length + 1) as StagePaneIndex;
  return {
    activePane: paneIndex,
    panes: [
      ...stage.panes.map((pane) =>
        pane === source
          ? replaceStagePaneItems(
              pane,
              pane.items.filter(({ id }) => id !== itemId),
            )
          : pane,
      ),
      { paneIndex, activeItemId: itemId, items: [item] },
    ],
  };
}
