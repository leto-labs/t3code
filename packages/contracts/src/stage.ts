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
 * The Stage is the view beside a thread's chat that the user and the agent share: up to sixteen
 * panes, each with tabs, in up to four rows. The server holds it in memory, so a restart empties it.
 */
export const STAGE_MAX_PANES = 16;
export const STAGE_MAX_ROWS = 4;
export const STAGE_MAX_COLUMNS = 4;
export const STAGE_MAX_PANE_ITEMS = 12;
/** Ranges one file can have marked. */
export const STAGE_MAX_HIGHLIGHTS = 20;
const STAGE_MAX_SOURCE = 8_000;
/** Source for diagrams and snippets. Preserve the indentation of the first line. */
export const StageSource = Schema.NonEmptyString.check(
  Schema.makeFilter((source) => source.trim().length > 0, { expected: "non-blank source" }),
  Schema.isMaxLength(STAGE_MAX_SOURCE),
);
const STAGE_DIAGRAM_MAX_HIGHLIGHT_NODES = 40;
export const STAGE_CHAT_WIDTH_PCT = { min: 20, max: 80, multiplePanes: 35 } as const;
const STAGE_PATH_MAX_LENGTH = 4096;
const STAGE_LABEL_MAX_LENGTH = 200;
const STAGE_QUOTE_MAX_LENGTH = 1_000;
/** As for thread and message ids in citations. A run id holds its thread's. */
const STAGE_TURN_ID_MAX_LENGTH = 4_096;

/** "chat" hides the Stage and keeps its panes. "stage" hides the chat. */
export const StageLayout = Schema.Literals(["chat", "split", "stage"]);
export type StageLayout = typeof StageLayout.Type;

export const StagePaneIndex = Schema.Literals([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);
export type StagePaneIndex = typeof StagePaneIndex.Type;

export const StageRows = Schema.Literals([1, 2, 3, 4]);
export type StageRows = typeof StageRows.Type;

export const StageWeights = Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(STAGE_MAX_COLUMNS),
);
export const STAGE_MIN_RATIO = 0.16;
export const StageRatios = StageWeights.check(
  Schema.makeFilter(
    (values) => Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) < 1e-8,
    { expected: "fractions summing to one" },
  ),
);
/** How large code and diagrams are drawn. 1 is a client's own size. */
export const STAGE_SCALE = { min: 0.75, max: 2.25 } as const;
const STAGE_SCALE_STEPS = [STAGE_SCALE.min, 1, 1.25, 1.5, 1.8, STAGE_SCALE.max];
/** A step this small would look like nothing happened. */
const STAGE_SCALE_MIN_STEP = 1.05;

export const clampStageScale = (scale: number) =>
  Math.min(STAGE_SCALE.max, Math.max(STAGE_SCALE.min, scale));

/** One step of zoom from any scale, which a pinch can leave between two steps. */
export const stepStageScale = (scale: number, direction: "in" | "out"): number =>
  (direction === "in"
    ? STAGE_SCALE_STEPS.find((step) => step >= scale * STAGE_SCALE_MIN_STEP)
    : STAGE_SCALE_STEPS.findLast((step) => step * STAGE_SCALE_MIN_STEP <= scale)) ??
  (direction === "in" ? STAGE_SCALE.max : STAGE_SCALE.min);
const StageScale = Schema.Finite.check(
  Schema.isBetween({ minimum: STAGE_SCALE.min, maximum: STAGE_SCALE.max }),
);

/** Keep the last custom split dormant while the number of tracks differs. */
export function stageRatios(count: number, weights?: readonly number[]): readonly number[] {
  if (!weights || weights.length !== count) return Array.from({ length: count }, () => 1 / count);
  const sum = weights.reduce((total, value) => total + value, 0);
  if (!Number.isFinite(sum))
    return stageRatios(
      count,
      weights.map((value) => value / Math.max(...weights)),
    );
  const fractions = Math.abs(sum - 1) < 1e-8 ? weights : weights.map((value) => value / sum);
  if (fractions.every((value) => value >= STAGE_MIN_RATIO)) return fractions;
  const excess = fractions.map((value) => Math.max(0, value - STAGE_MIN_RATIO));
  const total = excess.reduce((a, b) => a + b, 0);
  return excess.map((value) => STAGE_MIN_RATIO + (value / total) * (1 - count * STAGE_MIN_RATIO));
}

export function stageTracks(paneCount: number, rows: StageRows = 1) {
  const height = Math.max(1, Math.ceil(paneCount / STAGE_MAX_COLUMNS), Math.min(paneCount, rows));
  return { rows: height as StageRows, columns: Math.max(1, Math.ceil(paneCount / height)) };
}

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

