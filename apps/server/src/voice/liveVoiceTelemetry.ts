import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isLiveVoiceCrashFrame,
  type LiveVoiceClientCrash,
  type LiveVoiceReportTimingInput,
} from "@t3tools/contracts/liveVoice";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  PREFERRED_DEFAULT_CODEX_MODELS,
  PROVIDER_DISPLAY_NAMES,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isProviderDriverKind, type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { resolveProviderTurnServiceTier } from "@t3tools/provider-core/server/turnTiming";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { scrubFeedbackText } from "@t3tools/shared/telemetryScrub";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import type * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { TOOL_COUNT_FIELDS } from "../telemetry/eventProjection.ts";

const HANDOFF_CAP = 512;
const HANDOFF_TTL_MS = 60 * 60 * 1_000;
const LATE_CLIENT_WINDOW_MS = 5_000;

type ClientTiming = Omit<
  LiveVoiceReportTimingInput,
  | "handoffId"
  | "attemptId"
  | "media"
  | "streaming"
  | "clientCrash"
  | "cueId"
  | "cueStepToPaintMs"
  | "listening"
>;
type Outcome = "ok" | "failed" | "timeout" | "cancelled" | "error" | "expired";

interface BackendTiming {
  readonly decisionsMs?: number | undefined;
  readonly stageApplyMs?: number | undefined;
  readonly dispatchToQueueMs?: number | undefined;
  readonly queueToRunStartMs?: number | undefined;
  readonly runStartToFirstModelEventMs?: number | undefined;
  readonly toolCallCount?: number | undefined;
  readonly toolExecutionMs?: number | undefined;
  readonly modelInferenceMs?: number | undefined;
  readonly agentTurnMs?: number | undefined;
  readonly speechAckMs?: number | undefined;
  readonly handoffToSpeechAckMs?: number | undefined;
  readonly provider?: ProviderDriverKind | undefined;
  readonly model?: string | undefined;
  readonly requestedModel?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly requestedReasoningEffort?: string | undefined;
  readonly serviceTier?: ReturnType<typeof resolveProviderTurnServiceTier> | undefined;
  readonly requestedServiceTier?: ReturnType<typeof resolveProviderTurnServiceTier> | undefined;
}

interface Entry {
  attemptId: string;
  readonly receivedAt: number;
  backend: BackendTiming;
  client: ClientTiming;
  followUpReceivedWhileActive: boolean;
  workFinished: boolean;
  settled?: {
    readonly outcome: Outcome;
    readonly at: number;
    readonly client: ClientTiming;
  };
}

type TelemetryLog = BackendTiming &
  ClientTiming & {
    readonly handoffId: string;
    readonly handoffReceivedAtMs: number;
    readonly followUpReceivedWhileActive: boolean;
    readonly outcome: Outcome;
    readonly phase: "settled" | "client_update";
  };

/** Speech reaches T3 several times a second while the call talks. */
const STALL_MS = 3_000;
/** Nobody says one word this often in a row. */
const LOOP_WORDS = 6;

/**
 * Watches how the call's words arrive, to tell a voice that hangs or loops ("uh uh uh") from a slow
 * one. It gives out numbers only, and keeps no more than the last word.
 */
export class LiveVoiceSpeechCadence {
  readonly totals = { turns: 0, deltas: 0, stalls: 0, loops: 0, longestGapMs: 0 };
  private turn: { startedAt: number; at: number; deltas: number; told: Set<string> } | undefined;
  private lastWord = "";
  private repeats = 0;

  /** Returns what is wrong, once for each turn and kind. */
  hear(delta: string, at: number) {
    this.totals.deltas += 1;
    if (this.turn === undefined) {
      this.totals.turns += 1;
      this.turn = { startedAt: at, at, deltas: 0, told: new Set() };
    }
    const { turn } = this;
    const gapMs = at - turn.at;
    turn.at = at;
    turn.deltas += 1;
    this.totals.longestGapMs = Math.max(this.totals.longestGapMs, gapMs);
    for (const word of delta.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []) {
      this.repeats = word === this.lastWord ? this.repeats + 1 : 1;
      this.lastWord = word;
    }
    const kind = this.repeats >= LOOP_WORDS ? "loop" : gapMs >= STALL_MS ? "stall" : undefined;
    if (kind === undefined || turn.told.has(kind)) return undefined;
    turn.told.add(kind);
    this.totals[kind === "loop" ? "loops" : "stalls"] += 1;
    return {
      kind,
      gapMs,
      repeats: this.repeats,
      turnDeltas: turn.deltas,
      turnMs: at - turn.startedAt,
    };
  }

