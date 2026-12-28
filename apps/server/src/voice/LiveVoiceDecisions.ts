import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StageItem, StageSnapshot } from "@t3tools/contracts/stage";
import { liveVoicePlaybackCommand, normalizeLiveVoiceCommand } from "@t3tools/shared/liveVoiceText";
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
  | { readonly kind: "pause" | "resume" | "switch_thread" }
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

const CALL_CHOICES = [
  {
    value: "pause",
    description: "Pause or stop the voice's narration while keeping the call open",
  },
  { value: "switch_thread", description: "Move this live call to a named thread or project" },
] as const;

const ROW_LAYOUTS = [
  { rows: 1, value: "layout_one_row", label: "one row" },
  { rows: 2, value: "layout_two_rows", label: "two rows" },
  { rows: 3, value: "layout_three_rows", label: "three rows" },
  { rows: 4, value: "layout_four_rows", label: "four rows" },
] as const;

const EXACT_ACTIONS = new Map<string, string>([
  ["hide sidebar", "sidebar_hide"],
  ["show sidebar", "sidebar_show"],
  ["open sidebar", "sidebar_show"],
  ["clear folds", "clear_folds"],
  ["close stage", "layout_chat"],
  ["show chat", "layout_split"],
  ["full screen stage", "layout_stage"],
  ...ROW_LAYOUTS.flatMap(({ rows, value, label }) => [
    [`${rows} ${rows === 1 ? "row" : "rows"}`, value] as const,
    [label, value] as const,
  ]),
  ["balance panes", "equalize_panes"],
  ["equalize panes", "equalize_panes"],
  ["equal width panes", "equalize_panes"],
  ["rebalance them to be all equal width", "equalize_panes"],
]);

const itemName = (item: StageItem): string => {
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

/** What the request may choose. Panes and items are offered only while they are open. */
const viewportChoices = (
  stage: StageService.StageService["Service"],
  { threadId, activePane, panes, revision, layout }: StageSnapshot,
): ReadonlyArray<StageChoice> => {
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
  return [
    {
      value: "layout_stage",
      description: "Maximize the code stage / hide chat",
      confirmation: "The Stage fills the screen now.",
      apply: whenOpen(stage.setLayout(threadId, { layout: "stage", ...seen })),
    },
    {
      value: "layout_split",
      description: "Bring up the chat panel beside the visible Stage, or show both side by side",
      confirmation: "The chat and the Stage are side by side now.",
      apply: whenOpen(stage.setLayout(threadId, { layout: "split", ...seen })),
    },
    {
      value: "layout_chat",
      description: "Hide the Stage or explicitly show only the chat",
      confirmation: "The Stage is hidden. You are back on the chat.",
      apply: stage.setLayout(threadId, { layout: "chat", ...seen }),
    },
    ...([true, false] as const).map((sidebarVisible) => ({
      value: sidebarVisible ? "sidebar_show" : "sidebar_hide",
      description: sidebarVisible ? "Show the thread-list sidebar" : "Hide the thread-list sidebar",
      confirmation: sidebarVisible ? "The sidebar is open." : "The sidebar is hidden.",
      apply: stage.setLayout(threadId, { sidebarRequest: { visible: sidebarVisible }, ...seen }),
    })),
    ...ROW_LAYOUTS.map(({ rows, value, label }) => ({
      value,
      description: `Arrange the Stage panes in ${label}`,
      confirmation: `The Stage is set to ${label}.`,
      apply: whenOpen(stage.setLayout(threadId, { rows, ...seen })),
    })),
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
    ...(layout !== "chat" && focusedFile?.kind === "file"
      ? [
          {
            value: "clear_folds",
            description: "Unfold all lines in the focused Stage file",
            confirmation: "The focused file is unfolded.",
            apply: stage.show(threadId, {
              kind: "file",
              path: focusedFile.path,
              pane: activePane,
              foldedRanges: [],
              ...seen,
            }),
          },
        ]
      : []),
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
        "Which one Stage, sidebar, or live-call action does the user ask for? The Stage shows code, diffs, pages, and diagrams. Only choose switch_thread for a request to move the call to a named thread or project. Choose pause only to stop the voice from speaking. Choose none for unlisted actions or files that are not open.",
      choices: [
        { value: "none", description: "No listed action" },
        ...choices.map(({ value, description }) => ({ value, description })),
        ...CALL_CHOICES,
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
      const playback = liveVoicePlaybackCommand(request);
      const command = normalizeLiveVoiceCommand(request);
      const exact = playback ?? EXACT_ACTIONS.get(command);
      const { cloudSpeechCredentials, liveVoiceDecisionsEnabled } =
        yield* settings.getSettings.pipe(
          Effect.catch((cause) =>
            exact === undefined
              ? Effect.fail(new LiveVoiceDecisionError({ threadId, reason: "settings", cause }))
              : Effect.succeed({
                  cloudSpeechCredentials: { openai: false },
                  liveVoiceDecisionsEnabled: false,
                }),
          ),
        );
      if (exact === undefined && !liveVoiceDecisionsEnabled)
        return fallback("disabled", "disabled");
      if (exact === undefined && !cloudSpeechCredentials.openai)
        return fallback("skipped", "no_api_key");
      const shown = yield* stage.get(threadId);
      const choices = viewportChoices(stage, shown);
      const stageDecision = (chosen: StageChoice, needsAgent: boolean): LiveVoiceDecision => ({
        kind: "stage",
        confirmation: chosen.confirmation,
        needsAgent,
        apply: Effect.map(chosen.apply, (applied) =>
          applied.revision === shown.revision ? undefined : applied.revision,
        ),
      });
      if (exact !== undefined) {
        const action = command === "show chat" && shown.layout === "chat" ? "layout_chat" : exact;
        const chosen = choices.find(({ value }) => value === action);
        const decision =
          playback !== undefined
            ? { kind: playback, needsAgent: false }
            : chosen === undefined
              ? null
              : stageDecision(chosen, false);
        return {
          details: {
            decisionsEnabled: liveVoiceDecisionsEnabled,
            decisionsStatus: "skipped" as const,
            decisionsLatencyMs: null,
            selectedAction: action,
            actionConfidence: null,
            needsAgentProbability: null,
            skipReason: decision === null ? "action_unavailable" : "exact_match",
          },
          decision,
        };
      }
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
      const callAction = CALL_CHOICES.find(({ value }) => value === action.choice)?.value;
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
              ? stageDecision(chosen, agent.probability >= AGENT_PROBABILITY)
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