/**
 * Folds from the top down, with those that overlap or touch made one. With no line between them they
 * are one row, so everything that stores, draws or opens a fold has to see one, under its first line.
 */
export const mergeStageFolds = (folds: readonly StageLineRange[]): readonly StageLineRange[] => {
  const merged: Array<StageLineRange> = [];
  // Not `toSorted`, which Hermes lacks.
  for (const { startLine, endLine } of [...folds].sort((a, b) => a.startLine - b.startLine)) {
    const last = merged.at(-1);
    if (last === undefined || startLine > last.endLine + 1) merged.push({ startLine, endLine });
    else if (endLine > last.endLine) merged[merged.length - 1] = { ...last, endLine };
  }
  return merged;
};

/** Code as it stands in a file, down to its spaces. */
export const StageQuote = Schema.NonEmptyString.check(Schema.isMaxLength(STAGE_QUOTE_MAX_LENGTH));

/**
 * What a file has marked: whole lines, or with `text` only that part of them. Then the server has
 * set the columns too: they count UTF-16 code units from 1, `startColumn` on the first line and
 * `endColumn`, which is the one after the text, on the last. A client that cannot paint part of a
 * line, or no longer finds the text there, marks the lines.
 */
export const StageMark = Schema.Struct({
  startLine: PositiveInt,
  endLine: PositiveInt,
  text: Schema.optional(StageQuote),
  startColumn: Schema.optional(PositiveInt),
  endColumn: Schema.optional(PositiveInt),
}).check(isLineRange);
export type StageMark = typeof StageMark.Type;

export const StageHighlight = Schema.Struct({
  ...StageMark.fields,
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
  /** A virtual file. Older clients still understand the pane and its other tabs. */
  snippet: Schema.optional(Schema.Struct({ source: StageSource, language: StageText })),
  /** The first mark, with the label of them all. */
  highlight: Schema.optional(StageHighlight),
  /** Every mark from the top down, `highlight` included, once there is more than one. */
  highlights: Schema.optional(
    Schema.Array(StageMark).check(Schema.isMaxLength(STAGE_MAX_HIGHLIGHTS)),
  ),
  /** Fades the lines that hold no mark. */
  dimOthers: Schema.optional(Schema.Boolean),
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

export const StageDiagramSource = TrimmedNonEmptyString.check(Schema.isMaxLength(STAGE_MAX_SOURCE));
export const StageDiagramNodes = Schema.Array(StageText).check(
  Schema.isMaxLength(STAGE_DIAGRAM_MAX_HIGHLIGHT_NODES),
);
export const StageDiagramItem = Schema.Struct({
  id: StageItemId,
  kind: Schema.Literal("diagram"),
  /** Mermaid. */
  source: StageDiagramSource,
  /** Also what tells diagrams apart, so another source under the same title redraws this one. */
  title: Schema.optional(StageText),
  /** Node ids from `source`. The rest fades, unless none of them is drawn. */
  highlightNodes: Schema.optional(StageDiagramNodes),
  /** Drawn as if by hand, where the client can. False without it. */
  sketch: Schema.optional(Schema.Boolean),
});
export type StageDiagramItem = typeof StageDiagramItem.Type;

export const StageItem = Schema.Union([
  StageFileItem,
  StageDiffItem,
  StageHtmlItem,
  StageDiagramItem,
]);
export type StageItem = typeof StageItem.Type;

/** The id of what an item shows. The Stage has each one open at most once. */
export const stageItemId = (
  item:
    | { readonly kind: "file"; readonly path: string }
    | { readonly kind: "diff"; readonly path?: string | undefined }
    | { readonly kind: "html"; readonly artifactId: string }
    | { readonly kind: "diagram"; readonly title?: string | undefined },
): string => {
  switch (item.kind) {
    case "file":
      return `file:${item.path}`;
    case "diff":
      return item.path === undefined ? "diff" : `diff:${item.path}`;
    case "html":
      return `html:${item.artifactId}`;
    case "diagram":
      return item.title === undefined ? "diagram" : `diagram:${item.title}`;
  }
};

export const StagePane = Schema.Struct({
  paneIndex: StagePaneIndex,
  activeItemId: Schema.NullOr(StageItemId),
  /** Its tabs, in order. */
  items: Schema.Array(StageItem).check(Schema.isMaxLength(STAGE_MAX_PANE_ITEMS)),
  /** Its own zoom, until the Stage's changes. The Stage's without it. */
  scale: Schema.optional(StageScale),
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

const sidebarFilters = {
  filterQuery: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))),
  groupId: Schema.optional(Schema.NullOr(StageText)),
};
export const StageSidebarRequest = Schema.Struct({
  visible: Schema.optional(Schema.Boolean),
  widthRatio: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  widthScale: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  ...sidebarFilters,
});
export type StageSidebarRequest = typeof StageSidebarRequest.Type;

const sidebarChange = {
  ...StageSidebarRequest.fields,
  revision: NonNegativeInt,
  requestedAt: Schema.optional(IsoDateTime),
};

const stageSizing = {
  columnRatios: Schema.optional(StageRatios),
  rowRatios: Schema.optional(StageRatios),
  scale: Schema.optional(StageScale),
};

const StageCaptions = Schema.Literals(["off", "normal", "large", "very-large"]);
/** Omitted controls are unavailable in this window. */
export const StageWindowControls = Schema.Struct({
  detailsVisible: Schema.optional(Schema.Boolean),
  composerVisible: Schema.optional(Schema.Boolean),
  captions: Schema.optional(StageCaptions),
});
export type StageWindowControls = typeof StageWindowControls.Type;

// A sync reply can overtake several subscription updates. Keep the last change per control.
const windowChange = <S extends Schema.Top>(value: S) =>
  Schema.optional(Schema.Struct({ value, revision: NonNegativeInt }));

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
  ...stageSizing,
  rows: Schema.optional(StageRows),
  /**
   * The agent's last request to change the thread list at the window's left edge, and the
   * revision that made it. The list is the user's and all threads share it, so a client follows
   * each request once and changes nothing here when the user moves on.
   */
  sidebarRequest: Schema.optional(Schema.Struct({ ...sidebarChange, visible: Schema.Boolean })),
  // Older clients require visible on sidebarRequest. They can safely ignore a filter or resize.
  sidebarControls: Schema.optional(Schema.Struct(sidebarChange)),
  sidebarRequestAgeMs: Schema.optional(NonNegativeInt),
  windowRequest: Schema.optional(
    Schema.Struct({
      windowId: StageText,
      revision: NonNegativeInt,
      detailsVisible: windowChange(Schema.Boolean),
      composerVisible: windowChange(Schema.Boolean),
      captions: windowChange(StageCaptions),
    }),
  ),
  /** For .11 peers, which can only change details on a call. */
  detailsRequest: Schema.optional(
    Schema.Struct({ visible: Schema.Boolean, revision: NonNegativeInt }),
  ),
});
export type StageSnapshot = typeof StageSnapshot.Type;

