import { useAtomValue } from "@effect/atom-react";
import {
  resolveMaxStageColumns,
  resolveStageChatWidthPct,
  resolveStageGrid,
  stageControlsScale,
} from "@t3tools/client-runtime/stage";
import {
  STAGE_MAX_ROWS,
  STAGE_MAX_COLUMNS,
  stageRatios,
  stageScale,
  stageTracks,
  type StageSnapshot,
} from "@t3tools/contracts/stage";
import { Columns2, Columns3, Rows2 } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { useOwnerWindow } from "../../lib/ownerWindow";
import {
  arrangeStage,
  followStageViewport,
  moveFileIntoStagePane,
  noteStageViewChange,
  rightPanelStagePanes,
  stageEnvironment,
} from "../../state/stage";
import { Button } from "../ui/button";
import { StagePaneSplit } from "./StagePaneSplit";
import { measureStageViewport } from "./stageViewport";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { useThreadPreviewState } from "../../previewStateStore";
import { RightPanelSheet } from "../RightPanelSheet";
import { RightPanelTabs, type RightPanelTabsProps } from "../RightPanelTabs";

type ChatRightPanelProps = Omit<
  RightPanelTabsProps,
  | "children"
  | "mode"
  | "inlineSize"
  | "maximized"
  | "previewSessions"
  | "desktopByTabId"
  | "previewRuntimeTabId"
  | "widthStorageKey"
> & {
  readonly threadRef: ScopedThreadRef;
  readonly sheet: boolean;
  readonly onVoiceHost: (host: HTMLElement | null) => void;
  readonly stage?: StageSnapshot | undefined;
  readonly renderSurface: (
    surface: RightPanelTabsProps["surfaces"][number] | null,
    surfaces: RightPanelTabsProps["surfaces"],
    compact: boolean,
  ) => ReactNode;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string | undefined;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
};

