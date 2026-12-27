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
 * The Stage is the view beside a thread's chat that the user and the agent share: up to three
 * panes, each with tabs. The server holds it in memory, so a restart empties it.
 */
export const STAGE_MAX_PANES = 3;
export const STAGE_MAX_PANE_ITEMS = 12;
const STAGE_PATH_MAX_LENGTH = 4096;
const STAGE_LABEL_MAX_LENGTH = 200;
/** As for thread and message ids in citations. A run id holds its thread's. */
const STAGE_TURN_ID_MAX_LENGTH = 4_096;

/** "chat" hides the Stage and keeps its panes. "stage" hides the chat. */
export const StageLayout = Schema.Literals(["chat", "split", "stage"]);
export type StageLayout = typeof StageLayout.Type;

export const StagePaneIndex = Schema.Literals([1, 2, 3]);
export type StagePaneIndex = typeof StagePaneIndex.Type;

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
export const StageHighlight = Schema.Struct({
  startLine: PositiveInt,
  endLine: PositiveInt,
  label: Schema.optional(StageText),
}).check(isLineRange);
export type StageHighlight = typeof StageHighlight.Type;

const StageItemId = Schema.NonEmptyString.check(Schema.isMaxLength(STAGE_PATH_MAX_LENGTH + 8));

export const StageFileItem = Schema.Struct({
  id: StageItemId,
  kind: Schema.Literal("file"),
  path: StagePath,
  highlight: Schema.optional(StageHighlight),
  title: Schema.optional(StageText),
});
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
});
export type StageSnapshot = typeof StageSnapshot.Type;

export const StageThreadInput = Schema.Struct({ threadId: ThreadId });
export type StageThreadInput = typeof StageThreadInput.Type;

/** What the user changed by hand. A field left out stays as it is. */
export const StageSyncInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * The revision the change was made on. The server takes `layout`, `activePane` and `panes` only
   * when it is the current one. Without it, or with any other, it takes only `selection` and
   * answers with its own snapshot, which the client then shows.
   */
  baseRevision: Schema.optional(NonNegativeInt),
  layout: Schema.optional(StageLayout),
  activePane: Schema.optional(StagePaneIndex),
  /** Replaces every pane. The server drops empty ones and numbers the rest from 1. */
  panes: Schema.optional(StagePanes),
  selection: Schema.optional(Schema.NullOr(StageUserSelection)),
});
export type StageSyncInput = typeof StageSyncInput.Type;

export class StageRpcError extends Schema.TaggedError<StageRpcError>()("StageRpcError", {
  threadId: ThreadId,
  message: Schema.String,
}) {}
