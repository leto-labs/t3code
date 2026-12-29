import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  STAGE_MAX_PANES,
  stageRatios,
  stageTracks,
  stepStageScale,
  type StageItem,
  type StageLineRange,
  type StagePane,
  type StagePaneIndex,
  type StageSnapshot,
} from "@t3tools/contracts/stage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as StageService from "../stage/StageService.ts";
import { describeStage, describeStageItem } from "../stage/stageState.ts";

const DECISIONS_URL = "https://api.openai.com/v1/decisions";
const DECISIONS_MODEL = "gpt-6-luna";
/** The user is waiting on a call, and the agent can do all of this too. */
const DECISION_TIMEOUT = "1500 millis";
const MIN_ACTION_CONFIDENCE = 0.7;
/** For what the user takes back with a word or a tap, so doing it wrongly costs less than waiting. */
const UNDOABLE_CONFIDENCE = 0.5;
/** Well below even odds: an agent that was not needed costs less than work that never ran. */
const AGENT_PROBABILITY = 0.25;
/** Two answers take under a kilobyte. */
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_ITEM_CHOICES = 8;

/** Logs name only its reason and status: a cause can hold the request, its key and its answer. */
class LiveVoiceDecisionError extends Schema.TaggedError<LiveVoiceDecisionError>()(
  "LiveVoiceDecisionError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["settings", "key", "timeout", "request", "status", "answer"]),
    status: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "OpenAI did not decide on a spoken request.";
  }
}

type LiveVoiceDecision = { readonly needsAgent: boolean } & (
  | {
      readonly kind: "stage";
      readonly apply: Effect.Effect<number | undefined, StageService.StageError>;
      readonly confirmation: string;
    }
  | { readonly kind: "switch_thread" | "switch_model" }
);

export interface DecisionDetails {
  readonly decisionsEnabled: boolean;
  readonly decisionsStatus: "ok" | "timeout" | "error" | "skipped" | "disabled";
  readonly decisionsLatencyMs: number | null;
  readonly selectedAction: string | null;
  readonly actionConfidence: number | null;
  readonly needsAgentProbability: number | null;
  readonly skipReason: string | null;
}

interface DecisionResult {
  readonly details: DecisionDetails;
  readonly decision: LiveVoiceDecision | null;
}

export class LiveVoiceDecisions extends Context.Service<
  LiveVoiceDecisions,
  {
    readonly decide: (threadId: ThreadId, request: string) => Effect.Effect<DecisionResult>;
  }
>()("t3/voice/LiveVoiceDecisions") {}

function fallback(
  status: Exclude<DecisionDetails["decisionsStatus"], "ok">,
  skipReason: string,
  latency: number | null = null,
): DecisionResult {
  return {
    decision: null,
    details: {
      decisionsEnabled: status !== "disabled",
      decisionsStatus: status,
      decisionsLatencyMs: latency,
      selectedAction: null,
      actionConfidence: null,
      needsAgentProbability: null,
      skipReason,
    },
  };
}

interface StageChoice {
  readonly value: string;
  readonly description: string;
  readonly confirmation: string;
  /** How sure Decisions has to be of it. `MIN_ACTION_CONFIDENCE` without it. */
  readonly minConfidence?: number;
  readonly apply: Effect.Effect<StageSnapshot, StageService.StageError>;
}

const SWITCH_THREAD = {
  value: "switch_thread",
  description:
    "Move this live call to another thread or project, or back to one. Never about showing the chat",
  minConfidence: MIN_ACTION_CONFIDENCE,
} as const;

const SWITCH_MODEL = {
  value: "switch_model",
  description:
    "Switch this thread to a different AI model, reasoning effort, or speed (such as Opus, Sonnet, Sol, Astra, Codex, Gemini, or Inkling). Never a question about models, a code/data model edit, a task like reviewing with a model, or moving to another thread.",
  minConfidence: 0.7,
} as const;

const CALL_CHOICES = [SWITCH_THREAD, SWITCH_MODEL] as const;

