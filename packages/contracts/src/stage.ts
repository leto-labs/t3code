import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * The Stage is the view beside a thread's chat that the user and the agent share: up to eight
 * panes, each with tabs, in one row or two. The server holds it in memory, so a restart empties it.
 */
export const STAGE_MAX_PANES = 8;
/** More panes than this need the second row. */
export const STAGE_MAX_COLUMNS = 4;
export const STAGE_MAX_PANE_ITEMS = 12;
/** Ranges one file can have marked. */
export const STAGE_MAX_HIGHLIGHTS = 20;
export const STAGE_CHAT_WIDTH_PCT = { min: 20, max: 80 } as const;
const STAGE_PATH_MAX_LENGTH = 4096;
const STAGE_LABEL_MAX_LENGTH = 200;
/** As for thread and message ids in citations. A run id holds its thread's. */
const STAGE_TURN_ID_MAX_LENGTH = 4_096;

/** "chat" hides the Stage and keeps its panes. "stage" hides the chat. */
export const StageLayout = Schema.Literals(["chat", "split", "stage"]);
export type StageLayout = typeof StageLayout.Type;

export const StagePaneIndex = Schema.Literals([1, 2, 3, 4, 5, 6, 7, 8]);
export type StagePaneIndex = typeof StagePaneIndex.Type;

/**
 * How many rows the panes fill, from the top left. The number of panes does the rest: two rows
 * stack 2 panes, and make 4 a 2x2 grid and 8 a 4x2 one.
 */
export const StageRows = Schema.Literals([1, 2]);
export type StageRows = typeof StageRows.Type;

/** Relative to the thread's workspace, with `/` between folders. */
export const StagePath = Schema.NonEmptyString.check(Schema.isMaxLength(STAGE_PATH_MAX_LENGTH));
export const StageText = TrimmedNonEmptyString.check(Schema.isMaxLength(STAGE_LABEL_MAX_LENGTH));
export const StageTurnId = RunId.check(Schema.isMaxLength(STAGE_TURN_ID_MAX_LENGTH));
/** The attachment id `html_render` returned for a page of this thread. */
export const StageArtifactId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

const isLineRange = Schema.makeFilter(
  (range: { readonly startLine: number; readonly endLine: number }) =>
    range.endLine >= range.startLine,
  { expected: "endLine at or after startLine" },
);

/** Lines count from 1, and `endLine` is included. */
export const StageLineRange = Schema.Struct({
  startLine: PositiveInt,
  endLine: PositiveInt,
}).check(isLineRange);
export type StageLineRange = typeof StageLineRange.Type;

export const StageFoldedRanges = Schema.Array(StageLineRange).check(
  Schema.isMaxLength(STAGE_MAX_HIGHLIGHTS),
);

export const StageHighlight = Schema.Struct({
  startLine: PositiveInt,
  endLine: PositiveInt,
  label: Schema.optional(StageText),
}).check(isLineRange);
export type StageHighlight = typeof StageHighlight.Type;

/** Where in the viewport a line lands. "upper" leaves some lines of context above it. */
export const StageAlignment = Schema.Literals(["top", "upper", "center", "bottom"]);
export type StageAlignment = typeof StageAlignment.Type;

/** A line to scroll to. It marks nothing, so a file scrolls without a change to its highlight. */
export const StageReveal = Schema.Struct({
  line: PositiveInt,
  alignment: StageAlignment,
  /** Differs for every request, so asking for the same line again scrolls there again. */
  requestId: NonNegativeInt,
});
export type StageReveal = typeof StageReveal.Type;

const StageItemId = Schema.NonEmptyString.check(Schema.isMaxLength(STAGE_PATH_MAX_LENGTH + 8));

export const StageFileItem = Schema.Struct({
  id: StageItemId,
  kind: Schema.Literal("file"),
  path: StagePath,
  /** The first marked range, with the label of them all. */
  highlight: Schema.optional(StageHighlight),
  /** Every marked range from the top down, `highlight` included, once there is more than one. */
  highlights: Schema.optional(
    Schema.Array(StageLineRange).check(Schema.isMaxLength(STAGE_MAX_HIGHLIGHTS)),
  ),
  foldedRanges: Schema.optional(StageFoldedRanges),
  /** Without it, a highlight scrolls to its first line. */
  reveal: Schema.optional(StageReveal),
  title: Schema.optional(StageText),
});
export type StageFileItem = typeof StageFileItem.Type;
export const StageDiffItem = Schema.Struct({
  id: StageItemId,
  kind: Schema.Literal("diff"),
  /** One file of the diff. The whole diff without it. */
  path: Schema.optional(StagePath),
  /** One turn's changes. The thread's changes without it. */
  turnId: Schema.optional(StageTurnId),
});
export const StageHtmlItem = Schema.Struct({
  id: StageItemId,
  kind: Schema.Literal("html"),
  artifactId: StageArtifactId,
  title: Schema.optional(StageText),
});

