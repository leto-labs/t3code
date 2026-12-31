import { ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoicePresentInput, StageCueShow } from "@t3tools/contracts/liveVoice";
import {
  STAGE_CHAT_WIDTH_PCT,
  STAGE_MAX_HIGHLIGHTS,
  mergeStageFolds,
  StageLineRange,
  StageSnapshot,
  stageItemId,
  stageSidebarRequest,
  stageViewportPending,
  stageWindowChanges,
  type StageAlignment,
  type StageFileItem,
  type StageItem,
  type StageLayout,
  type StageMark,
  type StagePane,
  type StagePaneIndex,
  type StageRows,
  type StageSidebarRequest,
  type StageSidebarReport,
  type StageSyncInput,
  type StageViewport,
  type StageWindow,
  type StageWindowControls,
} from "@t3tools/contracts/stage";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as StageActions from "./StageActions.ts";
import * as HtmlRenderOwners from "../htmlRender/HtmlRenderOwners.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { stageShowInput } from "./stageCue.ts";
import {
  findQuote,
  indexFile,
  previewRange,
  type QuotableFile,
  type StageQuoteRequest,
} from "./stageQuotes.ts";
import {
  arrange,
  closeAll,
  closePane,
  closePath,
  describeStage,
  EMPTY_STAGE,
  findItem,
  followItems,
  highlightItems,
  mergeMarks,
  mergeRanges,
  showItem,
  showsSame,
  syncState,
  type StageArrangement,
  type StageItemHighlight,
  type StageItemHistory,
  type StagePaneTarget,
  type StageState,
} from "./stageState.ts";

export class StageThreadNotFoundError extends Schema.TaggedError<StageThreadNotFoundError>()(
  "StageThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The thread was not found, so it has no Stage.";
  }
}

export class StageThreadReadError extends Schema.TaggedError<StageThreadReadError>()(
  "StageThreadReadError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread's workspace could not be read.";
  }
}

export class StagePathError extends Schema.TaggedError<StagePathError>()("StagePathError", {
  threadId: ThreadId,
  reason: Schema.Literals(["not-a-path", "outside-workspace"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason === "not-a-path"
      ? "`path` is not a valid file path."
      : "`path` must name a file inside the thread's workspace, relative to its root.";
  }
}

export class StageLinesError extends Schema.TaggedError<StageLinesError>()("StageLinesError", {
  threadId: ThreadId,
  reason: Schema.Literals(["no-start", "end-before-start", "too-many"]),
}) {
  override get message(): string {
    return {
      "no-start":
        "Each highlight needs a `startLine` or `text`, and `label` needs `startLine`, `text` or `highlights`.",
      "end-before-start": "`endLine` must be at or after `startLine`.",
      "too-many": `A file can have at most ${STAGE_MAX_HIGHLIGHTS} separate ranges highlighted.`,
    }[this.reason];
  }
}

/** A quote is looked up in files up to this size, so that one call never holds a huge log in memory. */
const QUOTE_FILE_MAX_BYTES = 8 * 1024 * 1024;

const listLines = (lines: ReadonlyArray<number>, more: boolean) =>
  `line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}${more ? " and more" : ""}`;

/** `text` does not name one place in the file. */
export class StageQuoteError extends Schema.TaggedError<StageQuoteError>()("StageQuoteError", {
  threadId: ThreadId,
  reason: Schema.Literals(["unreadable", "too-large", "missing", "ambiguous"]),
  path: Schema.String,
  /** Where the caller said it is. */
  within: Schema.optional(StageLineRange),
  /** Where it is first: the lines it could mean, or for a missing one those outside `within`. */
  lines: Schema.Array(Schema.Int),
  more: Schema.Boolean,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const { path, within, lines, more } = this;
    const where =
      within === undefined
        ? path
        : within.startLine === within.endLine
          ? `line ${within.startLine} of ${path}`
          : `lines ${within.startLine}-${within.endLine} of ${path}`;
    switch (this.reason) {
      case "unreadable":
        return `\`text\` could not be looked up, because ${path} is not a readable file.`;
      case "too-large":
        return `${path} is too large to look up \`text\` in. Give \`startLine\` and \`endLine\` without it.`;
      case "missing":
        return lines.length > 0
          ? `\`text\` is not in ${where}. The file has it on ${listLines(lines, more)}: give the lines it is on, or leave them out.`
          : `\`text\` was not found in ${path}. Quote the file as it is now, down to its spaces, or give \`startLine\` and \`endLine\` instead.`;
      case "ambiguous":
        return `\`text\` is more than once in ${where}, on ${listLines(lines, more)}. Quote more of the code around the one you mean, or give its \`startLine\` and \`endLine\`.`;
    }
  }
}

export class StageDiagramError extends Schema.TaggedError<StageDiagramError>()(
  "StageDiagramError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["not-open", "several"]),
  },
) {
  override get message(): string {
    return this.reason === "not-open"
      ? "A diagram needs `source`. Only one that is open, by its `title`, can be changed without it."
      : "More than one diagram is open. Give the `title` of the one to change.";
  }
}

export class StageArtifactError extends Schema.TaggedError<StageArtifactError>()(
  "StageArtifactError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "`artifactId` must be the attachmentId of a page that html_render made in this thread.";
  }
}

export class StageTargetError extends Schema.TaggedError<StageTargetError>()("StageTargetError", {
  threadId: ThreadId,
  target: Schema.Literals(["pane", "path", "item", "swap", "screen", "window"]),
  openPanes: Schema.Int,
}) {
  override get message(): string {
    if (this.target === "window") return "No active window can make that change.";
    const what = {
      pane: "That pane is not open",
      path: "That path is not open",
      item: "That item is not open",
      swap: "Swapping needs two different open panes",
      screen: "Only a Stage with something open can hide the chat",
    }[this.target];
    return `${what}. The Stage has ${this.openPanes} open.`;
  }
}

/** The Stage has changed since the revision that a change was decided on. */
export class StageChangedError extends Schema.TaggedError<StageChangedError>()(
  "StageChangedError",
  { threadId: ThreadId, expectedRevision: Schema.Int, revision: Schema.Int },
) {
  override get message(): string {
    return "The Stage has changed meanwhile.";
  }
}

export type StageError =
  | StageThreadNotFoundError
  | StageThreadReadError
  | StagePathError
  | StageLinesError
  | StageQuoteError
  | StageDiagramError
  | StageArtifactError
  | StageTargetError
  | StageChangedError;

