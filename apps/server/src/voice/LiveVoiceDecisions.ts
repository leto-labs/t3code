import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StageItem, StageSnapshot } from "@t3tools/contracts/stage";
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

export interface LiveVoiceDecision {
  /**
   * Moves the Stage, if it is still as it was when OpenAI was asked. False when it is not, so the
   * agent has to see to the request.
   */
  readonly apply: Effect.Effect<boolean>;
  /** What the call says once it has moved. */
  readonly confirmation: string;
  /** Whether the request also asks for something only the agent can do. */
  readonly needsAgent: boolean;
}

export class LiveVoiceDecisions extends Context.Service<
  LiveVoiceDecisions,
  {
    /**
     * Whether a spoken request only moves the Stage, which then needs no agent. Null leaves all of
     * it to the agent: when it asks for something else, when OpenAI is unsure, late or fails, and,
     * without asking OpenAI, while the setting is off or no OpenAI key is saved.
     */
    readonly decide: (
      threadId: ThreadId,
      request: string,
    ) => Effect.Effect<LiveVoiceDecision | null>;
  }
>()("t3/voice/LiveVoiceDecisions") {}

interface ViewportChoice {
  readonly value: string;
  readonly description: string;
  readonly confirmation: string;
  readonly apply: Effect.Effect<unknown, StageService.StageError>;
}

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
  }
};

/** What the request may choose. Panes and items are offered only while they are open. */
const viewportChoices = (
  stage: StageService.StageService["Service"],
  { threadId, activePane, panes, revision }: StageSnapshot,
): ReadonlyArray<ViewportChoice> => {
  // "The focused pane" means the one the user saw when they spoke.
  const seen = { expectedRevision: revision };
  // An empty Stage must not cover the chat. The agent can find something to show instead.
  const whenOpen = (apply: ViewportChoice["apply"]): ViewportChoice["apply"] =>
    panes.length > 0
      ? apply
      : Effect.fail(new StageService.StageTargetError({ threadId, target: "pane", openPanes: 0 }));
  const inFocus = panes.find(({ paneIndex }) => paneIndex === activePane)?.activeItemId;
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
      description: "Show chat and code stage side by side",
      confirmation: "The chat and the Stage are side by side now.",
      apply: whenOpen(stage.setLayout(threadId, { layout: "split", ...seen })),
    },
    {
      value: "layout_chat",
      description: "Close or hide the code stage and focus on chat",
      confirmation: "The Stage is hidden. You are back on the chat.",
      apply: stage.setLayout(threadId, { layout: "chat", ...seen }),
    },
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
  choices: ReadonlyArray<ViewportChoice>,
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
        "The user talks to a coding agent. The stage is the part of their screen that shows code, diffs and pages beside the chat. Which one change to the stage does the user ask for? Choose none if they ask for no such change, or for a file that is not open yet.",
      choices: [
        { value: "none", description: "No change to the stage, or one that is not listed" },
        ...choices.map(({ value, description }) => ({ value, description })),
      ],
    },
    {
      type: "predicate",
      name: "needs_coding_agent",
      instructions:
        "Does the user ask for anything beyond that single viewport action (e.g., searching/opening a new file, reading/explaining code, editing files, running commands, or answering a technical question)?",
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
      if (!liveVoiceDecisionsEnabled || !cloudSpeechCredentials.openai) return null;
      const shown = yield* stage.get(threadId);
      const choices = viewportChoices(stage, shown);
      const { action, agent } = yield* ask(threadId, decisionRequest(shown, choices, request)).pipe(
        Effect.timeoutOrElse({
          duration: DECISION_TIMEOUT,
          orElse: () => Effect.fail(new LiveVoiceDecisionError({ threadId, reason: "timeout" })),
        }),
      );
      const chosen = choices.find(({ value }) => value === action.choice);
      const sure = action.confidence >= MIN_ACTION_CONFIDENCE;
      yield* Effect.logDebug("OpenAI decided on a spoken request.", {
        threadId,
        confidence: action.confidence,
        agentProbability: agent.probability,
        moves: chosen !== undefined && sure,
      });
      if (chosen === undefined || !sure) return null;
      return {
        confirmation: chosen.confirmation,
        needsAgent: agent.probability >= AGENT_PROBABILITY,
        apply: chosen.apply.pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logInfo("The Stage could not move as a spoken request asked.", {
              threadId,
              error: error._tag,
            }).pipe(Effect.as(false)),
          ),
        ),
      };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchTags({
          LiveVoiceDecisionError: ({ reason, status }) =>
            Effect.logInfo("The agent gets a spoken request that OpenAI did not decide on.", {
              threadId,
              reason,
              status,
            }).pipe(Effect.as(null)),
        }),
        Effect.catchDefect(() =>
          Effect.logWarning("Deciding on a spoken request failed.", { threadId }).pipe(
            Effect.as(null),
          ),
        ),
      ),
  );

  return LiveVoiceDecisions.of({ decide });
});

export const layer = Layer.effect(LiveVoiceDecisions, make);