const ROW_LAYOUTS = [
  { rows: 1, value: "layout_one_row", label: "one row" },
  { rows: 2, value: "layout_two_rows", label: "two rows" },
  { rows: 3, value: "layout_three_rows", label: "three rows" },
  { rows: 4, value: "layout_four_rows", label: "four rows" },
] as const;

export const itemName = (item: StageItem): string => {
  switch (item.kind) {
    case "file":
      return item.title ?? item.path.split("/").at(-1) ?? item.path;
    case "diff":
      return item.path === undefined
        ? "the diff"
        : `the diff of ${item.path.split("/").at(-1) ?? item.path}`;
    case "html":
      return item.title ?? "the page";
    case "diagram":
      return item.title ?? "the diagram";
  }
};

/** At the start of what the call says and the thread shows. A file name stays as it is. */
const asStart = (name: string): string => name.replace(/^the /u, "The ");

/** One arrangement of the panes for another, decided on what the Stage shows now. */
const rearrange = (
  stage: StageService.StageService["Service"],
  { threadId, revision, layout }: StageSnapshot,
  activePane: StagePaneIndex,
  panes: ReadonlyArray<StagePane>,
  isTaken: (next: StageSnapshot) => boolean,
): StageChoice["apply"] =>
  stage
    .syncFromClient(threadId, {
      baseRevision: revision,
      layout: layout === "chat" ? "split" : layout,
      activePane,
      panes,
    })
    .pipe(
      // An arrangement made on an older revision is not taken, and that is no error to a client.
      Effect.filterOrFail(
        isTaken,
        (next) =>
          new StageService.StageChangedError({
            threadId,
            expectedRevision: revision,
            revision: next.revision,
          }),
      ),
    );

/** Moves a tab nobody sees now into a pane of its own, with all it has marked. */
const splitPane = (
  stage: StageService.StageService["Service"],
  shown: StageSnapshot,
): StageChoice | undefined => {
  const { activePane, panes } = shown;
  const hasMore = ({ items }: StagePane) => items.length >= 2;
  const source =
    panes.find((pane) => pane.paneIndex === activePane && hasMore(pane)) ?? panes.find(hasMore);
  const item = source?.items.findLast(({ id }) => id !== source.activeItemId);
  if (source === undefined || item === undefined || panes.length === STAGE_MAX_PANES)
    return undefined;
  const paneIndex = (panes.length + 1) as StagePaneIndex;
  return {
    value: "split_stage_pane",
    description: `Split the Stage itself: open another Stage pane, with ${describeStageItem(item)} from a background tab`,
    confirmation: `${asStart(itemName(item))} is in view too now.`,
    apply: rearrange(
      stage,
      shown,
      paneIndex,
      [
        ...panes.map((pane) =>
          pane === source ? { ...pane, items: pane.items.filter((open) => open !== item) } : pane,
        ),
        { paneIndex, activeItemId: item.id, items: [item] },
      ],
      (next) => next.panes[paneIndex - 1]?.activeItemId === item.id,
    ),
  };
};

/** What the user's screen shows, as far as a client has reported it. */
interface Screen extends StageService.StageShown {
  readonly sidebarVisible: boolean | undefined;
  /** Whether the user would see the sidebar come or go. */
  readonly sidebarMoves: boolean;
  /** The lines of the focused file. */
  readonly visibleLines: StageLineRange | undefined;
}

const KIND = {
  file: "the file",
  diff: "the diff",
  html: "the page",
  diagram: "the diagram",
} as const;

/**
 * What the request may choose. Each changes what the user sees on this screen, because a model that
 * is offered what is already so picks it, and the call then says that it happened. And no two of
 * them end in the same: the model would divide its confidence between them, and neither gets enough.
 */