export interface StageShown {
  /** The Stage's own layout, except in a sheet, where there is only it or the chat. */
  readonly layout: StageLayout;
  /** Whether the Stage and the chat cannot be in view together. */
  readonly sheet: boolean;
  readonly scalesCode: boolean;
  readonly detailsVisible?: boolean | undefined;
  /** Open, but out of view for the user on the call, as if it were hidden for everyone. */
  readonly isHiddenOnCall: boolean;
  /** Measured on that screen since the Stage last changed. */
  readonly viewport: StageViewport | undefined;
}

/** One connection of a client. */
export type StageClient = symbol;

/** What a client last said of its window, each part with the revision it was seen on. */
interface StageClientReport {
  onCall?: boolean;
  window?: StageWindow & { readonly revision: number };
  sidebar?: {
    readonly revision: number;
    readonly visible: boolean | undefined;
    readonly sidebar: StageSidebarReport | undefined;
  };
  viewport?: { readonly revision: number; readonly measured: StageViewport };
}

interface ChangeOptions {
  /** Refuses the change unless this is still the revision, for one decided on what it showed. */
  readonly expectedRevision?: number | undefined;
  /** Runs in the same step as the change, so an interruption cannot separate the two. */
  readonly onCommit?:
    | ((stage: StageSnapshot, history: ReadonlyMap<string, StageItemHistory>) => void)
    | undefined;
}

interface ShowOptions extends ChangeOptions {
  /**
   * Where it opens. "new" is the next free pane, or the last one when all are open. Without it,
   * an item that is already open stays where it is and any other opens in the focused pane.
   */
  readonly pane?: StagePaneTarget | undefined;
  /** Without it, a hidden Stage opens beside the chat and a visible one stays as it is. */
  readonly layout?: Exclude<StageLayout, "chat"> | undefined;
  readonly rows?: StageRows | undefined;
  /** An item that counts as the focused one, wherever the user has clicked since. */
  readonly focusedItemId?: string | undefined;
}

interface StageMarkRequest {
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly text?: string | undefined;
}

const isQuoteRequest = (mark: StageMarkRequest): mark is StageQuoteRequest =>
  mark.text !== undefined;

export type StageShowInput = ShowOptions &
  (
    | {
        readonly kind: "file";
        readonly snippet?: StageFileItem["snippet"];
        readonly path: string;
        readonly startLine?: number | undefined;
        /** `startLine` without it. */
        readonly endLine?: number | undefined;
        /** Marks only this part of the lines. The file must have it once, or once in the lines given. */
        readonly text?: string | undefined;
        readonly label?: string | undefined;
        /** More to mark, in any order, each with `startLine` or `text`. */
        readonly highlights?: ReadonlyArray<StageMarkRequest> | undefined;
        /** Fades lines without a mark. Alone, it keeps the marks the file has. */
        readonly dimOthers?: boolean | undefined;
        readonly foldedRanges?: readonly StageLineRange[] | undefined;
        readonly foldUnfocused?: boolean | undefined;
        /** Scrolls here. Without lines to mark, the file keeps the ones it has. */
        readonly scrollToLine?: number | undefined;
        /** Where the line it scrolls to lands. "upper" without it. */
        readonly revealAlignment?: StageAlignment | undefined;
        readonly title?: string | undefined;
      }
    | {
        readonly kind: "diff";
        readonly path?: string | undefined;
        readonly turnId?: RunId | undefined;
      }
    | {
        readonly kind: "html";
        readonly artifactId: string;
        readonly title?: string | undefined;
      }
    | {
        readonly kind: "diagram";
        /** Mermaid. Without it, changes an open diagram: titled, in `pane`, focused or the only one. */
        readonly source?: string | undefined;
        readonly title?: string | undefined;
        /** As `sketch`, stays as it is on an open diagram when left out. None highlights nothing. */
        readonly highlightNodes?: ReadonlyArray<string> | undefined;
        readonly sketch?: boolean | undefined;
      }
  );

export type StageCloseInput = ChangeOptions &
  ({ readonly paneIndex: StagePaneIndex } | { readonly path: string } | { readonly all: true });

type Mutation = Effect.Effect<StageSnapshot, StageError>;

/**
 * What each thread's Stage shows. The user's clients and the thread's agent both change it, and
 * every change reaches subscribers before the call that made it returns.
 */
export class StageService extends Context.Service<
  StageService,
  {
    readonly actions: Effect.Success<typeof StageActions.make>;
    readonly get: (threadId: ThreadId) => Effect.Effect<StageSnapshot>;
    /** Of each open item, by its id. */
    readonly history: (threadId: ThreadId) => Effect.Effect<ReadonlyMap<string, StageItemHistory>>;
    /** The current snapshot, then every change. What `client` reports from a call ends with it. */
    readonly subscribe: (threadId: ThreadId, client?: StageClient) => Stream.Stream<StageSnapshot>;
    readonly previewHighlights: (
      threadId: ThreadId,
      request: StageCueShow | LiveVoicePresentInput,
    ) => Effect.Effect<{ highlightPreview?: readonly string[] }>;
    readonly show: (threadId: ThreadId, input: StageShowInput) => Mutation;
    /** Each `sidebarVisible` is a new request, even for what was asked before. */
    readonly setLayout: (
      threadId: ThreadId,
      input: StageArrangement &
        StageWindowControls &
        ChangeOptions & {
          readonly sidebarVisible?: boolean | undefined;
          readonly sidebarRequest?: StageSidebarRequest | undefined;
        },
    ) => Mutation;
    /** Closing the last pane goes back to the chat. */
    readonly close: (threadId: ThreadId, input: StageCloseInput) => Mutation;
    /** Changes the highlights of open items, by their ids, and nothing else that is in view. */
    readonly highlight: (
      threadId: ThreadId,
      highlights: ReadonlyMap<string, StageItemHighlight>,
      options?: ChangeOptions,
    ) => Mutation;
    /** Takes an arrangement only on the current revision, and a selection on any. */
    readonly syncFromClient: (
      threadId: ThreadId,
      input: Omit<StageSyncInput, "threadId">,
      client?: StageClient,
    ) => Mutation;
    /** Each time the user changes by hand what the Stage shows, from now on. */
    readonly userChanges: (threadId: ThreadId) => Stream.Stream<StageSnapshot>;
    /** The revision of the last one, or 0. */
    readonly userRevision: (threadId: ThreadId) => Effect.Effect<number>;
    /**
     * What the user's screen measured since the Stage last changed. Null while it is not in view
     * or no client has reported since.
     */
    readonly viewport: (
      threadId: ThreadId,
      observation?: { revision: number; wait: boolean },
    ) => Effect.Effect<StageViewport | null>;
    /**
     * Whether the user's window shows the thread list, in view or not: as a client last reported,
     * or as the agent asked since. Undefined when neither happened.
     */
    readonly sidebarVisible: (threadId: ThreadId) => Effect.Effect<boolean | undefined>;
    readonly windowControls: (threadId: ThreadId) => Effect.Effect<StageWindowControls>;
    readonly sidebar: (threadId: ThreadId) => Effect.Effect<StageSidebarReport | undefined>;
    /** What the user has in view, as far as a client has said how its window shows the Stage. */
    readonly shown: (threadId: ThreadId) => Effect.Effect<StageShown>;
    /** What is on screen, in 2 to 5 lines for a model, or null while the Stage is not in view. */
    readonly formatPromptContext: (threadId: ThreadId) => Effect.Effect<string | null>;
  }