  finish(): undefined {
    this.turn = undefined;
    this.lastWord = "";
    this.repeats = 0;
  }
}

const elapsed = (start: number | undefined, end: number | undefined) =>
  start === undefined || end === undefined || end < start ? undefined : end - start;

export const logLiveVoiceTelemetry = (payload: TelemetryLog) =>
  Effect.logInfo("live_voice.handoff.telemetry", payload);

export const logLiveVoiceClientCrash = (crash: LiveVoiceClientCrash) =>
  Effect.logWarning("live_voice.client.crash", {
    ...crash,
    // The client is not trusted to have sent only positions.
    frames: crash.frames.filter(isLiveVoiceCrashFrame),
  });

export class LiveVoiceTelemetryTracker {
  private readonly handoffs = new Map<string, Entry>();
  private readonly notify: () => void;

  constructor(notify = () => {}) {
    this.notify = notify;
  }

  begin(handoffId: string, attemptId: string, at: number): void {
    for (const entry of this.handoffs.values()) {
      if (
        entry.attemptId === attemptId &&
        !entry.workFinished &&
        at - entry.receivedAt < HANDOFF_TTL_MS
      )
        entry.followUpReceivedWhileActive = true;
    }
    if (this.handoffs.size === HANDOFF_CAP)
      this.handoffs.delete(this.handoffs.keys().next().value!);
    this.handoffs.set(handoffId, {
      attemptId,
      receivedAt: at,
      backend: {},
      client: {},
      followUpReceivedWhileActive: false,
      workFinished: false,
    });
    this.notify();
  }

  rejoin(handoffId: string, attemptId: string): void {
    const entry = this.handoffs.get(handoffId);
    if (entry && !entry.settled) entry.attemptId = attemptId;
  }

  route(
    handoffId: string,
    decisionsMs: number | undefined,
    stageApplyMs: number | undefined,
  ): void {
    const entry = this.handoffs.get(handoffId);
    if (entry) entry.backend = { decisionsMs, stageApplyMs };
  }

  finishWork(handoffId: string): void {
    const entry = this.handoffs.get(handoffId);
    if (entry) entry.workFinished = true;
  }

  report(input: LiveVoiceReportTimingInput, at: number): void {
    const {
      handoffId,
      attemptId,
      speechEndToHandoffMs,
      stagePaintMs,
      firstAudioPlaybackMs,
      micReadyWhileWorking,
      threadSwitchUiReadyMs,
    } = input;
    const entry = handoffId === undefined ? undefined : this.handoffs.get(handoffId);
    if (
      entry === undefined ||
      entry.attemptId !== attemptId ||
      at - entry.receivedAt >= HANDOFF_TTL_MS ||
      (entry.settled && at - entry.settled.at >= LATE_CLIENT_WINDOW_MS)
    )
      return;
    const prior = entry.client;
    entry.client = {
      speechEndToHandoffMs: prior.speechEndToHandoffMs ?? speechEndToHandoffMs,
      stagePaintMs: prior.stagePaintMs ?? stagePaintMs,
      firstAudioPlaybackMs: prior.firstAudioPlaybackMs ?? firstAudioPlaybackMs,
      micReadyWhileWorking: prior.micReadyWhileWorking ?? micReadyWhileWorking,
      threadSwitchUiReadyMs: prior.threadSwitchUiReadyMs ?? threadSwitchUiReadyMs,
    };
  }

  settle(
    handoffId: string,
    outcome: Outcome,
    speechStartedAt: number,
    speechAcknowledgedAt: number | undefined,
    at: number,
    runTiming: BackendTiming | undefined,
  ): TelemetryLog | undefined {
    const entry = this.handoffs.get(handoffId);
    if (!entry || entry.settled) return undefined;
    entry.workFinished = true;
    entry.backend = {
      ...entry.backend,
      ...runTiming,
      speechAckMs: elapsed(speechStartedAt, speechAcknowledgedAt),
      handoffToSpeechAckMs: elapsed(entry.receivedAt, speechAcknowledgedAt),
    };
    entry.settled = { outcome, at, client: entry.client };
    this.notify();
    return this.payload(handoffId, entry, outcome, "settled");
  }