const viewportChoices = (
  stage: StageService.StageService["Service"],
  shown: StageSnapshot,
  screen: Screen,
): ReadonlyArray<StageChoice> => {
  const { threadId, activePane, panes, revision, layout, chatWidthPct } = shown;
  const { scale = 1 } = shown;
  // "The focused pane" means the one the user saw when they spoke.
  const seen = { expectedRevision: revision };
  // Without anything open there is nothing to arrange. The agent can find something to show.
  const isOpen = panes.length > 0;
  const inView = isOpen && screen.layout !== "chat";
  const focusedPane = panes.find(({ paneIndex }) => paneIndex === activePane);
  const focused = focusedPane?.items.find(({ id }) => id === focusedPane.activeItemId);
  const it = focused === undefined ? "the Stage" : KIND[focused.kind];
  // The user never hears of a Stage or its panes: those are words of ours.
  const only = panes.length === 1 && focused !== undefined ? KIND[focused.kind] : undefined;
  const file = inView && focused?.kind === "file" ? focused : undefined;

  const tabs = focusedPane?.items.length ?? 0;
  const openItems = panes.reduce((count, { items }) => count + items.length, 0);
  const all = openItems >= 2 ? `the Stage with ${it}` : it;
  const kept = `Keeps ${openItems >= 2 ? "everything on it" : "it"} open, out of view`;
  const layouts: ReadonlyArray<StageChoice | false> = [
    !inView && {
      value: "stage_show",
      description: `Show ${all}: open the hidden Stage panel again`,
      confirmation: only === undefined ? "It's all back." : `${asStart(only)} is back.`,
      minConfidence: UNDOABLE_CONFIDENCE,
      // A phone that closed its sheet alone opens it for a change, and shows both layouts the same.
      apply: stage.setLayout(threadId, { layout: layout === "split" ? "stage" : "split", ...seen }),
    },
    !screen.sheet &&
      screen.layout !== "stage" && {
        value: "layout_stage",
        description: `Full screen: make ${all} fill the window, and hide the chat`,
        confirmation:
          only === undefined ? "The chat is hidden." : `${asStart(only)} fills the screen now.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: stage.setLayout(threadId, { layout: "stage", ...seen }),
      },
    !screen.sheet &&
      screen.layout === "stage" && {
        value: "layout_split",
        description: `Show the chat pane again, beside ${all}`,
        confirmation:
          only === undefined ? "The chat is back." : `The chat is back, beside ${only}.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: stage.setLayout(threadId, { layout: "split", ...seen }),
      },
    !screen.sheet &&
      inView &&
      chatWidthPct !== 50 &&
      // Without a width that someone has set, the client picks one.
      !(screen.layout === "split" && screen.viewport?.chatWidthPct === 50) && {
        value: "layout_split_half",
        description: "Half and half: the chat and the Stage each get half of the screen, 50/50",
        confirmation:
          only === undefined
            ? "The chat has half of the screen now."
            : `The chat and ${only} have half of the screen each now.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: stage.setLayout(threadId, { layout: "split", chatWidthPct: 50, ...seen }),
      },
    inView && {
      value: "layout_chat",
      description: screen.sheet
        ? `Hide ${all} and show the chat pane behind it. ${kept}`
        : `Hide ${all} and leave only the chat. ${kept}`,
      confirmation: screen.sheet
        ? "Here's the chat."
        : only === undefined
          ? "Only the chat is in view now."
          : `${asStart(only)} is hidden.`,
      minConfidence: UNDOABLE_CONFIDENCE,
      apply: stage.setLayout(threadId, { layout: "chat", ...seen }),
    },
  ];

  const closing: ReadonlyArray<StageChoice | false> = [
    focusedPane !== undefined &&
      focused !== undefined &&
      tabs >= 2 && {
        value: "close_tab",
        description: `Close only ${it} in view: remove it from the Stage, and leave the other tabs`,
        confirmation: `Closed ${itemName(focused)}.`,
        apply: rearrange(
          stage,
          shown,
          activePane,
          panes.map((pane) =>
            pane === focusedPane
              ? { ...pane, items: pane.items.filter((item) => item !== focused) }
              : pane,
          ),
          (next) => !next.panes.some(({ items }) => items.some(({ id }) => id === focused.id)),
        ),
      },
    focused !== undefined &&
      tabs === 1 && {
        value: "close_active_pane",
        description: `Close ${it}: remove it from the Stage`,
        confirmation: `Closed ${itemName(focused)}.`,
        apply: stage.close(threadId, { paneIndex: activePane, ...seen }),
      },
    !screen.sheet &&
      panes.length >= 2 &&
      tabs >= 2 && {
        value: "close_active_pane",
        description: `Close the whole focused pane: remove all ${tabs} of its tabs from the Stage`,
        confirmation: `${tabs === 2 ? "Both" : `Those ${tabs}`} tabs are closed.`,
        apply: stage.close(threadId, { paneIndex: activePane, ...seen }),
      },
    openItems >= 2 && {
      value: "close_all_panes",
      description: `Close everything: remove all ${openItems} items from the Stage`,
      confirmation: openItems === 2 ? "Both are closed." : `All ${openItems} are closed.`,
      apply: stage.close(threadId, { all: true, ...seen }),
    },
  ];

  const larger = stepStageScale(scale, "in");
  const smaller = stepStageScale(scale, "out");
  const zooms = file !== undefined ? screen.scalesCode : inView && focused?.kind === "diagram";
  const [size, sized] = file ? ["the code text", "The text"] : ["the diagram", "The diagram"];
  const normal = (next: number) => (next === 1 ? ", back to its normal size" : "");
  const zoomTo = (next: number) => stage.setLayout(threadId, { scale: next, ...seen });
  const zooming: ReadonlyArray<StageChoice | false> = [
    zooms &&
      larger !== scale && {
        value: "stage_scale_up",
        description: `Zoom in: make ${size} bigger${normal(larger)}`,
        confirmation: `${sized} is larger.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: zoomTo(larger),
      },
    zooms &&
      smaller !== scale && {
        value: "stage_scale_down",
        description: `Zoom out: make ${size} smaller${normal(smaller)}`,
        confirmation: `${sized} is smaller.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: zoomTo(smaller),
      },
    zooms &&
      ![scale, larger, smaller].includes(1) && {
        value: "stage_scale_reset",
        description: "Back to normal size: reset the zoom to 100 percent",
        confirmation: `${sized} is at its normal size.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: zoomTo(1),
      },
  ];

  const tracks = stageTracks(panes.length, shown.rows);
  const isEven = (count: number, ratios: readonly number[] | undefined) =>
    stageRatios(count, ratios).every((ratio) => Math.abs(ratio * count - 1) < 0.01);
  const grid: ReadonlyArray<StageChoice | false> =
    screen.sheet || !inView
      ? []
      : [
          ...ROW_LAYOUTS.filter(
            ({ rows }) =>
              rows !== tracks.rows &&
              rows <= panes.length &&
              stageTracks(panes.length, rows).rows === rows,
          ).map(({ rows, value, label }) => ({
            value,
            description: `Arrange the Stage panes in ${label}`,
            confirmation: `They're in ${label} now.`,
            minConfidence: UNDOABLE_CONFIDENCE,
            apply: stage.setLayout(threadId, { rows, ...seen }),
          })),
          splitPane(stage, shown) ?? false,
          !(isEven(tracks.columns, shown.columnRatios) && isEven(tracks.rows, shown.rowRatios)) && {
            value: "equalize_panes",
            description: "Balance the open Stage panes so they have equal widths and heights",
            confirmation: "They're all the same size now.",
            apply: stage.setLayout(threadId, { equalize: true, ...seen }),
          },
        ];

  const { visibleLines } = screen;
  const scrollTo = (
    value: string,
    description: string,
    path: string,
    target: { readonly scrollToLine: number; readonly revealAlignment: "top" | "bottom" },
  ) => ({
    value,
    description,
    confirmation: "Scrolled.",
    minConfidence: UNDOABLE_CONFIDENCE,
    apply: stage.show(threadId, { kind: "file", path, ...target, ...seen }),
  });
  const reading: ReadonlyArray<StageChoice | false> =
    file === undefined
      ? []
      : [
          file.foldedRanges !== undefined &&
            file.foldedRanges.length > 0 && {
              value: "clear_folds",
              description: "Unfold all lines in the focused Stage file",
              confirmation: "All the lines are showing now.",
              apply: stage.show(threadId, {
                kind: "file",
                path: file.path,
                pane: activePane,
                foldedRanges: [],
                ...seen,
              }),
            },
          // One screen at a time, with the last line in view as the first of the next.
          visibleLines !== undefined &&
            scrollTo("stage_scroll_down", "Scroll the focused Stage file down", file.path, {
              scrollToLine: visibleLines.endLine,
              revealAlignment: "top",
            }),
          visibleLines !== undefined &&
            visibleLines.startLine > 1 &&
            scrollTo("stage_scroll_up", "Scroll the focused Stage file up", file.path, {
              scrollToLine: visibleLines.startLine,
              revealAlignment: "bottom",
            }),
        ];

  const showItem = (value: string, item: StageItem, where: string) => ({
    value,
    description: `Switch to ${describeStageItem(item)}${where}`,
    confirmation: `Showing ${itemName(item)}.`,
    minConfidence: UNDOABLE_CONFIDENCE,
    apply: stage.setLayout(threadId, { itemId: item.id, ...seen }),
  });
  const others = panes.flatMap(({ paneIndex, activeItemId, items }) =>
    items
      .filter((item) => item !== focused)
      .map((item) => ({ item, paneIndex, isPane: item.id === activeItemId && !screen.sheet })),
  );
  const choices: ReadonlyArray<StageChoice | false> = [
    ...(isOpen ? layouts : []),
    ...(inView ? closing : []),
    ...zooming,
    ...([true, false] as const).map(
      (visible) =>
        screen.sidebarMoves &&
        visible !== screen.sidebarVisible && {
          value: visible ? "sidebar_show" : "sidebar_hide",
          description: visible ? "Show the thread-list sidebar" : "Hide the thread-list sidebar",
          confirmation: visible ? "The sidebar is open." : "The sidebar is hidden.",
          minConfidence: UNDOABLE_CONFIDENCE,
          apply: stage.setLayout(threadId, { sidebarRequest: { visible }, ...seen }),
        },
    ),
    ...grid,
    ...reading,
    !panes.some(({ items }) => items.some(({ id }) => id === "diff")) && {
      value: "open_diff",
      description: "Open the git diff view",
      confirmation: "The diff is open.",
      minConfidence: UNDOABLE_CONFIDENCE,
      apply: stage.show(threadId, { kind: "diff", ...seen }),
    },
    ...others
      .filter(({ isPane }) => isPane)
      .map(({ item, paneIndex }) =>
        showItem(`focus_pane_${paneIndex}`, item, `, in pane ${paneIndex}`),
      ),
    ...others
      .filter(({ isPane }) => !isPane)
      .slice(0, MAX_ITEM_CHOICES)
      .map(({ item }) => showItem(`focus_item:${item.id}`, item, ", another open tab")),
  ];
  return choices.filter((choice) => choice !== false);
};