>()("t3/stage/StageService") {}

/**
 * The Stage as a note beside a prompt, where adapters also put MCP app notes: the agent reads it
 * and the thread does not show it. An adapter sends a note again only once its text has changed.
 */
export const forProvider = Effect.fn("StageService.forProvider")(function* (
  stage: StageService["Service"],
  threadId: ThreadId,
): Effect.fn.Return<NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>> {
  const text = yield* stage.formatPromptContext(threadId);
  if (text === null) return [];
  return [{ key: "t3_stage", text, updatedAt: (yield* stage.get(threadId)).updatedAt }];
});

const requestedMarks = (
  input: Extract<StageShowInput, { readonly kind: "file" }>,
): ReadonlyArray<StageMarkRequest> => {
  const { startLine, endLine, text, highlights = [] } = input;
  return startLine === undefined && endLine === undefined && text === undefined
    ? highlights
    : [{ startLine, endLine, text }, ...highlights];
};

const requestedLines = (marks: readonly StageMarkRequest[]) =>
  marks.flatMap(({ startLine, endLine, text }) =>
    text === undefined && startLine !== undefined
      ? [{ startLine, endLine: endLine ?? startLine }]
      : [],
  );

const diagramsOf = ({ panes }: StageSnapshot) =>
  panes.flatMap(({ items }) => items).filter((item) => item.kind === "diagram");

/** The open diagram a request means. One with `source` and no title is the diagram without one. */
const openDiagram = (
  stage: StageSnapshot,
  { pane, source, title }: Extract<StageShowInput, { readonly kind: "diagram" }>,
) => {
  const diagrams = diagramsOf(stage);
  if (title !== undefined || source !== undefined)
    return diagrams.find((item) => item.title === title);
  const shownIn = (index: number) =>
    diagrams.find(({ id }) => id === stage.panes[index - 1]?.activeItemId);
  return (
    (typeof pane === "number" ? shownIn(pane) : undefined) ??
    shownIn(stage.activePane) ??
    (diagrams.length === 1 ? diagrams[0] : undefined)
  );
};

