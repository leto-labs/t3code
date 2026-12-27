import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { closeThreadDevTools } from "../browser/desktopTabLifetime";
import {
  floatPanelSurfaceOnClose,
  panelSurfaceMiniPlayerSource,
} from "../components/preview/agentOpenedPreviews";
import { getClientSettings } from "../hooks/useSettings";
import { readThreadPreviewState } from "../previewStateStore";
import {
  type RightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { readLoadedDeviceState } from "../state/device";

/**
 * Closes the thread's panel and its tabs' DevTools, floating the browser or device that
 * `activeSurface` shows.
 */
export function closeRightPanel(
  threadRef: ScopedThreadRef,
  activeSurface: RightPanelSurface | null,
): void {
  const source = panelSurfaceMiniPlayerSource(activeSurface);
  if (source) {
    floatPanelSurfaceOnClose(threadRef, source, {
      autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      previewState: readThreadPreviewState(threadRef),
      deviceState: source.kind === "device" ? readLoadedDeviceState(threadRef.environmentId) : null,
    });
  }
  closeThreadDevTools(threadRef);
  const panels = useRightPanelStore.getState();
  const { stage } = selectThreadRightPanelState(panels.byThreadKey, threadRef);
  // A Stage that hides the chat does so again once the panel is reopened.
  if (!stage?.panes.length) panels.setMaximized(threadRef, false);
  panels.close(threadRef);
}