/** What is in view, in words for a model. */
const describeScreen = ({ panes }: StageSnapshot, { layout, sheet }: Screen) =>
  layout === "chat"
    ? `only the chat is in view${panes.length > 0 ? "; the Stage is minimized (the open items below are ready to show again)" : ""}`
    : sheet
      ? "the Stage covers the chat, on a screen too narrow for both"
      : layout === "split"
        ? "chat and stage side by side"
        : "only the stage is in view, and the chat is hidden";

const decisionRequest = (
  stage: StageSnapshot,
  screen: Screen,
  choices: ReadonlyArray<StageChoice>,
  request: string,
) => ({
  model: DECISIONS_MODEL,
  input: [
    `Layout: ${describeScreen(stage, screen)}.`,
    ...(stage.panes.length === 0 ? ["Nothing is open on the stage."] : describeStage(stage)),
    `The user said: ${JSON.stringify(request)}`,
  ].join("\n"),
  questions: [
    {
      type: "choice",
      name: "viewport_action",
      instructions:
        "Which one Stage, sidebar, or live-call action does the user ask for? The Stage shows code, diffs, pages, and diagrams. Only choose switch_thread for a request to move the call to another thread or project, and never a layout for one. An action that is already in effect is not listed. Choose none for unlisted actions or files that are not open.",
      choices: [
        { value: "none", description: "No listed action" },
        ...choices.map(({ value, description }) => ({ value, description })),
        ...CALL_CHOICES.map(({ value, description }) => ({ value, description })),
      ],
    },
    {
      type: "predicate",
      name: "needs_coding_agent",
      instructions:
        // Names the actions: each question is answered without the other.
        "Does the user ask for any work beyond just zooming, scrolling, hiding, showing, closing, resizing, or switching panes, opening the diff, switching the model, or moving the call to another thread, such as adding, renaming, removing, or highlighting diagram nodes, opening a file, explaining, summarizing, editing code, running commands, or answering a question?",
    },
  ],
});