const isSameStage = Schema.toEquivalence(StageSnapshot);
/** A pane's own zoom brings nothing new into view. */
const unzoomed = (panes: StageSnapshot["panes"]) => panes.map(({ scale: _scale, ...pane }) => pane);
const NEVER = DateTime.formatIso(DateTime.makeUnsafe(0));

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const htmlRenders = yield* HtmlRenderOwners.HtmlRenderOwners;
  const stages = new Map<ThreadId, StageSnapshot>();
  const histories = new Map<ThreadId, ReadonlyMap<string, StageItemHistory>>();
  const actions = yield* StageActions.make;
  // Selection-only revisions keep the same geometry and share the same wait.
  const measurements = new Map<
    ThreadId,
    {
      revision: number;
      /** When the layout, the focus or a pane last changed, which opens a sheet a phone had closed. */
      opened: number;
      ready?: Deferred.Deferred<void>;
    }
  >();
  /** Of whichever client reported last. */
  const reports = new Map<ThreadId, StageClientReport>();
  /** Only live subscriptions can follow window requests. The last to join a call comes last. */
  const viewers = new Map<ThreadId, Map<StageClient, StageClientReport>>();
  const changes = yield* PubSub.unbounded<StageSnapshot>();
  const changesByHand = yield* PubSub.unbounded<StageSnapshot>();
  const userRevisions = new Map<ThreadId, number>();

  const current = (threadId: ThreadId): StageSnapshot =>
    stages.get(threadId) ?? { threadId, revision: 0, updatedAt: NEVER, ...EMPTY_STAGE };
  const historyOf = (threadId: ThreadId): ReadonlyMap<string, StageItemHistory> =>
    histories.get(threadId) ?? new Map();

  /**
   * Checks, changes and publishes in one step. Nothing can change the Stage between a check and
   * its change, and changes reach subscribers in order.
   */
  const commit = Effect.fnUntraced(function* <E>(
    threadId: ThreadId,
    change: (stage: StageSnapshot, updatedAt: string) => Result.Result<StageState, E>,
    {
      byHand = false,
      expectedRevision,
      highlights = false,
      onCommit,
      skipUnchanged = false,
    }: ChangeOptions & {
      readonly byHand?: boolean;
      /** Whether the change names the highlight of what it shows. */
      readonly highlights?: boolean;
      readonly skipUnchanged?: boolean;
    } = {},
  ) {
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* Effect.suspend((): Effect.Effect<StageSnapshot, E | StageChangedError> => {
      const before = current(threadId);
      const { revision } = before;
      if (expectedRevision !== undefined && expectedRevision !== revision)
        return Effect.fail(new StageChangedError({ threadId, expectedRevision, revision }));
      const changed = change(before, updatedAt);
      if (Result.isFailure(changed)) return Effect.fail(changed.failure);
      const next = { ...before, ...changed.success };
      if (skipUnchanged && isSameStage(before, next)) {
        onCommit?.(before, historyOf(threadId));
        return Effect.succeed(before);
      }
      // Only a selection moves nothing on screen. After anything else, clients measure again.
      const moves = !isSameStage(before, { ...next, selection: before.selection });
      if (moves) {
        const previous = measurements.get(threadId);
        if (previous?.ready) Deferred.doneUnsafe(previous.ready, Effect.void);
        const { layout, activePane } = next;
        const panes = unzoomed(next.panes);
        measurements.set(threadId, {
          revision: revision + 1,
          opened: isSameStage(
            { ...before, panes: unzoomed(before.panes) },
            { ...before, layout, activePane, panes },
          )
            ? (previous?.opened ?? 0)
            : revision + 1,
        });
      }
      const committed = { ...next, revision: revision + 1, updatedAt };
      stages.set(threadId, committed);
      const shown = committed.panes[committed.activePane - 1]?.activeItemId ?? undefined;
      const history = followItems(
        historyOf(threadId),
        before,
        committed,
        committed.revision,
        highlights ? shown : undefined,
      );
      histories.set(threadId, history);
      PubSub.publishUnsafe(changes, committed);
      if (byHand && !showsSame(before, committed)) {
        userRevisions.set(threadId, committed.revision);
        PubSub.publishUnsafe(changesByHand, committed);
      }
      onCommit?.(committed, history);
      return Effect.succeed(committed);
    });
  });

  const callReportOf = (threadId: ThreadId) =>
    Array.from(viewers.get(threadId)?.values() ?? []).findLast((report) => report.onCall);
  /** Of the client the user is on, as far as anyone knows. */
  const reportOf = (threadId: ThreadId) => callReportOf(threadId) ?? reports.get(threadId);
  const targetWindow = (threadId: ThreadId) => {
    const call = callReportOf(threadId);
    if (call) return call;
    const windows = Array.from(viewers.get(threadId)?.values() ?? []).filter(
      (report) => report.window,
    );
    return windows.length === 1 && windows[0]?.window?.windowId ? windows[0] : undefined;
  };
  const controlsOf = (stage: StageSnapshot, report?: StageClientReport): StageWindowControls => {
    if (!report?.window) return {};
    const { windowId, revision, detailsVisible, composerVisible, captions } = report.window;
    const pending = stageWindowChanges(stage, windowId, !!report.onCall, revision);
    return {
      ...(detailsVisible !== undefined && {
        detailsVisible: pending.detailsVisible ?? detailsVisible,
      }),
      ...(composerVisible !== undefined && {
        composerVisible: pending.composerVisible ?? composerVisible,
      }),
      ...(captions !== undefined && { captions: pending.captions ?? captions }),
    };
  };
  const windowControls: StageService["Service"]["windowControls"] = Effect.fn(
    "StageService.windowControls",
  )((threadId) => Effect.sync(() => controlsOf(current(threadId), targetWindow(threadId))));
  const measuredIn = (threadId: ThreadId, report: StageClientReport | undefined) =>
    report?.viewport && report.viewport.revision >= (measurements.get(threadId)?.revision ?? 0)
      ? report.viewport.measured
      : undefined;
  const measuredNow = (threadId: ThreadId) => measuredIn(threadId, reportOf(threadId));

  /** Pages the thread has on its Stage already were checked when they were opened. */
  const requireOwnPage = Effect.fnUntraced(function* (threadId: ThreadId, artifactId: string) {
    const id = stageItemId({ kind: "html", artifactId });
    if (current(threadId).panes.some(({ items }) => items.some((item) => item.id === id))) return;
    const own = yield* htmlRenders
      .owns(threadId, artifactId)
      .pipe(Effect.mapError((cause) => new StageThreadReadError({ threadId, cause })));
    if (!own) return yield* new StageArtifactError({ threadId });
  });

  /**
   * Every change starts here, so only threads that exist hold a Stage. `fromRoot` turns a path
   * into one from the workspace root. An absolute path has one only when it is inside.
   */
  const openThread = Effect.fn("StageService.openThread")(function* (threadId: ThreadId) {
    const thread = yield* projections
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new StageThreadReadError({ threadId, cause })));
    if (thread === null || thread.deletedAt !== null)
      return yield* new StageThreadNotFoundError({ threadId });
    const root = yield* Effect.cached(
      thread.worktreePath
        ? Effect.succeed(thread.worktreePath)
        : projects.get(thread.projectId).pipe(
            Effect.mapError((cause) => new StageThreadReadError({ threadId, cause })),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(new StageThreadNotFoundError({ threadId })),
                onSome: ({ workspaceRoot }) => Effect.succeed(workspaceRoot),
              }),
            ),
          ),
    );
    const fromRoot = Effect.fnUntraced(function* (requested: string) {
      if (requested.trim() === "" || requested.includes("\0"))
        return yield* new StagePathError({ threadId, reason: "not-a-path" });
      const workspaceRoot = yield* root;
      const { relativePath } = yield* workspacePaths
        .resolveRelativePathWithinRoot({
          workspaceRoot,
          relativePath: path.isAbsolute(requested)
            ? path.relative(workspaceRoot, requested)
            : requested,
        })
        .pipe(
          Effect.mapError(
            (cause) => new StagePathError({ threadId, reason: "outside-workspace", cause }),
          ),
        );
      return relativePath;
    });
    return { root, fromRoot };
  });

  /** The text of a file in the workspace. Links that lead out of it are not followed. */
  const readSource = Effect.fn("StageService.readSource")(function* (
    threadId: ThreadId,
    workspaceRoot: string,
    relativePath: string,
    maxBytes = QUOTE_FILE_MAX_BYTES,
  ) {
    const failed = (reason: "unreadable" | "too-large", cause?: unknown) =>
      new StageQuoteError({
        threadId,
        reason,
        path: relativePath,
        lines: [],
        more: false,
        cause,
      });
    return yield* Effect.gen(function* () {
      const root = yield* fileSystem.realPath(workspaceRoot);
      const target = yield* fileSystem.realPath(path.join(workspaceRoot, relativePath));
      const inside = path.relative(root, target);
      if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside))
        return yield* new StagePathError({ threadId, reason: "outside-workspace" });
      const { type, size } = yield* fileSystem.stat(target);
      if (type !== "File") return yield* failed("unreadable");
      if (size > maxBytes) return yield* failed("too-large");
      return yield* fileSystem.readFileString(target);
    }).pipe(
      Effect.catchTags({ PlatformError: (cause) => Effect.fail(failed("unreadable", cause)) }),
    );
  });

  // Quoted marks already give the agent the exact text. Only line numbers need a cross-check.
  const previewHighlights: StageService["Service"]["previewHighlights"] = Effect.fn(
    "StageService.previewHighlights",
  )(
    function* (threadId, request) {
      const single = "kind" in request;
      const steps = single ? [{ stage: { show: request } }] : (request.steps ?? []);
      const files = new Map<string, QuotableFile | undefined>();
      const workspace = yield* Effect.cached(openThread(threadId));
      const load = Effect.fnUntraced(
        function* (path: string) {
          const { root, fromRoot } = yield* workspace;
          const relative = yield* fromRoot(path);
          const item = findItem(current(threadId), stageItemId({ kind: "file", path: relative }));
          const source =
            item?.kind === "file" && item.snippet
              ? item.snippet.source
              : yield* readSource(threadId, yield* root, relative, 512 * 1024);
          return indexFile(source);
        },
        Effect.orElseSucceed(() => undefined),
      );
      const highlightPreview: string[] = [];
      for (const [index, { stage }] of steps.entries()) {
        for (const show of [stage?.show ?? []].flat()) {
          const input = stageShowInput(show);
          if (typeof input === "string" || input.kind !== "file") continue;
          const ranges = mergeRanges(requestedLines(requestedMarks(input)));
          if (!ranges.length) continue;
          if (input.snippet) files.set(input.path, indexFile(input.snippet.source));
          else if (!files.has(input.path)) files.set(input.path, yield* load(input.path));
          const file = files.get(input.path);
          if (!file) continue;
          const pane = show.pane === undefined ? "" : ` pane ${show.pane}`;
          const prefix = single ? "" : `step ${index + 1}${pane}: `;
          for (const range of single ? ranges : ranges.slice(0, 2))
            highlightPreview.push(prefix + previewRange(file, range, single ? 60 : 24));
        }
      }
      return highlightPreview.length ? { highlightPreview } : {};
    },
    Effect.timeoutOption("100 millis"),
    Effect.map(Option.getOrElse(() => ({}))),
  );

  /** The marks a request names by the text they hold. */
  const quotedMarks = Effect.fn("StageService.quotedMarks")(function* (
    threadId: ThreadId,
    root: string,
    relativePath: string,
    requests: ReadonlyArray<StageQuoteRequest>,
    source?: string,
  ) {
    if (requests.some(({ startLine = 1, endLine = startLine }) => endLine < startLine))
      return yield* new StageLinesError({ threadId, reason: "end-before-start" });
    const file = indexFile(source ?? (yield* readSource(threadId, root, relativePath)));
    return yield* Effect.forEach(requests, (request) => {
      const match = findQuote(file, request);
      if (match._tag === "Found") return Effect.succeed(match.mark);
      const { endLine = request.startLine } = request;
      const { startLine = endLine === undefined ? undefined : 1 } = request;
      return Effect.fail(
        new StageQuoteError({
          threadId,
          reason: match._tag === "NotFound" ? "missing" : "ambiguous",
          path: relativePath,
          ...(startLine === undefined || endLine === undefined
            ? {}
            : { within: { startLine, endLine } }),
          lines: match.lines,
          more: match.more,
        }),
      );
    });
  });

  const get: StageService["Service"]["get"] = Effect.fn("StageService.get")(function* (threadId) {
    return yield* Effect.sync(() => current(threadId));
  });

  const history: StageService["Service"]["history"] = Effect.fn("StageService.history")(
    (threadId) => Effect.sync(() => historyOf(threadId)),
  );

  const subscribe: StageService["Service"]["subscribe"] = (threadId, client) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed first, so a change made meanwhile is in the snapshot or follows it.
        const subscription = yield* PubSub.subscribe(changes);
        if (client !== undefined) {
          const clients = viewers.get(threadId) ?? new Map<StageClient, StageClientReport>();
          viewers.set(threadId, clients.set(client, {}));
        }
        const first = current(threadId);
        const requestedAt = stageSidebarRequest(first)?.requestedAt;
        const initial =
          requestedAt === undefined
            ? first
            : {
                ...first,
                sidebarRequestAgeMs: Math.max(
                  0,
                  DateTime.toEpochMillis(yield* DateTime.now) - Date.parse(requestedAt),
                ),
              };
        return Stream.concat(
          Stream.make(initial),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((next) => next.threadId === threadId && next.revision > first.revision),
          ),
        );
      }),
    ).pipe(
      Stream.ensuring(
        Effect.sync(() => {
          const clients = viewers.get(threadId);
          if (client !== undefined && clients?.delete(client) && clients.size === 0)
            viewers.delete(threadId);
        }),
      ),
    );

  /** The item a request describes, with the path it was given resolved to `path`. */
  const describedItem = (
    stage: StageSnapshot,
    input: StageShowInput,
    path: string | undefined,
    quotes: ReadonlyArray<StageMark>,
  ): Result.Result<StageItem, StageLinesError | StageDiagramError> => {
    const { threadId } = stage;
    if (input.kind === "html") {
      const { kind, artifactId, title } = input;
      return Result.succeed({
        id: stageItemId(input),
        kind,
        artifactId,
        ...(title === undefined ? {} : { title }),
      });
    }
    if (input.kind === "diagram") {
      const open = openDiagram(stage, input);
      const source = input.source ?? open?.source;
      if (source === undefined) {
        const several = input.title === undefined && diagramsOf(stage).length > 1;
        return Result.fail(
          new StageDiagramError({ threadId, reason: several ? "several" : "not-open" }),
        );
      }
      const { title = open?.title, sketch = open?.sketch } = input;
      const { highlightNodes = open?.highlightNodes ?? [] } = input;
      return Result.succeed({
        id: stageItemId({ kind: input.kind, title }),
        kind: input.kind,
        source,
        ...(title === undefined ? {} : { title }),
        ...(highlightNodes.length === 0 ? {} : { highlightNodes }),
        ...(sketch === undefined ? {} : { sketch }),
      });
    }
    if (input.kind === "diff") {
      const { kind, turnId } = input;
      return Result.succeed({
        id: stageItemId({ kind, path }),
        kind,
        ...(path === undefined ? {} : { path }),
        ...(turnId === undefined ? {} : { turnId }),
      });
    }
    const { kind, label, scrollToLine, dimOthers } = input;
    const lines = requestedMarks(input).filter((mark) => !isQuoteRequest(mark));
    const requested = requestedLines(lines);
    if (
      requested.length < lines.length ||
      (requested.length === 0 && quotes.length === 0 && label !== undefined)
    )
      return Result.fail(new StageLinesError({ threadId, reason: "no-start" }));
    if (requested.some((range) => range.endLine < range.startLine))
      return Result.fail(new StageLinesError({ threadId, reason: "end-before-start" }));
    const shown = path ?? input.path;
    const id = stageItemId({ kind, path: shown });
    const ranges = mergeMarks([...requested, ...quotes]);
    if (ranges.length > STAGE_MAX_HIGHLIGHTS)
      return Result.fail(new StageLinesError({ threadId, reason: "too-many" }));
    const [first] = ranges;
    const foldChange = input.foldedRanges !== undefined || input.foldUnfocused !== undefined;
    const open =
      first === undefined && (scrollToLine !== undefined || foldChange || dimOthers !== undefined)
        ? findItem(stage, id)
        : undefined;
    const {
      highlight,
      highlights,
      title,
      foldedRanges,
      reveal,
      dimOthers: dimmed,
    } = open?.kind === "file" && open.snippet?.source === input.snippet?.source ? open : {};
    const marks = first ? ranges : (highlights ?? (highlight ? [highlight] : []));
    const folds =
      input.foldedRanges !== undefined
        ? mergeStageFolds(input.foldedRanges)
        : input.foldUnfocused
          ? mergeRanges(marks).flatMap(({ startLine }, index, merged) => {
              const previous = merged[index - 1];
              return previous && startLine - previous.endLine > 11
                ? [{ startLine: previous.endLine + 4, endLine: startLine - 4 }]
                : [];
            })
          : input.foldUnfocused === false
            ? []
            : (foldedRanges ?? []);
    const activeFolds = folds.filter(
      ({ startLine, endLine }) =>
        (scrollToLine === undefined || scrollToLine < startLine || scrollToLine > endLine) &&
        !marks.some((mark) => mark.startLine <= endLine && mark.endLine >= startLine),
    );
    const restoreHighlight = foldChange && first === undefined;
    const revealLine =
      scrollToLine ?? (restoreHighlight || input.revealAlignment ? marks[0]?.startLine : undefined);
    const shownTitle = input.title ?? title;
    return Result.succeed({
      id,
      kind,
      path: shown,
      ...(input.snippet ? { snippet: input.snippet } : {}),
      ...(activeFolds.length ? { foldedRanges: activeFolds } : {}),
      ...(first === undefined
        ? {
            ...(highlight === undefined ? {} : { highlight }),
            ...(highlights === undefined ? {} : { highlights }),
          }
        : {
            highlight: { ...first, ...(label === undefined ? {} : { label }) },
            ...(ranges.length === 1 ? {} : { highlights: ranges }),
          }),
      ...((dimOthers ?? dimmed) && marks.length > 0 ? { dimOthers: true } : {}),
      ...(revealLine === undefined
        ? reveal
          ? { reveal }
          : {}
        : {
            reveal: {
              line: revealLine,
              alignment: input.revealAlignment ?? "upper",
              requestId: stage.revision + 1,
            },
          }),
      ...(shownTitle === undefined ? {} : { title: shownTitle }),
    });
  };

  const show: StageService["Service"]["show"] = Effect.fn("StageService.show")(
    function* (threadId, input) {
      const { root, fromRoot } = yield* openThread(threadId);
      const filePath =
        "path" in input && input.path !== undefined ? yield* fromRoot(input.path) : undefined;
      if (input.kind === "html") yield* requireOwnPage(threadId, input.artifactId);
      const existing =
        input.kind === "file" && filePath?.startsWith(".t3-snippets/")
          ? findItem(current(threadId), stageItemId({ kind: "file", path: filePath }))
          : undefined;
      if (input.kind === "file" && !input.snippet && existing?.kind === "file" && existing.snippet)
        input = { ...input, snippet: existing.snippet, title: existing.title };
      const quoted = input.kind === "file" ? requestedMarks(input).filter(isQuoteRequest) : [];
      const quotes =
        quoted.length === 0 || filePath === undefined
          ? []
          : yield* quotedMarks(
              threadId,
              yield* root,
              filePath,
              quoted,
              input.kind === "file" ? input.snippet?.source : undefined,
            );
      return yield* commit(
        threadId,
        (before) => {
          const stage = { ...before, ...arrange(before, { itemId: input.focusedItemId }) };
          return Result.map(describedItem(stage, input, filePath, quotes), (item) =>
            showItem(stage, item, input),
          );
        },
        {
          ...input,
          highlights:
            input.kind === "diagram"
              ? input.highlightNodes !== undefined
              : input.kind === "file" && requestedMarks(input).length > 0,
        },
      );
    },
  );

  const requestWindow = (
    stage: StageSnapshot,
    { detailsVisible, composerVisible, captions }: StageWindowControls,
  ): Pick<StageSnapshot, "windowRequest" | "detailsRequest"> | undefined => {
    if (detailsVisible === undefined && composerVisible === undefined && captions === undefined)
      return {};
    const target = targetWindow(stage.threadId);
    const window = target?.window;
    if (
      !window ||
      (detailsVisible !== undefined && window.detailsVisible === undefined) ||
      (composerVisible !== undefined && window.composerVisible === undefined) ||
      (captions !== undefined && window.captions === undefined)
    )
      return;
    const revision = stage.revision + 1;
    const { windowId } = window;
    if (!windowId)
      return detailsVisible === undefined || composerVisible !== undefined || captions !== undefined
        ? undefined
        : { windowRequest: undefined, detailsRequest: { visible: detailsVisible, revision } };

    const previous = stage.windowRequest;
    return {
      detailsRequest: undefined,
      windowRequest: {
        ...(previous?.windowId === windowId && previous),
        windowId,
        revision,
        ...(detailsVisible !== undefined && {
          detailsVisible: { value: detailsVisible, revision },
        }),
        ...(composerVisible !== undefined && {
          composerVisible: { value: composerVisible, revision },
        }),
        ...(captions !== undefined && { captions: { value: captions, revision } }),
      },
    };
  };

  const setLayout: StageService["Service"]["setLayout"] = Effect.fn("StageService.setLayout")(
    function* (threadId, input) {
      yield* openThread(threadId);
      return yield* commit(
        threadId,
        (stage, requestedAt) => {
          const { panes } = stage;
          const { activePane, itemId, scalePane, swapPanes, sidebarVisible } = input;
          // A phone that closed its sheet alone opens it for a change, and shows both layouts the same.
          const layout =
            input.layout === stage.layout && shownNow(threadId).isHiddenOnCall
              ? stage.layout === "split"
                ? "stage"
                : "split"
              : input.layout;
          const controls = requestWindow(stage, input);
          if (!controls)
            return Result.fail(
              new StageTargetError({ threadId, target: "window", openPanes: panes.length }),
            );
          const visible = sidebarVisible ?? input.sidebarRequest?.visible;
          const request = { ...input.sidebarRequest, revision: stage.revision + 1, requestedAt };
          const sidebar =
            visible !== undefined
              ? { sidebarRequest: { ...request, visible }, sidebarControls: undefined }
              : input.sidebarRequest
                ? { sidebarRequest: undefined, sidebarControls: request }
                : {};
          const missing =
            Math.max(activePane ?? 0, scalePane ?? 0) > panes.length
              ? "pane"
              : itemId !== undefined &&
                  !panes.some(({ items }) => items.some(({ id }) => id === itemId))
                ? "item"
                : swapPanes !== undefined &&
                    (swapPanes[0] === swapPanes[1] || Math.max(...swapPanes) > panes.length)
                  ? "swap"
                  : layout === "stage" && panes.length === 0
                    ? "screen"
                    : undefined;
          return missing === undefined
            ? Result.succeed({
                ...controls,
                ...arrange(
                  { ...stage, ...sidebar },
                  {
                    ...input,
                    layout,
                    chatWidthPct:
                      input.chatWidthPct === undefined
                        ? undefined
                        : Math.min(
                            STAGE_CHAT_WIDTH_PCT.max,
                            Math.max(STAGE_CHAT_WIDTH_PCT.min, input.chatWidthPct),
                          ),
                  },
                ),
              })
            : Result.fail(
                new StageTargetError({ threadId, target: missing, openPanes: panes.length }),
              );
        },
        // A new revision makes clients drop what the user is dragging right now.
        { ...input, skipUnchanged: true },
      );
    },
  );

  const close: StageService["Service"]["close"] = Effect.fn("StageService.close")(
    function* (threadId, input) {
      const { fromRoot } = yield* openThread(threadId);
      if ("all" in input)
        return yield* commit(threadId, (stage) => Result.succeed(closeAll(stage)), input);
      const target =
        "paneIndex" in input
          ? ({ type: "pane", paneIndex: input.paneIndex } as const)
          : ({ type: "path", path: yield* fromRoot(input.path) } as const);
      return yield* commit(
        threadId,
        (stage) => {
          const { panes } = stage;
          const open =
            target.type === "pane"
              ? target.paneIndex <= panes.length
              : panes.some(({ items }) =>
                  items.some((item) => "path" in item && item.path === target.path),
                );
          if (!open)
            return Result.fail(
              new StageTargetError({ threadId, target: target.type, openPanes: panes.length }),
            );
          return Result.succeed(
            target.type === "pane"
              ? closePane(stage, target.paneIndex)
              : closePath(stage, target.path),
          );
        },
        input,
      );
    },
  );

  const highlight: StageService["Service"]["highlight"] = Effect.fn("StageService.highlight")(
    function* (threadId, highlights, options) {
      yield* openThread(threadId);
      return yield* commit(threadId, (stage) => Result.succeed(highlightItems(stage, highlights)), {
        ...options,
        skipUnchanged: true,
      });
    },
  );

  /** Clients name items too, but only the server's ids can match the ones agents open. */
  const checkedPane = Effect.fnUntraced(function* (
    threadId: ThreadId,
    fromRoot: Effect.Success<ReturnType<typeof openThread>>["fromRoot"],
    pane: StagePane,
  ) {
    const ids = new Map<string, string>();
    const items = yield* Effect.forEach(
      pane.items,
      Effect.fnUntraced(function* (item) {
        if (item.kind === "html") yield* requireOwnPage(threadId, item.artifactId);
        const named: StageItem =
          "path" in item && item.path !== undefined
            ? { ...item, path: yield* fromRoot(item.path) }
            : item;
        const id = stageItemId(named);
        ids.set(item.id, id);
        // Old clients drop unknown fields when they rearrange tabs.
        if (named.kind === "file" && !named.snippet && named.path.startsWith(".t3-snippets/")) {
          const open = findItem(current(threadId), id);
          if (open?.kind === "file" && open.snippet)
            return { ...named, id, snippet: open.snippet, title: open.title };
        }
        return named.kind === "file" && named.foldedRanges
          ? { ...named, id, foldedRanges: mergeStageFolds(named.foldedRanges) }
          : { ...named, id };
      }),
    );
    const activeItemId = pane.activeItemId === null ? null : (ids.get(pane.activeItemId) ?? null);
    return { ...pane, items, activeItemId };
  });

  const syncFromClient: StageService["Service"]["syncFromClient"] = Effect.fn(
    "StageService.syncFromClient",
  )(function* (
    threadId,
    {
      baseRevision,
      panes,
      selection,
      viewport,
      sidebarVisible,
      sidebar,
      window,
      onCall,
      ...arranged
    },
    client,
  ) {
    const { fromRoot } = yield* openThread(threadId);
    const snapshot = current(threadId);
    const { panes: open, revision: latest } = snapshot;
    const measurement = measurements.get(threadId);
    if (baseRevision !== undefined && baseRevision <= latest) {
      const take = (report: StageClientReport): StageClientReport => {
        if (
          (sidebarVisible !== undefined || sidebar !== undefined) &&
          baseRevision >= (stageSidebarRequest(snapshot)?.revision ?? 0)
        )
          report.sidebar = {
            visible: sidebarVisible ?? report.sidebar?.visible,
            sidebar,
            revision: baseRevision,
          };
        if (window !== undefined && baseRevision >= (report.window?.revision ?? 0))
          report.window = { ...window, revision: baseRevision };
        if (measurement && viewport !== undefined && baseRevision >= measurement.revision)
          report.viewport = {
            revision: baseRevision,
            measured: {
              ...viewport,
              // A pane can have a tab in front that only this client has, such as a terminal.
              panes: viewport.panes.filter(({ paneIndex, itemId }) =>
                open.some((pane) => pane.paneIndex === paneIndex && pane.activeItemId === itemId),
              ),
            },
          };
        return report;
      };
      reports.set(threadId, take(reports.get(threadId) ?? {}));
      const clients = viewers.get(threadId);
      if (client !== undefined && onCall !== undefined && clients?.has(client)) {
        const report = clients.get(client)!;
        if (onCall && !report.onCall) clients.delete(client);
        report.onCall = onCall;
        if (!window) delete report.window;
        clients.set(client, take(report));
      }
      if (measurement?.ready && !stageViewportPending(snapshot, measuredNow(threadId))) {
        Deferred.doneUnsafe(measurement.ready, Effect.void);
        delete measurement.ready;
      }
    }
    if (selection === undefined && panes === undefined && Object.keys(arranged).length === 0)
      return current(threadId);
    // An arrangement that will not be taken is not checked either: what it names may be gone, and
    // that must not cost the user their selection. `commit` compares again, in case it changes now.
    const arrangement =
      baseRevision === current(threadId).revision
        ? {
            ...arranged,
            panes:
              panes === undefined
                ? undefined
                : yield* Effect.forEach(panes, (pane) => checkedPane(threadId, fromRoot, pane)),
          }
        : undefined;
    const selected =
      selection == null ? selection : { ...selection, path: yield* fromRoot(selection.path) };
    return yield* commit(
      threadId,
      (stage) =>
        Result.succeed(
          syncState(
            stage,
            { ...arrangement, selection: selected },
            arrangement === undefined || baseRevision !== stage.revision,
          ),
        ),
      { skipUnchanged: true, byHand: true },
    );
  });

  const userChanges: StageService["Service"]["userChanges"] = (threadId) =>
    Stream.fromPubSub(changesByHand).pipe(Stream.filter((next) => next.threadId === threadId));

  const userRevision: StageService["Service"]["userRevision"] = (threadId) =>
    Effect.sync(() => userRevisions.get(threadId) ?? 0);

  const viewport: StageService["Service"]["viewport"] = Effect.fn("StageService.viewport")(
    function* (threadId, observation) {
      const snapshot = current(threadId);
      const measurement = measurements.get(threadId);
      if (!measurement || snapshot.layout === "chat" || snapshot.panes.length === 0) return null;
      if (observation && observation.revision < measurement.revision) return null;
      // The mobile app, which alone draws code at a size of its own, never measures.
      if (shownNow(threadId).isHiddenOnCall || callReportOf(threadId)?.window?.scalesCode === false)
        return null;
      if (
        observation?.wait &&
        stageViewportPending(snapshot, measuredNow(threadId)) &&
        actions.hasWorkspaceViewer(threadId)
      ) {
        measurement.ready ??= Deferred.makeUnsafe();
        yield* Deferred.await(measurement.ready).pipe(Effect.timeoutOption("1500 millis"));
      }
      // A newer arrangement also releases waiters, but its report belongs to a different snapshot.
      return measurements.get(threadId) === measurement ? (measuredNow(threadId) ?? null) : null;
    },
  );

  const sidebarVisible: StageService["Service"]["sidebarVisible"] = Effect.fn(
    "StageService.sidebarVisible",
  )(function* (threadId) {
    return yield* Effect.sync(() => {
      const sidebarRequest = stageSidebarRequest(current(threadId));
      const reported = reportOf(threadId)?.sidebar;
      return reported !== undefined && reported.revision >= (sidebarRequest?.revision ?? 0)
        ? reported.visible
        : (sidebarRequest?.visible ?? reported?.visible);
    });
  });

  const sidebar: StageService["Service"]["sidebar"] = Effect.fn("StageService.sidebar")(
    (threadId) =>
      Effect.sync(() => {
        const reported = reportOf(threadId)?.sidebar;
        return reported &&
          reported.revision >= (stageSidebarRequest(current(threadId))?.revision ?? 0)
          ? reported.sidebar
          : undefined;
      }),
  );

  const shownNow = (threadId: ThreadId): StageShown => {
    const stage = current(threadId);
    const { layout } = stage;
    const call = callReportOf(threadId);
    const report = call ?? reports.get(threadId);
    const {
      sheet,
      scalesCode,
      revision = 0,
    } = report?.window ?? { sheet: "none" as const, scalesCode: true };
    const closed = sheet === "closed" && revision >= (measurements.get(threadId)?.opened ?? 0);
    return {
      layout: sheet === "none" || layout === "chat" ? layout : closed ? "chat" : "stage",
      isHiddenOnCall: call !== undefined && closed && layout !== "chat" && stage.panes.length > 0,
      sheet: sheet !== "none",
      scalesCode,
      viewport: measuredIn(threadId, report),
      detailsVisible: controlsOf(stage, call).detailsVisible,
    };
  };

  const shown: StageService["Service"]["shown"] = Effect.fn("StageService.shown")((threadId) =>
    Effect.sync(() => shownNow(threadId)),
  );

  const formatPromptContext: StageService["Service"]["formatPromptContext"] = Effect.fn(
    "StageService.formatPromptContext",
  )(function* (threadId) {
    return yield* Effect.sync(() => {
      const stage = current(threadId);
      const { isHiddenOnCall, sheet } = shownNow(threadId);
      if (stage.panes.length === 0 || stage.layout === "chat" || isHiddenOnCall) return null;
      const place = sheet
        ? "over the chat, on a screen too narrow for both"
        : stage.layout === "split"
          ? "beside the chat"
          : "over the chat";
      return [
        `The Stage is open ${place}${stage.rows && stage.rows > 1 && stage.panes.length > 1 ? `, its panes in ${stage.rows === 2 ? "two" : stage.rows} rows` : ""}. t3_stage_read has its latest state.`,
        ...describeStage(stage, measuredNow(threadId)),
      ].join("\n");
    });
  });

  return StageService.of({
    actions,
    get,
    history,
    subscribe,
    show,
    previewHighlights,
    setLayout,
    close,
    highlight,
    syncFromClient,
    userChanges,
    userRevision,
    viewport,
    sidebarVisible,
    windowControls,
    sidebar,
    shown,
    formatPromptContext,
  });
});

export const layer = Layer.effect(StageService, make).pipe(
  Layer.provide(
    // By memoization, the owners that html_render records its pages with.
    Layer.mergeAll(ProjectStore.layer, WorkspacePaths.layer, HtmlRenderOwners.layer),
  ),
);
