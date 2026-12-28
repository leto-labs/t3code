import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  STAGE_MAX_PANES,
  STAGE_SCALE,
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
/** Well below even odds: an agent that was not needed costs less than work that never ran. */
const AGENT_PROBABILITY = 0.25;
/** Two answers take under a kilobyte. */
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_ITEM_CHOICES = 8;
/** One spoken step in text size. */
const SCALE_STEP = 1.25;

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
  | { readonly kind: "switch_thread" }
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
  readonly apply: Effect.Effect<StageSnapshot, StageService.StageError>;
}

const SWITCH_THREAD = {
  value: "switch_thread",
  description:
    "Move this live call to another thread or project, or back to one. Never about showing the chat",
} as const;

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

/** Moves a tab nobody sees now into a pane of its own, with all it has marked. */
const splitPane = (
  stage: StageService.StageService["Service"],
  { threadId, activePane, panes, revision, layout }: StageSnapshot,
): StageChoice | undefined => {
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
    confirmation: `${itemName(item)} has its own pane now.`,
    apply: stage
      .syncFromClient(threadId, {
        baseRevision: revision,
        layout: layout === "chat" ? "split" : layout,
        activePane: paneIndex,
        panes: [
          ...panes.map((pane) =>
            pane === source ? { ...pane, items: pane.items.filter((open) => open !== item) } : pane,
          ),
          { paneIndex, activeItemId: item.id, items: [item] },
        ],
      })
      .pipe(
        // An arrangement made on an older revision is not taken, and that is no error to a client.
        Effect.filterOrFail(
          (next) => next.panes[paneIndex - 1]?.activeItemId === item.id,
          (next) =>
            new StageService.StageChangedError({
              threadId,
              expectedRevision: revision,
              revision: next.revision,
            }),
        ),
      ),
  };
};

/** What the user's screen shows, as far as a client has reported it. */
interface Screen {
  readonly sidebarVisible: boolean | undefined;
  /** The lines of the focused file. */
  readonly visibleLines: StageLineRange | undefined;
}

/**
 * What the request may choose: only what would change something, because a model that is offered
 * what is already so picks it, and the call then says that it happened.
 */