const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const DecisionResponse = Schema.Struct({ answers: Schema.Array(Schema.Unknown) });
const decodeResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(DecisionResponse));
const isNamed = Schema.is(Schema.Struct({ name: Schema.String }));
const isActionAnswer = Schema.is(
  Schema.Struct({
    type: Schema.Literal("choice"),
    name: Schema.Literal("viewport_action"),
    choice: Schema.String,
    confidence: Probability,
  }),
);
const isAgentAnswer = Schema.is(
  Schema.Struct({
    type: Schema.Literal("predicate"),
    name: Schema.Literal("needs_coding_agent"),
    probability: Probability,
  }),
);

/** Two answers to one question say nothing. */
const hasRepeatedName = (answers: ReadonlyArray<unknown>) => {
  const names = answers.flatMap((answer) => (isNamed(answer) ? [answer.name] : []));
  return new Set(names).size < names.length;
};

class AnswerTooLongError extends Schema.TaggedError<AnswerTooLongError>()("AnswerTooLongError", {
  limit: Schema.Int,
}) {
  override get message(): string {
    return `The answer is over ${this.limit} bytes.`;
  }
}

/** The body, read only as far as an answer can be long, whatever length the response gives. */
const readAnswer = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > MAX_ANSWER_BYTES)
        return Effect.fail(new AnswerTooLongError({ limit: MAX_ANSWER_BYTES }));
      chunks.push(chunk);
      return Effect.void;
    }),
  );
  return new TextDecoder().decode(Buffer.concat(chunks, size));
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const speech = yield* CloudSpeech.CloudSpeech;
  const http = yield* HttpClient.HttpClient;
  const stage = yield* StageService.StageService;

  const ask = Effect.fn("LiveVoiceDecisions.ask")(function* (
    threadId: ThreadId,
    body: ReturnType<typeof decisionRequest>,
  ) {
    const key = yield* speech
      .apiKey("openai")
      .pipe(
        Effect.mapError((cause) => new LiveVoiceDecisionError({ threadId, reason: "key", cause })),
      );
    const response = yield* http
      .execute(
        HttpClientRequest.post(DECISIONS_URL).pipe(
          HttpClientRequest.bearerToken(key),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(
          (cause) => new LiveVoiceDecisionError({ threadId, reason: "request", cause }),
        ),
      );
    if (response.status < 200 || response.status >= 300)
      return yield* new LiveVoiceDecisionError({
        threadId,
        reason: "status",
        status: response.status,
      });
    const { answers } = yield* readAnswer(response).pipe(
      Effect.flatMap(decodeResponse),
      Effect.mapError((cause) => new LiveVoiceDecisionError({ threadId, reason: "answer", cause })),
    );
    if (hasRepeatedName(answers))
      return yield* new LiveVoiceDecisionError({ threadId, reason: "answer" });
    const action = answers.find(isActionAnswer);
    const agent = answers.find(isAgentAnswer);
    // Either question can be refused on its own.
    if (action === undefined || agent === undefined)
      return yield* new LiveVoiceDecisionError({ threadId, reason: "answer" });
    return { action, agent };
  });

  const decide: LiveVoiceDecisions["Service"]["decide"] = Effect.fn("LiveVoiceDecisions.decide")(
    function* (threadId, request) {
      const { cloudSpeechCredentials, liveVoiceDecisionsEnabled } =
        yield* settings.getSettings.pipe(
          Effect.mapError(
            (cause) => new LiveVoiceDecisionError({ threadId, reason: "settings", cause }),
          ),
        );
      if (!liveVoiceDecisionsEnabled) return fallback("disabled", "disabled");
      if (!cloudSpeechCredentials.openai) return fallback("skipped", "no_api_key");
      const shown = yield* stage.get(threadId);
      const focused = shown.panes.find(({ paneIndex }) => paneIndex === shown.activePane);
      const window = yield* stage.shown(threadId);
      const screen: Screen = {
        ...window,
        sidebarVisible: yield* stage.sidebarVisible(threadId),
        // A sheet covers it, and a window too narrow for one beside the chat does not say its width.
        sidebarMoves:
          !window.sheet ||
          (window.layout === "chat" && (yield* stage.sidebar(threadId)) !== undefined),
        visibleLines: window.viewport?.panes.find(
          ({ paneIndex, itemId }) =>
            paneIndex === shown.activePane && itemId === focused?.activeItemId,
        )?.visibleLines,
      };
      const choices = viewportChoices(stage, shown, screen);
      const started = yield* Clock.currentTimeMillis;
      const response = yield* ask(threadId, decisionRequest(shown, screen, choices, request)).pipe(
        Effect.timeoutOrElse({
          duration: DECISION_TIMEOUT,
          orElse: () => Effect.fail(new LiveVoiceDecisionError({ threadId, reason: "timeout" })),
        }),
        Effect.result,
      );
      const latency = (yield* Clock.currentTimeMillis) - started;
      if (response._tag === "Failure") {
        const { reason } = response.failure;
        return fallback(reason === "timeout" ? "timeout" : "error", reason, latency);
      }
      const { action, agent } = response.success;
      const chosen = choices.find(({ value }) => value === action.choice);
      const callAction = CALL_CHOICES.find(({ value }) => value === action.choice);
      // Item ids contain paths. Never forward an unrecognized upstream string to logs.
      const selectedAction = chosen?.value.startsWith("focus_item:")
        ? "focus_item"
        : (chosen?.value ?? callAction?.value ?? (action.choice === "none" ? "none" : null));
      const skipReason =
        chosen === undefined && callAction === undefined
          ? selectedAction === "none"
            ? "no_action"
            : "unknown_action"
          : action.confidence <
              (chosen?.minConfidence ?? callAction?.minConfidence ?? MIN_ACTION_CONFIDENCE)
            ? "below_threshold"
            : null;
      return {
        details: {
          decisionsEnabled: true,
          decisionsStatus: "ok" as const,
          decisionsLatencyMs: latency,
          selectedAction,
          actionConfidence: action.confidence,
          needsAgentProbability: agent.probability,
          skipReason,
        },
        decision:
          skipReason !== null
            ? null
            : chosen !== undefined
              ? {
                  kind: "stage" as const,
                  confirmation: chosen.confirmation,
                  needsAgent: agent.probability >= AGENT_PROBABILITY,
                  apply: Effect.map(chosen.apply, (applied) =>
                    applied.revision === shown.revision ? undefined : applied.revision,
                  ),
                }
              : callAction !== undefined
                ? { kind: callAction.value, needsAgent: agent.probability >= AGENT_PROBABILITY }
                : null,
      };
    },
    (effect) =>
      effect.pipe(
        Effect.catchTags({
          LiveVoiceDecisionError: ({ reason }) => Effect.succeed(fallback("error", reason)),
        }),
        Effect.catchDefect(() => Effect.succeed(fallback("error", "error"))),
      ),
  );

  return LiveVoiceDecisions.of({ decide });
});

export const layer = Layer.effect(LiveVoiceDecisions, make);