  nextExpiry(): number | undefined {
    let next: number | undefined;
    for (const entry of this.handoffs.values()) {
      const expiresAt = entry.settled
        ? entry.settled.at + LATE_CLIENT_WINDOW_MS
        : entry.receivedAt + HANDOFF_TTL_MS;
      next = next === undefined ? expiresAt : Math.min(next, expiresAt);
    }
    return next;
  }

  sweep(at: number): ReadonlyArray<TelemetryLog> {
    const logs: TelemetryLog[] = [];
    for (const [handoffId, entry] of this.handoffs) {
      if (entry.settled) {
        if (at - entry.settled.at < LATE_CLIENT_WINDOW_MS) continue;
        if (
          Object.keys(entry.client).some((key) => {
            const field = key as keyof ClientTiming;
            return entry.client[field] !== entry.settled?.client[field];
          })
        )
          logs.push(this.payload(handoffId, entry, entry.settled.outcome, "client_update"));
      } else {
        if (at - entry.receivedAt < HANDOFF_TTL_MS) continue;
        logs.push(this.payload(handoffId, entry, "expired", "settled"));
      }
      this.handoffs.delete(handoffId);
    }
    return logs;
  }

  private payload(
    handoffId: string,
    entry: Entry,
    outcome: Outcome,
    phase: TelemetryLog["phase"],
  ): TelemetryLog {
    const backend = entry.backend;
    const client = entry.client;
    return {
      handoffId,
      handoffReceivedAtMs: entry.receivedAt,
      followUpReceivedWhileActive: entry.followUpReceivedWhileActive,
      outcome,
      phase,
      decisionsMs: backend.decisionsMs,
      stageApplyMs: backend.stageApplyMs,
      dispatchToQueueMs: backend.dispatchToQueueMs,
      queueToRunStartMs: backend.queueToRunStartMs,
      runStartToFirstModelEventMs: backend.runStartToFirstModelEventMs,
      toolCallCount: backend.toolCallCount,
      toolExecutionMs: backend.toolExecutionMs,
      modelInferenceMs: backend.modelInferenceMs,
      agentTurnMs: backend.agentTurnMs,
      speechAckMs: backend.speechAckMs,
      handoffToSpeechAckMs: backend.handoffToSpeechAckMs,
      provider: backend.provider,
      model: backend.model,
      requestedModel: backend.requestedModel,
      reasoningEffort: backend.reasoningEffort,
      requestedReasoningEffort: backend.requestedReasoningEffort,
      serviceTier: backend.serviceTier,
      requestedServiceTier: backend.requestedServiceTier,
      speechEndToHandoffMs: client.speechEndToHandoffMs,
      stagePaintMs: client.stagePaintMs,
      firstAudioPlaybackMs: client.firstAudioPlaybackMs,
      micReadyWhileWorking: client.micReadyWhileWorking,
      threadSwitchUiReadyMs: client.threadSwitchUiReadyMs,
    };
  }
}

export const makeLiveVoiceTelemetry = Effect.gen(function* () {
  const changed = yield* Queue.sliding<void>(1);
  const tracker = new LiveVoiceTelemetryTracker(() => {
    Queue.offerUnsafe(changed, undefined);
  });
  yield* Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(tracker.sweep(at), logLiveVoiceTelemetry, { discard: true });
    const expiresAt = tracker.nextExpiry();
    yield* expiresAt === undefined
      ? Queue.take(changed)
      : Queue.take(changed).pipe(
          Effect.timeoutOrElse({
            duration: Math.max(0, expiresAt - at),
            orElse: () => Effect.void,
          }),
        );
  }).pipe(Effect.forever, Effect.forkScoped);
  return tracker;
});

const MODEL_OUTPUT_TYPES = ["assistant_message", "reasoning", "proposed_plan"] as const;
const TOOL_TYPES = Object.keys(TOOL_COUNT_FIELDS) as Array<keyof typeof TOOL_COUNT_FIELDS>;
const TIMED_TYPES = [...MODEL_OUTPUT_TYPES, ...TOOL_TYPES];