export const StageItem = Schema.Union([StageFileItem, StageDiffItem, StageHtmlItem]);
export type StageItem = typeof StageItem.Type;

/** The id of what an item shows. The Stage has each one open at most once. */
export const stageItemId = (
  item:
    | { readonly kind: "file"; readonly path: string }
    | { readonly kind: "diff"; readonly path?: string | undefined }
    | { readonly kind: "html"; readonly artifactId: string },
): string => {
  switch (item.kind) {
    case "file":
      return `file:${item.path}`;
    case "diff":
      return item.path === undefined ? "diff" : `diff:${item.path}`;
    case "html":
      return `html:${item.artifactId}`;
  }
};

export const StagePane = Schema.Struct({
  paneIndex: StagePaneIndex,
  activeItemId: Schema.NullOr(StageItemId),
  /** Its tabs, in order. */
  items: Schema.Array(StageItem).check(Schema.isMaxLength(STAGE_MAX_PANE_ITEMS)),
});
export type StagePane = typeof StagePane.Type;

const StagePanes = Schema.Array(StagePane).check(Schema.isMaxLength(STAGE_MAX_PANES));

/** The chat's share of the width beside a split Stage. */
export const StageChatWidthPct = Schema.Finite.check(
  Schema.isBetween({ minimum: STAGE_CHAT_WIDTH_PCT.min, maximum: STAGE_CHAT_WIDTH_PCT.max }),
);

/** Lines the user selected in an open file. Lines count from 1, and `endLine` is included. */
export const StageUserSelection = Schema.Struct({
  path: StagePath,
  startLine: PositiveInt,
  endLine: PositiveInt,
}).check(isLineRange);
export type StageUserSelection = typeof StageUserSelection.Type;

export const StageSnapshot = Schema.Struct({
  threadId: ThreadId,
  /**
   * Grows by one with every change while the server runs, and only the server sets it. It starts
   * over after a restart, so a client takes the first snapshot of each subscription as it is.
   */
  revision: NonNegativeInt,
  updatedAt: IsoDateTime,
  layout: StageLayout,
  /** The focused pane. 1 while none is open. */
  activePane: StagePaneIndex,
  /** Open panes, numbered from 1 without gaps. Each has at least one item. */
  panes: StagePanes,
  selection: Schema.NullOr(StageUserSelection),
  /** Set by the agent or by the user's drag. Without it, each client picks a width that fits. */
  chatWidthPct: Schema.optional(Schema.NullOr(StageChatWidthPct)),
  /** 1 without it. Always 2 with more than `STAGE_MAX_COLUMNS` panes. */
  rows: Schema.optional(StageRows),
  /**
   * The agent's last request to show or hide the thread list at the window's left edge, and the
   * revision that made it. The list is the user's and all threads share it, so a client follows
   * each request once and changes nothing here when the user moves on.
   */
  sidebarRequest: Schema.optional(
    Schema.Struct({ visible: Schema.Boolean, revision: NonNegativeInt }),
  ),
});
export type StageSnapshot = typeof StageSnapshot.Type;

export const StageThreadInput = Schema.Struct({ threadId: ThreadId });
export type StageThreadInput = typeof StageThreadInput.Type;

/** CSS pixels. More than any screen has, and than an HTML page may be tall. */
const StagePixels = NonNegativeInt.check(Schema.isLessThanOrEqualTo(32_768));

/** What one visible pane measured on the user's screen. */
export const StagePaneViewport = Schema.Struct({
  paneIndex: StagePaneIndex,
  /** What was on it then. */
  itemId: StageItemId,
  widthPx: StagePixels,
  fileTreeVisible: Schema.optional(Schema.Boolean),
  visibleLines: Schema.optional(StageLineRange),
  visibleHighlights: Schema.optional(
    Schema.Array(StageLineRange).check(Schema.isMaxLength(2 * STAGE_MAX_HIGHLIGHTS)),
  ),
  foldedRanges: Schema.optional(StageFoldedRanges),
  frameHeightPx: Schema.optional(StagePixels),
  /** Whether an HTML page has finished loading. */
  loaded: Schema.optional(Schema.Boolean),
});
export type StagePaneViewport = typeof StagePaneViewport.Type;

/** What the user's screen last showed of the Stage. A client reports it, and nothing reads it back. */
export const StageViewport = Schema.Struct({
  viewportWidth: StagePixels,
  /** 0 while the chat is hidden or covered. */
  chatWidthPct: NonNegativeInt.check(Schema.isLessThanOrEqualTo(100)),
  panes: Schema.Array(StagePaneViewport).check(
    Schema.isMaxLength(STAGE_MAX_PANES),
    Schema.makeFilter(
      (panes: ReadonlyArray<StagePaneViewport>) =>
        new Set(panes.map(({ paneIndex }) => paneIndex)).size === panes.length,
      { expected: "each pane at most once" },
    ),
  ),
});
export type StageViewport = typeof StageViewport.Type;

