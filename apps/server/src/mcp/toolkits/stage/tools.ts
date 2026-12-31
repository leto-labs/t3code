import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  STAGE_MAX_HIGHLIGHTS,
  StageAlignment,
  StageActionResult,
  StageCaptureTarget,
  StageDiagramNodes,
  StageSource,
  StageDirection,
  StageMessageId,
  StageScrollPages,
  StageScreenshot,
  StageArtifactId,
  StageFoldedRanges,
  StageLayout,
  StageLineRange,
  StagePaneViewport,
  StagePaneIndex,
  StagePath,
  StageQuote,
  StageRows,
  StageWeights,
  StageWindowControls,
  StageSidebarRequest,
  StageSidebarReport,
  StageSnapshot,
  StageText,
  StageTurnId,
  StageViewport,
} from "@t3tools/contracts/stage";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as StageService from "../../../stage/StageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    StageService.StageService,
  ],
};

/** A description of text that is trimmed as it is read is advertised only from its encoded side. */
const described =
  (description: string) =>
  <S extends Schema.Top>(schema: S): S["Rebuild"] =>
    Schema.annotateEncoded<S>({ description })(schema);

/** What is open after a change. `t3_stage_read` has the rest. */
const sidebarFeedback = {
  sidebarVisible: Schema.optional(Schema.Boolean),
  sidebar: Schema.optional(StageSidebarReport),
};
const StageSummary = Schema.Struct({
  ...sidebarFeedback,
  layout: StageLayout,
  activePane: StagePaneIndex,
  rows: Schema.optional(StageRows),
  panes: Schema.Array(
    Schema.Struct({
      pane: StagePaneIndex,
      active: Schema.NullOr(Schema.String),
      items: Schema.Array(Schema.String),
      scale: Schema.optional(Schema.Finite),
    }),
  ),
});