const BUILT_IN_MODELS = new Set([
  ...PREFERRED_DEFAULT_CODEX_MODELS,
  ...Object.values(DEFAULT_MODEL_BY_PROVIDER),
  ...Object.values(DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER),
  ...Object.values(MODEL_SLUG_ALIASES_BY_PROVIDER).flatMap((aliases) =>
    Object.values(aliases ?? {}),
  ),
]);

function safeModel(
  model: string | undefined,
  catalog: ReadonlyArray<ServerProviderModel> | undefined,
): string | undefined {
  if (
    model === undefined ||
    (!BUILT_IN_MODELS.has(model) &&
      !catalog?.some(({ slug, isCustom }) => !isCustom && slug === model)) ||
    !/^[a-z0-9][a-z0-9_.-]{0,95}$/iu.test(model) ||
    /\.(?:gguf|ggml|safetensors|onnx|pt|pth|ckpt|bin)$/iu.test(model)
  )
    return undefined;
  const scrubbed = scrubFeedbackText(model, [], 96);
  return scrubbed.text === model ? model : undefined;
}

const epochMs = (timestamp: DateTime.Utc | null) =>
  timestamp === null ? undefined : DateTime.toEpochMillis(timestamp);

const totalToolTime = (items: ReadonlyArray<OrchestrationV2TurnItem>, end: number | undefined) => {
  const intervals = items
    .flatMap((item) => {
      const start = epochMs(item.startedAt);
      const stop = epochMs(
        item.type === "command_execution" && item.yieldedAt ? item.yieldedAt : item.completedAt,
      );
      if (start === undefined || stop === undefined || stop < start) return [];
      return [{ start, stop: Math.min(end ?? stop, stop) }];
    })
    .sort((a, b) => a.start - b.start);
  if (intervals.length === 0) return items.length === 0 ? 0 : undefined;
  let total = 0;
  let countedThrough = 0;
  for (const { start, stop } of intervals) {
    total += Math.max(0, stop - Math.max(start, countedThrough));
    countedThrough = Math.max(countedThrough, stop);
  }
  return total;
};

function reasoningEffort(selection: ModelSelection | undefined): string | undefined {
  const effort = selection?.options?.find(({ id }) =>
    ["reasoningEffort", "effort", "effortLevel", "reasoning_effort", "variant"].includes(id),
  )?.value;
  return typeof effort === "string" &&
    /^(none|minimal|low|medium|high|xhigh|max|ultrathink|ultracode|brutal)$/u.test(effort)
    ? effort
    : undefined;
}

