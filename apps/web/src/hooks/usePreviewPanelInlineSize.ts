import { STAGE_CHAT_WIDTH_PCT } from "@t3tools/contracts/stage";
import { useState } from "react";

import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth";
import { observeResize } from "../lib/observeResize";

export interface PreviewPanelInlineSize {
  readonly width: number;
  readonly handlers: ResizableWidthHandlers;
  /** Ref-callback body for the panel host: measures the row the panel shares. */
  readonly observeRow: (host: HTMLElement) => () => void;
}

const PREVIEW_PANEL_WIDTH_STORAGE_KEY = "t3code:preview-panel-width";
const PREVIEW_PANEL_MIN_WIDTH = 360;
const PREVIEW_PANEL_MAX_WIDTH_FRACTION = 0.7;
/** Below this, the sibling chat column's composer overflows. */
const SIBLING_COLUMN_MIN_WIDTH = 360;
const PREVIEW_PANEL_DEFAULT_WIDTH = 540;

/** The chat beside a Stage, sized by its share of the row, so it follows the window. */
export interface StageSplitSize {
  /** Null keeps the panel's own saved width. */
  readonly chatWidthPct: number | null;
  /** With several panes beside the chat, a drag no longer says how wide one panel should be. */
  readonly multiplePanes: boolean;
  readonly onChange: (chatWidthPct: number) => void;
}

export function usePreviewPanelInlineSize(
  options: {
    readonly enabled?: boolean | undefined;
    readonly widthStorageKey?: string | undefined;
    readonly defaultWidth?: number | undefined;
    readonly container?: HTMLElement | null | undefined;
    readonly split?: StageSplitSize | undefined;
  } = {},
): PreviewPanelInlineSize {
  const enabled = options.enabled ?? true;
  const container = options.container;
  const [maxWidth, setMaxWidth] = useState(() =>
    getPreviewPanelMaxWidth(typeof window === "undefined" ? 1280 : window.innerWidth),
  );
  const { split } = options;
  const followsRow = split !== undefined;
  const [splitRowWidth, setSplitRowWidth] = useState<number>();
  const { min, max } = STAGE_CHAT_WIDTH_PCT;
  const { width, handlers } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: options.defaultWidth ?? PREVIEW_PANEL_DEFAULT_WIDTH,
    minWidth:
      split !== undefined && splitRowWidth !== undefined
        ? Math.max(PREVIEW_PANEL_MIN_WIDTH, splitRowWidth * (1 - max / 100))
        : PREVIEW_PANEL_MIN_WIDTH,
    maxWidth,
    edge: "left",
    width:
      split === undefined || split.chatWidthPct === null || splitRowWidth === undefined
        ? undefined
        : Math.round(splitRowWidth * (1 - split.chatWidthPct / 100)),
    saves: !split?.multiplePanes,
    onResize: (nextWidth) => {
      if (split === undefined || !splitRowWidth) return;
      const pct = Math.round(1000 * (1 - nextWidth / splitRowWidth)) / 10;
      split.onChange(Math.max(min, Math.min(max, pct)));
    },
  });
  const observeRow = (host: HTMLElement) => {
    const row = container ?? (enabled ? host.parentElement : null) ?? null;
    // The panel's own window: a thread pop-out has its own width.
    const view = host.ownerDocument.defaultView ?? window;
    // Only the derived cap is stored: the row resizes every frame of a sidebar
    // drag, but an unchanged cap skips re-rendering the owner. A split needs the width itself.
    let rowWidth: number | undefined;
    const updateMaxWidth = () => {
      setMaxWidth(getPreviewPanelMaxWidth(view.innerWidth, rowWidth, followsRow));
      if (followsRow) setSplitRowWidth(rowWidth);
    };
    let frame = 0;
    const onResize = () => {
      if (frame !== 0) return;
      frame = view.requestAnimationFrame(() => {
        frame = 0;
        updateMaxWidth();
      });
    };
    view.addEventListener("resize", onResize);
    // The first observation is flushed before paint, so the width is clamped without an
    // over-wide flash and without forcing layout from the ref callback (a row clientWidth read).
    let stopObserving: (() => void) | undefined;
    if (row) {
      stopObserving = observeResize(row, (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        rowWidth = entry.contentRect.width;
        updateMaxWidth();
      });
    } else {
      updateMaxWidth();
    }
    return () => {
      view.removeEventListener("resize", onResize);
      if (frame !== 0) view.cancelAnimationFrame(frame);
      stopObserving?.();
    };
  };
  return { width, handlers, observeRow };
}

function getPreviewPanelMaxWidth(
  viewportWidth: number,
  containerWidth?: number,
  split = false,
): number {
  const ultrawide = viewportWidth >= 1600;
  const fractionCap = Math.floor(
    split && containerWidth !== undefined
      ? containerWidth * (1 - STAGE_CHAT_WIDTH_PCT.min / 100)
      : viewportWidth * (ultrawide ? 0.82 : PREVIEW_PANEL_MAX_WIDTH_FRACTION),
  );
  const containerCap =
    containerWidth === undefined
      ? Infinity
      : Math.floor(containerWidth) - (ultrawide ? 320 : SIBLING_COLUMN_MIN_WIDTH);
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, containerCap));
}