/** What the user changed by hand. A field left out stays as it is. */
export const StageSyncInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * The revision the change was made on. The server takes an arrangement only when it is the
   * current one. Without it, or with any other, it takes only `selection` and answers with
   * its own snapshot, which the client then shows.
   */
  baseRevision: Schema.optional(NonNegativeInt),
  layout: Schema.optional(StageLayout),
  activePane: Schema.optional(StagePaneIndex),
  /** Replaces every pane. The server drops empty ones and numbers the rest from 1. */
  panes: Schema.optional(StagePanes),
  selection: Schema.optional(Schema.NullOr(StageUserSelection)),
  chatWidthPct: Schema.optional(Schema.NullOr(StageChatWidthPct)),
  rows: Schema.optional(StageRows),
  /**
   * Whether the user's window shows the thread list. Like `viewport` it is kept for the agent to
   * read. The server ignores one older than the last `sidebarRequest`, or without `baseRevision`.
   */
  sidebarVisible: Schema.optional(Schema.Boolean),
  /**
   * Kept for the agent to read. It is no change to the Stage, so it reaches no subscriber. The
   * server ignores one measured before the last change on screen, or without `baseRevision`.
   */
  viewport: Schema.optional(StageViewport),
});
export type StageSyncInput = typeof StageSyncInput.Type;

export class StageRpcError extends Schema.TaggedError<StageRpcError>()("StageRpcError", {
  threadId: ThreadId,
  message: Schema.String,
}) {}

export const STAGE_CAPTURE_MAX_EDGE = 1600;
export const STAGE_CAPTURE_MAX_BASE64 = 512 * 1024;
const CaptureDimension = PositiveInt.check(Schema.isLessThanOrEqualTo(STAGE_CAPTURE_MAX_EDGE));
export const StageScreenshot = Schema.Struct({
  mimeType: Schema.Literal("image/jpeg"),
  width: CaptureDimension,
  height: CaptureDimension,
  data: Schema.NonEmptyString.check(Schema.isMaxLength(STAGE_CAPTURE_MAX_BASE64)),
});
export type StageScreenshot = typeof StageScreenshot.Type;

export const StageDirection = Schema.Literals(["top", "bottom", "up", "down"]);
export const StageScrollPages = Schema.Finite.check(
  Schema.isBetween({ minimum: 0.1, maximum: 10 }),
);
export const StageMessageId = Schema.NonEmptyString.check(Schema.isMaxLength(4096));
export const StageNavigation = Schema.Union([
  Schema.Struct({ direction: StageDirection, pages: StageScrollPages }),
  Schema.Struct({ messageId: StageMessageId }),
]);
export type StageNavigation = typeof StageNavigation.Type;
export const StageCaptureTarget = Schema.Struct({
  scope: Schema.Literals(["pane", "window"]),
  pane: Schema.optional(StagePaneIndex),
});
export type StageCaptureTarget = typeof StageCaptureTarget.Type;

export const StageViewer = Schema.Struct({
  threadId: ThreadId,
  capabilities: Schema.Literals(["workspace", "navigation", "anchors"]),
});
export type StageViewer = typeof StageViewer.Type;

export const StageAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("navigate"), target: StageNavigation }),
  Schema.Struct({ kind: Schema.Literal("screenshot"), target: StageCaptureTarget }),
]);
export type StageAction = typeof StageAction.Type;
const RequestId = Schema.NonEmptyString.check(Schema.isMaxLength(64));
export const StageActionRequest = Schema.Struct({ requestId: RequestId, action: StageAction });
export type StageActionRequest = typeof StageActionRequest.Type;
export const StageActionResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("scroll"), direction: StageDirection }),
  Schema.Struct({
    kind: Schema.Literal("jump"),
    messageId: StageMessageId,
    snippet: Schema.String.check(Schema.isMaxLength(240)),
  }),
  Schema.Struct({
    kind: Schema.Literal("screenshot"),
    screenshot: StageScreenshot,
    omittedFrames: Schema.optional(NonNegativeInt),
    itemId: Schema.optional(StageItemId),
  }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    reason: Schema.Literals(["unavailable", "missing-message", "missing-pane", "capture-failed"]),
  }),
]);
export type StageActionResult = typeof StageActionResult.Type;
export const StageActionReply = Schema.Struct({
  threadId: ThreadId,
  requestId: RequestId,
  result: StageActionResult,
});
export type StageActionReply = typeof StageActionReply.Type;