const viewportChoices = (
  stage: StageService.StageService["Service"],
  shown: StageSnapshot,
  screen: Screen,
): ReadonlyArray<StageChoice> => {
  const { threadId, activePane, panes, revision, layout, chatWidthPct, rows: shownRows } = shown;
  const { scale = 1 } = shown;
  const isOpen = panes.length > 0;
  // "The focused pane" means the one the user saw when they spoke.
  const seen = { expectedRevision: revision };
  // An empty Stage must not cover the chat. The agent can find something to show instead.
  const whenOpen = (apply: StageChoice["apply"]): StageChoice["apply"] =>
    panes.length > 0
      ? apply
      : Effect.fail(new StageService.StageTargetError({ threadId, target: "pane", openPanes: 0 }));
  const inFocus = panes.find(({ paneIndex }) => paneIndex === activePane)?.activeItemId;
  const focusedFile = panes
    .find(({ paneIndex }) => paneIndex === activePane)
    ?.items.find((item) => item.id === inFocus && item.kind === "file");
  const items = panes
    .flatMap(({ paneIndex, items }) => items.map((item) => ({ item, paneIndex })))
    // Someone who names an item rarely means the one they are on, so it is the first left out.
    .toSorted((left, right) => Number(left.item.id === inFocus) - Number(right.item.id === inFocus))
    .slice(0, MAX_ITEM_CHOICES);
  const newPane = splitPane(stage, shown);
  const file = layout !== "chat" && focusedFile?.kind === "file" ? focusedFile : undefined;
  const scaleTo = (value: string, factor: number, description: string, confirmation: string) => {
    const next = Math.min(
      STAGE_SCALE.max,
      Math.max(STAGE_SCALE.min, Math.round(scale * factor * 100) / 100),
    );
    return file === undefined || next === scale
      ? []
      : [
          {
            value,
            description,
            confirmation,
            apply: stage.setLayout(threadId, { scale: next, ...seen }),
          },
        ];
  };
  const { visibleLines } = screen;
  const scrollTo = (
    value: string,
    description: string,
    target: { readonly scrollToLine: number; readonly revealAlignment: "top" | "bottom" },
  ) =>
    file === undefined
      ? []
      : [
          {
            value,
            description,
            confirmation: "Scrolled.",
            apply: stage.show(threadId, { kind: "file", path: file.path, ...target, ...seen }),
          },
        ];
  return [
    ...(layout === "stage" && isOpen
      ? []
      : [
          {
            value: "layout_stage",
            description: "Maximize the code stage / hide chat",
            confirmation: "The Stage fills the screen now.",
            apply: whenOpen(stage.setLayout(threadId, { layout: "stage", ...seen })),
          },
        ]),
    ...(layout === "split" && isOpen
      ? []
      : [
          {
            value: "layout_split",
            description:
              "Bring up the chat panel beside the visible Stage, or show both side by side",
            confirmation: "The chat and the Stage are side by side now.",
            apply: whenOpen(stage.setLayout(threadId, { layout: "split", ...seen })),
          },
        ]),
    ...(!isOpen || (layout === "split" && chatWidthPct === 50)
      ? []
      : [
          {
            value: "layout_split_half",
            description:
              "Give the chat and the Stage half of the screen width each, 50/50. Adds no Stage pane",
            confirmation: "The chat and the Stage have half the width each now.",
            apply: stage.setLayout(threadId, { layout: "split", chatWidthPct: 50, ...seen }),
          },
        ]),
    ...(layout === "chat" || !isOpen
      ? []
      : [
          {
            value: "layout_chat",
            description: "Hide the Stage, so only the chat is in view. Never a switch of threads",
            confirmation: "The Stage is hidden.",
            apply: stage.setLayout(threadId, { layout: "chat", ...seen }),
          },
        ]),
    ...([true, false] as const)
      .filter((visible) => visible !== screen.sidebarVisible)
      .map((visible) => ({
        value: visible ? "sidebar_show" : "sidebar_hide",
        description: visible ? "Show the thread-list sidebar" : "Hide the thread-list sidebar",
        confirmation: visible ? "The sidebar is open." : "The sidebar is hidden.",
        apply: stage.setLayout(threadId, { sidebarRequest: { visible }, ...seen }),
      })),
    ...ROW_LAYOUTS.filter(({ rows }) => rows !== (shownRows ?? 1)).map(
      ({ rows, value, label }) => ({
        value,
        description: `Arrange the Stage panes in ${label}`,
        confirmation: `The Stage is set to ${label}.`,
        apply: whenOpen(stage.setLayout(threadId, { rows, ...seen })),
      }),
    ),
    ...(newPane === undefined ? [] : [newPane]),
    ...(panes.length >= 2
      ? [
          {
            value: "equalize_panes",
            description: "Balance the open Stage panes so they have equal widths and heights",
            confirmation: "The Stage panes are evenly sized.",
            apply: stage.setLayout(threadId, { equalize: true, ...seen }),
          },
        ]
      : []),
    ...(file === undefined
      ? []
      : [
          {
            value: "clear_folds",
            description: "Unfold all lines in the focused Stage file",
            confirmation: "The focused file is unfolded.",
            apply: stage.show(threadId, {
              kind: "file",
              path: file.path,
              pane: activePane,
              foldedRanges: [],
              ...seen,
            }),
          },
        ]),
    ...scaleTo("stage_scale_up", SCALE_STEP, "Zoom in: larger code text", "The text is larger."),
    ...scaleTo(
      "stage_scale_down",
      1 / SCALE_STEP,
      "Zoom out: smaller code text",
      "The text is smaller.",
    ),
    // One screen at a time, with the last line in view as the first of the next.
    ...(visibleLines === undefined
      ? []
      : scrollTo("stage_scroll_down", "Scroll the focused Stage file down", {
          scrollToLine: visibleLines.endLine,
          revealAlignment: "top",
        })),
    ...(visibleLines === undefined || visibleLines.startLine === 1
      ? []
      : scrollTo("stage_scroll_up", "Scroll the focused Stage file up", {
          scrollToLine: visibleLines.startLine,
          revealAlignment: "bottom",
        })),
    {
      value: "open_diff",
      description: "Open the git diff view",
      confirmation: "The diff is open.",
      apply: stage.show(threadId, { kind: "diff", ...seen }),
    },
    {
      value: "close_active_pane",
      description: "Close the currently focused pane",
      confirmation: "That pane is closed.",
      apply: stage.close(threadId, { paneIndex: activePane, ...seen }),
    },
    {
      value: "close_all_panes",
      description: "Close all open panes on the stage",
      confirmation: "Everything on the Stage is closed.",
      apply: whenOpen(stage.close(threadId, { all: true, ...seen })),
    },
    ...panes.map(({ paneIndex }) => ({
      value: `focus_pane_${paneIndex}`,
      description: `Focus pane ${paneIndex}`,
      confirmation: `Pane ${paneIndex} is focused.`,
      apply: stage.setLayout(threadId, { activePane: paneIndex, ...seen }),
    })),
    ...items.map(({ item, paneIndex }) => ({
      value: `focus_item:${item.id}`,
      description: `Switch to ${describeStageItem(item)}, open in pane ${paneIndex}`,
      confirmation: `Showing ${itemName(item)}.`,
      apply: stage.setLayout(threadId, { itemId: item.id, ...seen }),
    })),
  ];
};

const decisionRequest = (
  stage: StageSnapshot,
  choices: ReadonlyArray<StageChoice>,
  request: string,
) => ({
  model: DECISIONS_MODEL,
  input: [
    `Layout: ${{ chat: "only the chat is in view", split: "chat and stage side by side", stage: "only the stage is in view" }[stage.layout]}.`,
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
        SWITCH_THREAD,
      ],
    },
    {
      type: "predicate",
      name: "needs_coding_agent",
      instructions:
        "Does the user ask for anything beyond that single action, such as opening a new file, explaining code, editing files, running commands, or answering a technical question?",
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
      const viewport = yield* stage.viewport(threadId);
      const focused = shown.panes.find(({ paneIndex }) => paneIndex === shown.activePane);
      const choices = viewportChoices(stage, shown, {
        sidebarVisible: yield* stage.sidebarVisible(threadId),
        visibleLines: viewport?.panes.find(
          ({ paneIndex, itemId }) =>
            paneIndex === shown.activePane && itemId === focused?.activeItemId,
        )?.visibleLines,
      });
      const started = yield* Clock.currentTimeMillis;
      const response = yield* ask(threadId, decisionRequest(shown, choices, request)).pipe(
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
      const callAction = action.choice === SWITCH_THREAD.value ? SWITCH_THREAD.value : undefined;
      // Item ids contain paths. Never forward an unrecognized upstream string to logs.
      const selectedAction = chosen?.value.startsWith("focus_item:")
        ? "focus_item"
        : (chosen?.value ?? callAction ?? (action.choice === "none" ? "none" : null));
      const skipReason =
        chosen === undefined && callAction === undefined
          ? selectedAction === "none"
            ? "no_action"
            : "unknown_action"
          : action.confidence < MIN_ACTION_CONFIDENCE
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
                ? { kind: callAction, needsAgent: agent.probability >= AGENT_PROBABILITY }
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