// These change only what the user sees of the caller's thread, not its workspace, so read-only
// sandboxes and plan mode may use them.
const StageShowTool = Tool.make("t3_stage_show", {
  ...shared,
  description:
    "Show or update a file, snippet, diff, html_render page or Mermaid diagram beside chat. The same pane keeps other tabs in the background. Use t3_stage_close only when asked to close.",
  parameters: Schema.Struct({
    kind: Schema.Literals(["file", "diff", "html", "diagram", "snippet"]),
    observe: Schema.optional(
      Schema.Boolean.annotate({
        description: "Wait for visible lines and missed or partial highlights.",
      }),
    ),
    path: Schema.optional(
      StagePath.annotate({
        description: "From the workspace root. Required for file. For diff, shows only that file.",
      }),
    ),
    startLine: Schema.optional(PositiveInt.annotate({ description: "file: highlight from here." })),
    endLine: Schema.optional(PositiveInt),
    text: Schema.optional(
      StageQuote.annotate({
        description:
          "file: highlight just this exact code, not whole lines. Lines are then only needed if it is there more than once.",
      }),
    ),
    highlights: Schema.optional(
      Schema.Array(
        Schema.Struct({
          startLine: Schema.optional(PositiveInt),
          endLine: Schema.optional(PositiveInt),
          text: Schema.optional(StageQuote),
        }),
      )
        .check(Schema.isMaxLength(STAGE_MAX_HIGHLIGHTS))
        .annotate({ description: "file: several separate highlights, by lines, text or both." }),
    ),
    dimOthers: Schema.optional(
      Schema.Boolean.annotate({ description: "file: fade the lines without a highlight." }),
    ),
    foldedRanges: Schema.optional(
      StageFoldedRanges.annotate({
        description: "file: collapse inclusive line ranges, [] to expand all.",
      }),
    ),
    foldUnfocused: Schema.optional(
      Schema.Boolean.annotate({
        description: "file: fold gaps between highlights with three lines of context.",
      }),
    ),
    label: Schema.optional(StageText.pipe(described("Short note on the lines."))),
    scrollToLine: Schema.optional(
      PositiveInt.annotate({
        description: "file: scroll here. Alone, it keeps the current highlight.",
      }),
    ),
    revealAlignment: Schema.optional(
      StageAlignment.annotate({
        description: 'Where the line lands. Default "upper", the upper third.',
      }),
    ),
    turnId: Schema.optional(
      StageTurnId.pipe(described("diff: one turn's changes. Default: the thread's.")),
    ),
    artifactId: Schema.optional(
      StageArtifactId.pipe(described("html: this thread's attachmentId from html_render.")),
    ),
    source: Schema.optional(
      StageSource.annotate({
        description: "diagram: Mermaid. Leave it out to change only the highlight of an open one.",
      }),
    ),
    language: Schema.optional(
      StageText.pipe(described("snippet: give language, title and source. File highlights apply.")),
    ),
    highlightNodes: Schema.optional(
      StageDiagramNodes.pipe(
        described(
          "diagram: light up node ids (A in `A[Start]`). [] clears. Prefer updating highlightNodes over regenerating source.",
        ),
      ),
    ),
    sketch: Schema.optional(
      Schema.Boolean.annotate({ description: "diagram: hand-drawn. Default false." }),
    ),
    title: Schema.optional(
      StageText.pipe(described("A diagram's also names it: the same title updates that one.")),
    ),
    pane: Schema.optional(
      Schema.Literals(["active", "new", ...StagePaneIndex.literals]).annotate({
        description: '"active", "new", or a number. "new" splits, up to 16.',
      }),
    ),
    rows: Schema.optional(StageRows.annotate({ description: "As in t3_stage_layout." })),
    layout: Schema.optional(
      Schema.Literals(["split", "stage"]).annotate({ description: "stage hides the chat." }),
    ),
  }),
  success: Schema.Struct({
    ...StageSummary.fields,
    viewportPending: Schema.optional(Schema.Boolean),
    visibleLines: StagePaneViewport.fields.visibleLines,
    visibleRows: StagePaneViewport.fields.visibleRows,
    highlightPreview: Schema.optional(Schema.Array(Schema.String)),
    missingHighlights: Schema.optional(Schema.Array(StageLineRange)),
    partiallyVisibleHighlights: Schema.optional(Schema.Array(StageLineRange)),
  }),
})
  .annotate(Tool.Title, "Show on the Stage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const StageLayoutTool = Tool.make("t3_stage_layout", {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    ServerSettings.ServerSettingsService,
    ProjectionStore.ProjectionStoreV2,
  ],
  description:
    "Arrange the Stage and chat, resize or equalize panes, zoom code or diagrams, focus or swap panes, or show or hide or resize/filter the left thread sidebar (chat navigation list).",
  parameters: Schema.Struct({
    layout: Schema.optional(StageLayout),
    pane: Schema.optional(StagePaneIndex.annotate({ description: "Pane to focus." })),
    swapPanes: Schema.optional(
      Schema.Array(StagePaneIndex)
        .check(Schema.isMinLength(2), Schema.isMaxLength(2))
        .annotate({ description: "Two pane numbers." }),
    ),
    chatWidthPct: Schema.optional(
      Schema.Finite.annotate({
        description: "Chat's share of the width in split, 20 to 80. A third is 33.",
      }),
    ),
    rows: Schema.optional(
      StageRows.annotate({
        description: "Fill 1–4 rows from the top left, up to four columns.",
      }),
    ),
    columnRatios: Schema.optional(
      StageWeights.annotate({ description: "Positive shares per column, e.g. [0.6,0.4]." }),
    ),
    rowRatios: Schema.optional(StageWeights.annotate({ description: "Positive shares per row." })),
    equalize: Schema.optional(
      Schema.Boolean.annotate({ description: "Reset both axes to equal shares." }),
    ),
    scale: Schema.optional(
      Schema.Finite.annotate({
        description: "Code and diagram zoom, 0.75–2.25. With pane, only there.",
      }),
    ),
    sidebarVisible: Schema.optional(Schema.Boolean),
    ...StageWindowControls.fields,
    sidebarRequest: Schema.optional(
      StageSidebarRequest.annotate({
        description:
          "widthRatio of viewport or widthScale of current width. null clears search or Labs thread group.",
      }),
    ),
  }),
  success: Schema.Struct({
    ...StageSummary.fields,
    ...StageWindowControls.fields,
    columnRatios: StageSnapshot.fields.columnRatios,
    rowRatios: StageSnapshot.fields.rowRatios,
    scale: StageSnapshot.fields.scale,
    chatWidthPct: Schema.optional(Schema.Finite),
    notes: Schema.optional(Schema.Array(Schema.String)),
  }),
})
  .annotate(Tool.Title, "Arrange the Stage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const StageCloseTool = Tool.make("t3_stage_close", {
  ...shared,
  description: "Close one Stage pane, one path, or all. Give exactly one.",
  parameters: Schema.Struct({
    pane: Schema.optional(StagePaneIndex),
    path: Schema.optional(StagePath),
    all: Schema.optional(Schema.Boolean),
  }),
  success: StageSummary,
})
  .annotate(Tool.Title, "Close on the Stage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const StageReadTool = Tool.make("t3_stage_read", {
  ...shared,
  description:
    "Read panes, highlights, selection, sizing and thread sidebar. Waits briefly for viewport widths and visible lines. charsPerPane estimates code columns in viewport order.",
  success: Schema.Struct({
    layout: StageSnapshot.fields.layout,
    activePane: StageSnapshot.fields.activePane,
    panes: StageSnapshot.fields.panes,
    selection: StageSnapshot.fields.selection,
    chatWidthPct: Schema.optional(Schema.Finite),
    columnRatios: StageSnapshot.fields.columnRatios,
    rowRatios: StageSnapshot.fields.rowRatios,
    scale: StageSnapshot.fields.scale,
    charsPerPane: Schema.optional(Schema.Array(Schema.Int)),
    ...sidebarFeedback,
    ...StageWindowControls.fields,
    rows: StageSnapshot.fields.rows,
    viewport: Schema.optional(StageViewport),
    viewportPending: Schema.optional(Schema.Boolean),
  }),
})
  .annotate(Tool.Title, "Read the Stage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ChatNavigateTool = Tool.make("t3_chat_navigate", {
  ...shared,
  description:
    "Scroll the chat or a Stage pane, or jump to a message. To show, hide or filter the left thread sidebar use t3_stage_layout. Give one direction, messageId or case-insensitive query (first match by default).",
  parameters: Schema.Struct({
    direction: Schema.optional(StageDirection),
    pages: Schema.optional(
      StageScrollPages.annotate({ description: "Up/down distance in pages. Default 1." }),
    ),
    pane: Schema.optional(
      StagePaneIndex.annotate({ description: "Scroll this Stage pane, not the chat." }),
    ),
    messageId: Schema.optional(StageMessageId),
    query: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(512))),
    match: Schema.optional(Schema.Literals(["first", "latest"])),
  }),
  success: Schema.Union([StageActionResult.members[0], StageActionResult.members[1]]),
})
  .annotate(Tool.Title, "Navigate chat")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export function stageScreenshotNote(panes: readonly number[]) {
  const where = panes.length
    ? ` in ${panes.length === 1 ? "pane" : "panes"} ${panes.join(", ")}`
    : "";
  return `The user sees embedded content${where} normally, but this screenshot omits it and retrying won't capture it.`;
}

export const StageScreenshotTool = Tool.make("t3_stage_screenshot", {
  dependencies: shared.dependencies,
  failure: OrchestratorMcpFailure,
  description:
    "Inspect this thread’s visible Stage pane (give pane number) or full T3 window. Full access only. Use t3_stage_read for routine checks.",
  parameters: StageCaptureTarget,
  success: Schema.Struct({
    ...StageCaptureTarget.fields,
    itemId: Schema.optional(Schema.String),
    omittedFrames: Schema.optional(Schema.Int),
    note: Schema.optional(Schema.String),
    screenshot: StageScreenshot,
  }),
})
  .annotate(Tool.Title, "Capture the Stage")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const StageScreenshotToolkit = Toolkit.make(StageScreenshotTool);

export const StageToolkit = Toolkit.make(
  ChatNavigateTool,
  StageShowTool,
  StageLayoutTool,
  StageCloseTool,
  StageReadTool,
);
