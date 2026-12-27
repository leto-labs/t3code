import { useAtomValue } from "@effect/atom-react";
import { resolveMaxVisibleStagePanes } from "@t3tools/client-runtime/stage";
import type { StageSnapshot } from "@t3tools/contracts/stage";
import { Columns2 } from "lucide-react";
import { useGT } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { moveFileIntoStagePane, rightPanelStagePanes, stageEnvironment } from "../../state/stage";
import { Button } from "../ui/button";
import { StagePaneSplit } from "./StagePaneSplit";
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
  readonly onSheetVoiceHost: (host: HTMLElement | null) => void;
  readonly stage?: StageSnapshot | undefined;
  readonly renderSurface: (
    surface: RightPanelTabsProps["surfaces"][number] | null,
    surfaces: RightPanelTabsProps["surfaces"],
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
    onSheetVoiceHost,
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
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
  });
  const previewState = useThreadPreviewState(threadRef);
  const resolvePreviewRuntimeTabId = (tabId: string) =>
    previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  const gt = useGT();
  const view = useOwnerWindow();
  const count = useSyncExternalStore(
    (onChange) => {
      view.addEventListener("resize", onChange);
      return () => view.removeEventListener("resize", onChange);
    },
    () => resolveMaxVisibleStagePanes(view.innerWidth),
    () => 1,
  );
  const canEdit = useAtomValue(stageEnvironment.permissionAtom(threadRef.environmentId));
  const visiblePanes = stage ? rightPanelStagePanes(stage, sheet ? 1 : count) : [];
  const secondary = visiblePanes.slice(1);
  const primary = visiblePanes[0];
  const secondaryIds = new Set(secondary.flatMap(({ items }) => items.map(({ id }) => id)));
  const primaryTabs = tabs.surfaces.filter(({ id }) => !secondaryIds.has(id));
  const activePrimary =
    primaryTabs.find(({ id }) => id === tabs.activeSurfaceId) ??
    primaryTabs.find(({ id }) => id === primary?.activeItemId) ??
    null;
  const splitControl = (pane: typeof primary, id: string | null) =>
    canEdit &&
    stage &&
    stage.panes.length < count &&
    (pane?.items.length ?? 0) > 1 &&
    id &&
    pane?.items.some((item) => item.id === id) ? (
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Move tab to a new Stage pane`}
        onClick={() => moveFileIntoStagePane(threadRef, id)}
        className="shrink-0 [-webkit-app-region:no-drag]"
      >
        <Columns2 />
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
      stageAction={splitControl(primary, activePrimary?.id ?? null)}
      showChat={maximized && stage?.layout === "stage"}
      renderPanes={(contents) => (
        <StagePaneSplit
          panes={[
            { key: 1, content: contents },
            ...secondary.map((pane) => {
              const surfaces = tabs.surfaces.filter(({ id }) =>
                pane.items.some((item) => item.id === id),
              );
              const surface =
                surfaces.find(({ id }) => id === tabs.activeSurfaceId) ??
                surfaces.find(({ id }) => id === pane.activeItemId) ??
                null;
              return {
                key: pane.paneIndex,
                content: (
                  <RightPanelTabs
                    {...sharedTabs}
                    ref={surface?.id === tabs.activeSurfaceId ? tabs.ref : undefined}
                    mode="embedded"
                    secondaryStagePane
                    stageFocused={stage?.activePane === pane.paneIndex}
                    surfaces={surfaces}
                    activeSurfaceId={surface?.id ?? null}
                    onFocusStagePane={
                      surface && surface.id !== tabs.activeSurfaceId
                        ? () => tabs.onActivate(surface)
                        : undefined
                    }
                    layoutControls={splitControl(pane, surface?.id ?? null)}
                  >
                    {renderSurface(surface, surfaces)}
                  </RightPanelTabs>
                ),
              };
            }),
          ]}
        />
      )}
    >
      {renderSurface(activePrimary, primaryTabs)}
    </RightPanelTabs>
  );
  if (!sheet) return panel;
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      maximized={maximized}
      onClose={onCloseSheet}
    >
      {panel}
      {maximized ? <div ref={onSheetVoiceHost} className="contents" /> : null}
    </RightPanelSheet>
  );
}