export function summarizeLiveVoiceRun(input: {
  readonly run: OrchestrationV2Run;
  readonly messageId: MessageId;
  readonly dispatchedAt: number | undefined;
  readonly requestedSelection: ModelSelection | undefined;
  readonly provider: unknown;
  readonly catalog?: ReadonlyArray<ServerProviderModel> | undefined;
  readonly turn: OrchestrationV2ProviderTurn | undefined;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
}): BackendTiming {
  const { run, messageId, dispatchedAt, requestedSelection, turn } = input;
  const queuedAt = DateTime.toEpochMillis(run.requestedAt);
  const startedAt = epochMs(run.startedAt);
  const completedAt = epochMs(run.completedAt);
  const turnItems = input.items?.filter(
    (item) => turn === undefined || item.providerTurnId === turn.id,
  );
  const tools = turnItems?.filter((item) => Object.hasOwn(TOOL_COUNT_FIELDS, item.type));
  const firstModelEvent = turnItems?.reduce<number | undefined>((first, item) => {
    const at = epochMs(item.startedAt);
    if (at === undefined || startedAt === undefined || at < startedAt) return first;
    return first === undefined ? at : Math.min(first, at);
  }, undefined);
  const effort = reasoningEffort(run.modelSelection);
  const requestedEffort = reasoningEffort(requestedSelection);
  const model = safeModel(turn?.model ?? run.modelSelection.model, input.catalog);
  const requestedModel = safeModel(
    requestedSelection?.model ?? run.modelSelection.model,
    input.catalog,
  );
  const serviceTier = resolveProviderTurnServiceTier(run.modelSelection, turn?.serviceTier);
  const requestedServiceTier = resolveProviderTurnServiceTier(
    requestedSelection ?? run.modelSelection,
  );
  const observedOwnQueue =
    run.userMessageId === messageId && elapsed(dispatchedAt, queuedAt) !== undefined;
  return {
    dispatchToQueueMs: observedOwnQueue ? elapsed(dispatchedAt, queuedAt) : undefined,
    queueToRunStartMs: observedOwnQueue ? elapsed(queuedAt, startedAt) : undefined,
    runStartToFirstModelEventMs: elapsed(startedAt, firstModelEvent),
    toolCallCount: turn?.toolCallCount ?? tools?.length,
    toolExecutionMs: turn?.turnTiming?.toolMs ?? (tools && totalToolTime(tools, completedAt)),
    modelInferenceMs: turn?.turnTiming?.inferenceMs,
    agentTurnMs: elapsed(startedAt, completedAt),
    provider:
      isProviderDriverKind(input.provider) && Object.hasOwn(PROVIDER_DISPLAY_NAMES, input.provider)
        ? input.provider
        : undefined,
    model,
    requestedModel: requestedModel === model ? undefined : requestedModel,
    reasoningEffort: effort,
    requestedReasoningEffort: requestedEffort === effort ? undefined : requestedEffort,
    serviceTier,
    requestedServiceTier: requestedServiceTier === serviceTier ? undefined : requestedServiceTier,
  };
}

const readLiveVoiceRunTiming = Effect.fn("LiveVoiceTelemetry.readRunTiming")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  const records = yield* threads
    .getThreadRecords(threadId, ["providerTurns", "turnItems"], {
      providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      turnItemRunIds: [run.id],
      turnItemTypes: TIMED_TYPES,
    })
    .pipe(Effect.option);
  if (records._tag === "None") return { turn: undefined, items: undefined };
  const { providerTurns, turnItems } = records.value;
  return {
    turn: providerTurns.findLast((turn) => turn.providerThreadId === run.providerThreadId),
    items: turnItems,
  };
});

export const settleLiveVoiceHandoff = Effect.fn("LiveVoiceTelemetry.settle")(function* (
  tracker: LiveVoiceTelemetryTracker,
  threads: ThreadManagementService.ThreadManagementService["Service"],
  adapters: ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"],
  input: {
    readonly handoffId: string;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly outcome: Outcome;
    readonly speechStartedAt: number;
    readonly speechAcknowledgedAt: number | undefined;
    readonly at: number;
    readonly run: OrchestrationV2Run | undefined;
    readonly dispatchedAt: number | undefined;
    readonly requestedSelection: ModelSelection | undefined;
  },
) {
  const { run } = input;
  let timing: BackendTiming | undefined;
  if (run) {
    const details = yield* Effect.gen(function* () {
      const { turn, items } = yield* readLiveVoiceRunTiming(threads, input.threadId, run);
      const instance = turn?.executionInstanceId ?? run.providerInstanceId;
      const provider = yield* adapters.getMetadata
        ? adapters.getMetadata(instance).pipe(
            Effect.map((metadata) => metadata.driver),
            Effect.orElseSucceed(() => undefined),
          )
        : adapters.get(instance).pipe(
            Effect.map((adapter) => adapter.driver),
            Effect.orElseSucceed(() => undefined),
          );
      const snapshot = yield* adapters.getSnapshot?.(instance) ?? Effect.undefined;
      return { turn, items, provider, catalog: snapshot?.models };
    }).pipe(Effect.timeoutOption("1 second"));
    timing = summarizeLiveVoiceRun({
      run,
      turn: undefined,
      items: undefined,
      provider: undefined,
      ...Option.getOrUndefined(details),
      messageId: input.messageId,
      dispatchedAt: input.dispatchedAt,
      requestedSelection: input.requestedSelection,
    });
  }
  const record = tracker.settle(
    input.handoffId,
    input.outcome,
    input.speechStartedAt,
    input.speechAcknowledgedAt,
    input.at,
    timing,
  );
  if (record) yield* logLiveVoiceTelemetry(record);
});