/**
 * The right panel, inline beside the chat column or as a sheet on narrow
 * layouts. Resize drag width and browser preview session state live here rather
 * than in ChatView so frequent updates stay localized to the panel.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    threadRef,
    sheet,
    onVoiceHost,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    maximized,
    layoutControls,
    stage,
    renderSurface,
    ...tabs
  } = props;
  const canEdit = useAtomValue(stageEnvironment.permissionAtom(threadRef.environmentId));
  // A connection that may not change the Stage still gets the width it drags, until another is set.
  const [ownSplit, setOwnSplit] = useState<{
    threadId: string;
    over: number | null;
    chatWidthPct: number;
  } | null>(null);
  const over = stage?.chatWidthPct ?? null;
  const split =
    stage && stage.panes.length > 0
      ? {
          chatWidthPct:
            ownSplit?.threadId === threadRef.threadId && ownSplit.over === over
              ? ownSplit.chatWidthPct
              : resolveStageChatWidthPct(stage),
          multiplePanes: stage.panes.length > 1,
          onChange: (chatWidthPct: number) => {
            if (canEdit) arrangeStage(threadRef, { chatWidthPct });
            else setOwnSplit({ threadId: threadRef.threadId, over, chatWidthPct });
          },
        }
      : undefined;
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
    split,
  });
  const previewState = useThreadPreviewState(threadRef);
  const resolvePreviewRuntimeTabId = (tabId: string) =>
    previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  const gt = useGT();
  const view = useOwnerWindow();
  const maxColumns = useSyncExternalStore(
    (onChange) => {
      view.addEventListener("resize", onChange);
      return () => view.removeEventListener("resize", onChange);
    },
    () => resolveMaxStageColumns(view.innerWidth, maximized),
    () => 1,
  );
  const grid = stage ? resolveStageGrid(stage, sheet ? 1 : maxColumns) : undefined;
  const columns = grid?.columns ?? 1;
  const [localRatios, setLocalRatios] = useState<{
    stage: StageSnapshot;
    columnRatios: readonly number[];
    rowRatios: readonly number[];
  } | null>(null);
  const shared = stageTracks(stage?.panes.length ?? 0, stage?.rows);
  const shareRatios = canEdit && columns === shared.columns && grid?.rows === shared.rows;
  const ratios = !shareRatios && localRatios?.stage === stage ? localRatios : stage;
  const columnRatios = stageRatios(columns, ratios?.columnRatios);
  const rowRatios = stageRatios(grid?.rows ?? 1, ratios?.rowRatios);
  const baseFont = useClientSettings((settings) => settings.fontSizeCode);
  const codeFontOf = (pane?: StageSnapshot["panes"][number]) =>
    stage?.panes.length ? Math.min(40, baseFont * stageScale(stage, pane)) : undefined;
  const codeFontPx = codeFontOf();
  const visiblePanes = stage && grid ? rightPanelStagePanes(stage, grid.visible) : [];
  const secondary = visiblePanes.slice(1);
  const compact = secondary.length > 0;
  const primary = visiblePanes[0];
  const secondaryIds = new Set(secondary.flatMap(({ items }) => items.map(({ id }) => id)));
  const primaryTabs = tabs.surfaces.filter(({ id }) => !secondaryIds.has(id));
  const activePrimary =
    primaryTabs.find(({ id }) => id === tabs.activeSurfaceId) ??
    primaryTabs.find(({ id }) => id === primary?.activeItemId) ??
    null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a commit may have moved what the reporter measures from the DOM
  useEffect(() => noteStageViewChange(threadRef));
  const open = tabs.open === true;
  const attachRow = (row: HTMLDivElement) => {
    const noteChange = () => noteStageViewChange(threadRef);
    // Neither event bubbles: a pane's scroll, and an HTML page's load.
    row.addEventListener("scroll", noteChange, { capture: true, passive: true });
    row.addEventListener("load", noteChange, true);
    const unfollow = open
      ? followStageViewport(threadRef, () =>
          measureStageViewport(row, sheet ? null : workspaceLayoutElement, {
            columnRatios,
            rowRatios,
            codeFontPx,
          }),
        )
      : undefined;
    return () => {
      row.removeEventListener("scroll", noteChange, true);
      row.removeEventListener("load", noteChange, true);
      unfollow?.();
    };
  };
  const splitControl = (pane: typeof primary, id: string | null) =>
    canEdit &&
    stage &&
    maxColumns > 1 &&
    stage.panes.length < STAGE_MAX_ROWS * maxColumns &&
    (pane?.items.length ?? 0) > 1 &&
    id &&
    pane?.items.some((item) => item.id === id) ? (
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Move tab to a new Stage pane`}
        onClick={() => moveFileIntoStagePane(threadRef, id, maxColumns)}
        className="shrink-0 [-webkit-app-region:no-drag]"
      >
        <Columns2 />
      </Button>
    ) : null;
  const rowsControl =
    canEdit && stage && grid && !sheet && compact && stage.panes.length <= STAGE_MAX_COLUMNS ? (
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={
          grid.rows > 1 ? gt`Put Stage panes in one row` : gt`Put Stage panes in two rows`
        }
        onClick={() => arrangeStage(threadRef, { rows: grid.rows > 1 ? 1 : 2 })}
        className="shrink-0 [-webkit-app-region:no-drag]"
      >
        {grid.rows > 1 ? <Columns3 /> : <Rows2 />}
      </Button>
    ) : null;
  const sharedTabs = {
    ...tabs,
    inlineSize,
    previewSessions: previewState.sessions,
    desktopByTabId: previewState.desktopByTabId,
    previewRuntimeTabId: resolvePreviewRuntimeTabId,
  };
  const panel = (
    <RightPanelTabs
      {...sharedTabs}
      mode={sheet ? "sheet" : "inline"}
      ref={tabs.activeSurfaceId && secondaryIds.has(tabs.activeSurfaceId) ? undefined : tabs.ref}
      maximized={maximized && !sheet}
      surfaces={primaryTabs}
      activeSurfaceId={activePrimary?.id ?? null}
      onFocusStagePane={
        activePrimary && activePrimary.id !== tabs.activeSurfaceId
          ? () => tabs.onActivate(activePrimary)
          : undefined
      }
      stageFocused={
        stage !== undefined &&
        primary?.paneIndex === stage.activePane &&
        activePrimary?.id === primary?.activeItemId
      }
      layoutControls={sheet ? layoutControls : undefined}
      stageAction={
        <>
          {splitControl(primary, activePrimary?.id ?? null)}
          {columns === 1 ? rowsControl : null}
        </>
      }
      lastStagePane={columns === 1}
      footer={<div ref={onVoiceHost} className="shrink-0" />}
      renderPanes={(contents) => (
        <StagePaneSplit
          layoutKey={`${stage?.threadId}:${stage?.revision}:${shared.columns}:${shared.rows}`}
          columnRatios={columnRatios}
          rowRatios={rowRatios}
          codeFontPx={codeFontPx}
          scale={stageControlsScale(stage)}
          onChange={(change) => {
            if (shareRatios) arrangeStage(threadRef, change);
            else if (stage)
              setLocalRatios({
                stage,
                columnRatios: change.columnRatios ?? columnRatios,
                rowRatios: change.rowRatios ?? rowRatios,
              });
          }}
          attachRow={attachRow}
          onPaneResize={() => noteStageViewChange(threadRef)}
          panes={[
            {
              key: 1,
              paneIndex: primary?.paneIndex,
              itemId: activePrimary?.id,
              codeFontPx: codeFontOf(primary),
              content: contents,
            },
            ...secondary.map((pane, index) => {
              const surfaces = tabs.surfaces.filter(({ id }) =>
                pane.items.some((item) => item.id === id),
              );
              const surface =
                surfaces.find(({ id }) => id === tabs.activeSurfaceId) ??
                surfaces.find(({ id }) => id === pane.activeItemId) ??
                null;
              return {
                key: pane.paneIndex,
                paneIndex: pane.paneIndex,
                itemId: surface?.id,
                codeFontPx: codeFontOf(pane),
                content: (
                  <RightPanelTabs
                    {...sharedTabs}
                    ref={surface?.id === tabs.activeSurfaceId ? tabs.ref : undefined}
                    mode="embedded"
                    secondaryStagePane
                    lastStagePane={index + 2 === columns}
                    lowerStagePane={index + 1 >= columns}
                    stageFocused={stage?.activePane === pane.paneIndex}
                    surfaces={surfaces}
                    activeSurfaceId={surface?.id ?? null}
                    onFocusStagePane={
                      surface && surface.id !== tabs.activeSurfaceId
                        ? () => tabs.onActivate(surface)
                        : undefined
                    }
                    layoutControls={
                      <>
                        {splitControl(pane, surface?.id ?? null)}
                        {index + 2 === columns ? rowsControl : null}
                      </>
                    }
                  >
                    {renderSurface(surface, surfaces, compact)}
                  </RightPanelTabs>
                ),
              };
            }),
          ]}
        />
      )}
    >
      {renderSurface(activePrimary, primaryTabs, compact)}
    </RightPanelTabs>
  );
  if (!sheet) return panel;
  const showsStage =
    stage?.panes.some(({ items }) => items.some(({ id }) => id === tabs.activeSurfaceId)) === true;
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      fullWidth={maximized || showsStage}
      onClose={onCloseSheet}
    >
      {panel}
    </RightPanelSheet>
  );
}