/** Changes since this window last applied or reported its controls. */
export function stageWindowChanges(
  stage: StageSnapshot,
  windowId: string | undefined,
  onCall: boolean,
  since: number,
): StageWindowControls {
  const request = stage.windowRequest;
  if (!request) {
    const legacy = stage.detailsRequest;
    return onCall && legacy && legacy.revision > since ? { detailsVisible: legacy.visible } : {};
  }
  if (request.windowId !== windowId || request.revision <= since) return {};
  const { detailsVisible, composerVisible, captions } = request;
  return {
    ...(detailsVisible &&
      detailsVisible.revision > since && { detailsVisible: detailsVisible.value }),
    ...(composerVisible &&
      composerVisible.revision > since && { composerVisible: composerVisible.value }),
    ...(captions && captions.revision > since && { captions: captions.value }),
  };
}

/** How large a pane is drawn, or without one the Stage. */
export const stageScale = (stage: Pick<StageSnapshot, "scale">, pane?: Pick<StagePane, "scale">) =>
  pane?.scale ?? stage.scale ?? 1;

export const stageSidebarRequest = (stage: StageSnapshot) =>
  stage.sidebarControls ?? stage.sidebarRequest;

export const StageThreadInput = Schema.Struct({ threadId: ThreadId });
export type StageThreadInput = typeof StageThreadInput.Type;

/** CSS pixels. More than any screen has, and than an HTML page may be tall. */
const StagePixels = NonNegativeInt.check(Schema.isLessThanOrEqualTo(32_768));

export const StageSidebarReport = Schema.Struct({
  ...sidebarFilters,
  widthPx: StagePixels,
  widthRatio: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  clamped: Schema.Boolean,
  threadGroupsEnabled: Schema.optional(Schema.Boolean),
});
export type StageSidebarReport = typeof StageSidebarReport.Type;

/** How one window shows the Stage, which the arrangement that all of them share does not say. */
export const StageWindow = Schema.Struct({
  /**
   * With no room for both, the Stage is a sheet that covers the chat, also when `layout` is "split".
   * A phone can close it for itself alone. "none" with room for both.
   */
  sheet: Schema.Literals(["none", "open", "closed"]),
  /** Whether `scale` also sizes the code of a file and an HTML page. It always sizes diagrams. */
  scalesCode: Schema.Boolean,
  windowId: Schema.optional(StageText),
  ...StageWindowControls.fields,
});
export type StageWindow = typeof StageWindow.Type;

/** What one visible pane measured on the user's screen. */
export const StagePaneViewport = Schema.Struct({
  paneIndex: StagePaneIndex,
  /** What was on it then. */
  itemId: StageItemId,
  widthPx: StagePixels,
  codeWidthPx: Schema.optional(StagePixels),
  fileTreeVisible: Schema.optional(Schema.Boolean),
  /** New-side bounds for a diff, omitted when more than one file is in view. */
  visibleLines: Schema.optional(StageLineRange),
  /** Source rows in view, excluding folded gaps and counting side-by-side rows once. */
  visibleRows: Schema.optional(NonNegativeInt),
  visibleHighlights: Schema.optional(
    Schema.Array(StageLineRange).check(Schema.isMaxLength(2 * STAGE_MAX_HIGHLIGHTS)),
  ),
  foldedRanges: Schema.optional(StageFoldedRanges),
  frameHeightPx: Schema.optional(StagePixels),
  /** Whether an HTML page has finished loading, or a diagram is drawn. */
  loaded: Schema.optional(Schema.Boolean),
});
export type StagePaneViewport = typeof StagePaneViewport.Type;

/** What the user's screen last showed of the Stage. A client reports it, and nothing reads it back. */
export const StageViewport = Schema.Struct({
  viewportWidth: StagePixels,
  columnRatios: Schema.optional(StageRatios),
  rowRatios: Schema.optional(StageRatios),
  codeFontPx: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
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

/** A pane can report its width before the code viewer has mounted any rows. */
export function stageViewportPending(
  stage: Pick<StageSnapshot, "activePane" | "panes" | "layout">,
  viewport: StageViewport | null | undefined,
) {
  const pane = stage.panes[stage.activePane - 1];
  if (!pane || stage.layout === "chat") return false;
  const measured = viewport?.panes.find(
    ({ paneIndex, itemId }) => paneIndex === pane.paneIndex && itemId === pane.activeItemId,
  );
  if (!measured) return true;
  const item = pane.items.find(({ id }) => id === measured.itemId);
  if (item?.kind === "diff") return !measured.visibleLines && !measured.visibleRows;
  if (item?.kind !== "file") return false;
  if (item.highlight || item.highlights?.length)
    return !measured.visibleLines || !measured.visibleHighlights;
  return !measured.visibleLines && !measured.foldedRanges?.length;
}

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
  ...stageSizing,
  /**
   * Whether the user's window shows the thread list. Like `viewport` it is kept for the agent to
   * read. The server ignores one older than the last `sidebarRequest`, or without `baseRevision`.
   */
  sidebarVisible: Schema.optional(Schema.Boolean),
  sidebar: Schema.optional(StageSidebarReport),
  /** Kept like `sidebarVisible`. A window's size outlives a change of the Stage, a closed sheet does not. */
  window: Schema.optional(StageWindow),
  /**
   * Sent with each report: whether this client is on the thread's live call. What it reports is then
   * what the user has in front of them, whatever the thread's other clients report.
   */
  onCall: Schema.optional(Schema.Boolean),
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
  Schema.Struct({
    direction: StageDirection,
    pages: StageScrollPages,
    /** Scrolls what this Stage pane shows. The chat without it. */
    pane: Schema.optional(StagePaneIndex),
  }),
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
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    direction: StageDirection,
    /** The pane that moved. A client that knows of none leaves it out, and has scrolled the chat. */
    pane: Schema.optional(StagePaneIndex),
  }),
  Schema.Struct({
    kind: Schema.Literal("jump"),
    messageId: StageMessageId,
    snippet: Schema.String.check(Schema.isMaxLength(240)),
  }),
  Schema.Struct({
    kind: Schema.Literal("screenshot"),
    screenshot: StageScreenshot,
    omittedFrames: Schema.optional(NonNegativeInt),
    omittedFramePanes: Schema.optional(
      Schema.Array(StagePaneIndex).check(Schema.isMaxLength(STAGE_MAX_PANES)),
    ),
    itemId: Schema.optional(StageItemId),
  }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    reason: Schema.Literals([
      "unavailable",
      "missing-message",
      "missing-pane",
      "at-end",
      "capture-failed",
    ]),
  }),
]);
export type StageActionResult = typeof StageActionResult.Type;
export const StageActionReply = Schema.Struct({
  threadId: ThreadId,
  requestId: RequestId,
  result: StageActionResult,
});
export type StageActionReply = typeof StageActionReply.Type;
