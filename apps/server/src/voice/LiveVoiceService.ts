import {
  CommandId,
  ProviderSessionId,
  type MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isLiveVoiceMessageId,
  liveVoiceAccountReadiness,
  liveVoiceHandoffMessageId,
  liveVoiceMessageId,
  LiveVoiceRpcError,
  liveVoiceTypedMessageId,
  type LiveVoiceCallStatus,
  type LiveVoiceConfigureInput,
  type LiveVoiceHandoffConfig,
  type LiveVoiceHandoffPhase,
  type LiveVoiceEvent,
  type LiveVoicePrepareInput,
  type LiveVoiceSendTextInput,
  type LiveVoiceSendTextResult,
  type LiveVoiceStartInput,
  type LiveVoiceStartResult,
  type LiveVoiceStopInput,
} from "@t3tools/contracts/liveVoice";
import { PREFERRED_DEFAULT_CODEX_MODELS } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { readAutoPools, resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { splitLiveVoiceText } from "@t3tools/shared/liveVoiceText";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveProviderTurnServiceTier } from "@t3tools/provider-core/server/turnTiming";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { scrubModelId } from "@t3tools/shared/telemetryScrub";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  boundAppendText,
  describeAnswer,
  describeImageAnswer,
  describeResult,
  describeTurn,
  finalAnswer,
  settledConversation,
  STARTUP_READ_LIMIT,
  startupContext,
  type LiveVoiceContextMessage,
} from "./liveVoiceContext.ts";
import { selectionChangedSince } from "./liveVoiceSelection.ts";
import * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";
import { LiveVoiceTranscript, type LiveVoiceRow } from "./liveVoiceTranscript.ts";

export interface LiveVoiceServiceShape {
  /** Opens the provider thread while the client is still negotiating media. */
  readonly prepare: (
    input: LiveVoicePrepareInput,
  ) => Effect.Effect<{ readonly prepared: boolean }, LiveVoiceRpcError>;
  /** A draft provider choice need not have a thread event yet. */
  readonly composerRevision: (threadId: ThreadId) => symbol | undefined;
  /** Updates the settings for work that has not been dispatched yet. */
  readonly configure: (
    input: LiveVoiceConfigureInput,
  ) => Effect.Effect<{ readonly configured: boolean }, LiveVoiceRpcError>;
  /** Replaces any call already on the thread. */
  readonly start: (
    input: LiveVoiceStartInput,
  ) => Effect.Effect<LiveVoiceStartResult, LiveVoiceRpcError>;
  readonly stop: (
    input: LiveVoiceStopInput,
  ) => Effect.Effect<{ readonly stopped: boolean }, LiveVoiceRpcError>;
  /** Saves a typed message in the thread and gives it to the live call to answer. */
  readonly sendText: (
    input: LiveVoiceSendTextInput,
  ) => Effect.Effect<LiveVoiceSendTextResult, LiveVoiceRpcError>;
  /** Starts with a snapshot of every call, so a reconnecting client can catch up. */
  readonly subscribe: Stream.Stream<LiveVoiceEvent>;
}

export class LiveVoiceService extends Context.Service<LiveVoiceService, LiveVoiceServiceShape>()(
  "t3/voice/LiveVoiceService",
) {}

type HandoffUpdate = {
  readonly handoffId: string;
  readonly kind: "handoff" | "checkin";
  readonly text: string;
  readonly done: boolean;
  readonly phase?: LiveVoiceHandoffPhase;
  readonly deliveredByServer?: true;
};

/** Whether Codex has something it was given: certainly, certainly not, or it cannot be known. */
type AppendOutcome = "taken" | "refused" | "unknown";

/** A Codex account a call can run on. */
interface Seat {
  readonly modelSelection: ModelSelection;
}

interface Binding {
  readonly projectId: ProjectId;
  readonly seat: Seat;
  /** Better accounts that did not open. */
  readonly failed: ReadonlySet<ProviderInstanceId>;
  readonly realtime: ProviderAdapter.ProviderAdapterRealtime;
  readonly providerSessionId: ProviderSessionId;
  /** Recreates the native thread after the app-server lost it. */
  readonly recreateThread: Effect.Effect<
    OrchestrationV2ProviderThread,
    ProviderAdapter.ProviderAdapterError
  >;
  providerThread: OrchestrationV2ProviderThread;
  nativeThreadId: string;
}

interface HandoffConfig extends LiveVoiceHandoffConfig {
  /** The last thread event observed by the composer pick, or null once the thread supersedes it. */
  checkedThrough: number | null;
}

interface Call {
  readonly attemptId: string;
  readonly callId: string;
  /** The account the server chose for it. */
  readonly providerInstanceId: ProviderInstanceId;
  readonly scope: Scope.Closeable;
  /** Sends updates to Codex. Closed before Codex is told to stop, so none can follow the stop. */
  readonly followers: Scope.Closeable;
  /** Replaced when the start is retried. */
  answer: Deferred.Deferred<string, LiveVoiceRpcError>;
  handoffConfig: HandoffConfig | undefined;
  readonly handoffs: Map<string, HandoffUpdate>;
  /** Thread messages the call has already been given, by either a shared turn or a handoff. */
  readonly knownMessages: Set<MessageId>;
  /** The work this call handed over, by its message. It waits for the answers itself. */
  readonly requests: Map<MessageId, Handoff>;
  /** Answers a handoff of this call returned, so two requests one turn answered say it once. */
  readonly returnedAnswers: Set<MessageId>;
  /** When each handoff's result was returned. */
  readonly returnedAt: Map<string, number>;
  readonly transcript: LiveVoiceTranscript;
  /** Tells apart the saves of one growing row. */
  saves: number;
  /** Typed messages Codex has, or may have, so one sent again is not said twice. */
  readonly heardTyped: Set<string>;
  /** Held for one typed message at a time, so a repeat finds out what became of the first. */
  readonly typing: Semaphore.Semaphore;
  /** Text Codex refused without ending the call yet. Codex 0.180 ends it right after. */
  refusedText: { readonly message: string; readonly at: number } | null;
  /**
   * Held while the call is given something. A handoff cannot then count on an answer Codex may
   * refuse, and nothing lands between the pieces of a long answer.
   */
  readonly giving: Semaphore.Semaphore;
  status: Exclude<LiveVoiceCallStatus, "closed">;
}

/** Work a call asked the thread for. */
interface Handoff {
  readonly handoffId: string;
  /** The message that starts the work, which may already be a row of the conversation. */
  readonly messageId: MessageId;
  readonly request: string;
  /** An earlier call asked for it and ended before anyone could hear the result. */
  readonly owed?: true;
  readonly receivedAt: number;
  /** A dropped call can replay delivery, but must neither apply nor log the route twice. */
  routing?: {
    readonly details: LiveVoiceDecisions.DecisionDetails;
    readonly handoffToDecisionsMs: number | null;
    turnId?: RunId;
    readonly handoffToStageApplyMs: number | null;
    readonly confirmation: string | null;
    logged?: true;
    completed?: true;
  };
}

interface ThreadVoice {
  preparedBy: string | null;
  binding: Binding | null;
  call: Call | null;
}

const ANSWER_TIMEOUT = "10 seconds";
const STOP_TIMEOUT = "10 seconds";
const APPEND_TIMEOUT = "10 seconds";
const HANDOFF_WAIT_MS = 30 * 60 * 1_000;
/** An unread steer moves once its turn's checkpoint is captured; one that never moves is lost. */
const HANDOFF_SETTLE_WAIT = "5 minutes";
/** How long after a call ended the next one still says what the user asked for on it. */
const OWED_RESULT_MS = 15 * 60 * 1_000;
/** A result returned this shortly before its call ended may not have been heard. */
const UNHEARD_RESULT_MS = 60_000;
/** Later turns wait behind this one, so sharing gives up on a stuck steer sooner. */
const SHARE_SETTLE_WAIT = "30 seconds";

const isLiveVoiceRpcError = Schema.is(LiveVoiceRpcError);

/** Codex keeps native threads in memory, so an app-server restart forgets them. */
const isMissingThreadError = (message: string): boolean =>
  /thread.{0,60}(?:not found|missing|not loaded|no longer loaded)|no such thread/i.test(message);

/** An older Codex names the request field; a newer one says "initial realtime items". */
const isInitialItemsError = (message: string): boolean =>
  /initial[\s_]*(?:realtime\s+)?items?/i.test(message);

/** What Codex says about text it will not add to a call. */
const isContextAppendError = (message: string): boolean =>
  /context append|must not exceed \d+ tokens/i.test(message);

/** A close this soon after refused text is about that text. */
const REFUSED_TEXT_CLOSE_WINDOW_MS = 10_000;

/** Close reasons that only say the connection ended. */
const UNSPECIFIC_CLOSE_REASONS: ReadonlySet<string> = new Set(["error", "transport_closed"]);

const FINISHED_SUBAGENT_STATUSES: ReadonlySet<OrchestrationV2Subagent["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const describeCheckIn = (subagent: OrchestrationV2Subagent): string => {
  const name = subagent.title ?? "A background task";
  const result = subagent.result?.trim();
  return result ? `${name} ${subagent.status}: ${result}` : `${name} ${subagent.status}.`;
};

// Protocol wrappers keep the provider's message in payload or cause.
const causeMessage = (cause: unknown): string | undefined => {
  if (typeof cause === "string") return cause;
  if (typeof cause !== "object" || cause === null) return undefined;
  const record = cause as Record<string, unknown>;
  for (const nested of [record.payload, record.cause, record.error]) {
    const message = causeMessage(nested);
    if (message !== undefined && message.length > 0) return message;
  }
  return typeof record.message === "string" ? record.message : undefined;
};

const voiceError = (threadId: ThreadId, message: string, cause?: unknown) => {
  if (isLiveVoiceRpcError(cause)) return cause;
  const detail = causeMessage(cause);
  return new LiveVoiceRpcError({
    threadId,
    message: detail === undefined || detail === message ? message : `${message} ${detail}`,
  });
};

const readRealtimeHandoff = (
  item: unknown,
): { readonly handoffId: string; readonly request: string } | null => {
  if (typeof item !== "object" || item === null) return null;
  const record = item as Record<string, unknown>;
  if (record.type !== "handoff_request") return null;
  const handoffId = typeof record.handoff_id === "string" ? record.handoff_id.trim() : "";
  const request = typeof record.input_transcript === "string" ? record.input_transcript.trim() : "";
  return handoffId === "" || request === "" ? null : { handoffId, request };
};

const make = Effect.gen(function* () {
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const runtimePolicies = yield* RuntimePolicy.RuntimePolicyV2;
  const decisions = yield* LiveVoiceDecisions.LiveVoiceDecisions;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  const events = yield* PubSub.unbounded<LiveVoiceEvent>();
  const voices = new Map<ThreadId, ThreadVoice>();
  // A deferred provider switch can outlive the call that superseded it.
  const composerRevisions = new Map<ThreadId, symbol>();
  const recordComposerPick = (threadId: ThreadId) => {
    composerRevisions.delete(threadId);
    composerRevisions.set(threadId, Symbol());
    if (composerRevisions.size > 1024)
      composerRevisions.delete(composerRevisions.keys().next().value!);
  };
  /** Work that calls handed over and ended without its result. Asking again finds the same run. */
  const owed = new Map<
    ThreadId,
    { readonly handoffs: ReadonlyArray<Handoff>; readonly since: number }
  >();

  const publish = (event: LiveVoiceEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);
  const publishStatus = (
    threadId: ThreadId,
    call: Call,
    status: LiveVoiceCallStatus,
    end: { readonly error?: string | undefined; readonly dropped?: true } = {},
  ) =>
    publish({
      type: "status",
      threadId,
      callId: call.callId,
      status,
      providerInstanceId: call.providerInstanceId,
      ...(end.error === undefined ? {} : { error: end.error }),
      ...(end.dropped === undefined ? {} : { dropped: end.dropped }),
    });
  const isCurrent = (threadId: ThreadId, call: Call) => voices.get(threadId)?.call === call;

  /** Saves something said, or more of it, in its one place in the thread. */
  const saveRow = (threadId: ThreadId, call: Call, { messageId, role, text }: LiveVoiceRow) =>
    Effect.suspend(() => {
      call.saves += 1;
      return threads.dispatch({
        type: "voice.transcript.append",
        commandId: CommandId.make(`${messageId}:save:${call.saves}`),
        threadId,
        messageId,
        role,
        text,
      });
    }).pipe(
      Effect.uninterruptible,
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to persist a live voice transcript.", { threadId, cause }),
      ),
    );

  /**
   * The Codex accounts to call with, best first, which need not include the thread's own provider:
   * the one asked for, the one in settings, a Codex Auto pool's accounts by its own ranking, the
   * thread's own, then any other. An account that is signed out or not installed is left out, and
   * one T3 has not checked yet comes after those that are ready.
   */
  const resolveSeats = Effect.fn("LiveVoiceService.resolveSeats")(function* (
    thread: OrchestrationV2AppThread,
    requested: ProviderInstanceId | undefined,
  ) {
    const current = yield* settings.getSettings;
    if (!current.liveVoiceEnabled)
      return yield* voiceError(thread.id, "Live voice is turned off in Settings → Voice.");
    const own = thread.modelSelection;
    const pools = readAutoPools(current.providerInstances);
    const codexAdapter = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
      if (!resolveProjectProviderInstanceEnabled(current, thread.projectId, instanceId))
        return undefined;
      const adapter = yield* adapters.get(instanceId).pipe(Effect.orElseSucceed(() => undefined));
      return adapter?.driver === "codex" ? adapter : undefined;
    });
    // Calls run on a realtime model. This one only opens the native thread and ranks a pool.
    const models =
      (yield* codexAdapter(own.instanceId)) === undefined
        ? PREFERRED_DEFAULT_CODEX_MODELS
        : [own.model, ...PREFERRED_DEFAULT_CODEX_MODELS];
    const seats = new Map<ProviderInstanceId, { readonly seat: Seat; readonly rank: number }>();
    let unusable = 0;
    const offer = Effect.fnUntraced(function* (
      choice: number,
      { instanceId, model }: Pick<ModelSelection, "instanceId" | "model">,
    ) {
      if (seats.has(instanceId) || (yield* codexAdapter(instanceId)) === undefined) return;
      const snapshot = yield* adapters.getSnapshot?.(instanceId) ?? Effect.undefined;
      const readiness = snapshot === undefined ? "ready" : liveVoiceAccountReadiness(snapshot);
      if (readiness === "unusable") {
        unusable += 1;
        return;
      }
      seats.set(instanceId, {
        seat: { modelSelection: { instanceId, model } },
        rank: choice * 2 + (readiness === "ready" ? 0 : 1),
      });
    });
    const poolIds = pools.map(({ instanceId }) => instanceId);
    const automatic = [
      ...poolIds.filter((instanceId) => instanceId === own.instanceId),
      ...poolIds,
      own.instanceId,
      ...(yield* adapters.list()),
    ];
    const choices = [[requested], [current.liveVoiceProviderInstanceId], automatic];
    for (const [choice, instanceIds] of choices.entries()) {
      for (const source of new Set(instanceIds)) {
        const adapter = source == null ? undefined : yield* codexAdapter(source);
        if (source == null || adapter === undefined) continue;
        const pool = pools.find(({ instanceId }) => instanceId === source);
        if (pool === undefined) {
          yield* offer(choice, { instanceId: source, model: models[0]! });
          continue;
        }
        for (const model of models) {
          const best = yield* (
            adapter.previewPoolSelection?.(
              { instanceId: source, model },
              thread.projectId,
              "long_lived",
              current,
            ) ?? Effect.undefined
          );
          if (best === undefined) continue;
          yield* offer(choice, {
            instanceId: best.accountRef,
            model: best.modelSelection.model,
          });
          break;
        }
        // An account without allowance for turns may still call. Codex has the last word on that.
        for (const instanceId of pool.memberIds)
          yield* offer(choice, { instanceId, model: models[0]! });
      }
    }
    if (seats.size === 0)
      return yield* voiceError(
        thread.id,
        unusable > 0
          ? "No Codex account is ready. Install and sign in to Codex in Settings → Providers."
          : "Live voice needs a Codex account. Turn one on in Settings → Providers.",
      );
    return Array.from(seats.values())
      .toSorted((left, right) => left.rank - right.rank)
      .map(({ seat }) => seat);
  });

  const openSeat = Effect.fn("LiveVoiceService.openSeat")(function* (
    threadId: ThreadId,
    seat: Seat,
    failed: ReadonlySet<ProviderInstanceId>,
  ) {
    const { modelSelection } = seat;
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    // Switching the text provider releases its session, even on the call's own account.
    const providerSessionId = ProviderSessionId.make(
      `live-voice:${threadId}:${modelSelection.instanceId}`,
    );
    const runtimePolicy = yield* runtimePolicies.resolve({ thread, modelSelection });
    const live = yield* sessions.get(providerSessionId);
    const runtime = Option.isSome(live)
      ? live.value
      : yield* sessions.open({
          threadId,
          projectId: thread.projectId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          turnless: true,
        });
    if (runtime.driver !== "codex" || runtime.realtime === undefined) {
      return yield* voiceError(threadId, "This Codex version has no live voice.");
    }
    const loaded = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
      providerSessionId,
    });
    const nativeThreadId = loaded.nativeThreadRef?.nativeId;
    if (nativeThreadId == null) {
      return yield* voiceError(threadId, "The Codex thread has no native id.");
    }
    return {
      projectId: thread.projectId,
      seat,
      failed,
      realtime: runtime.realtime,
      providerSessionId,
      recreateThread: runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        providerSessionId,
        forceNewNativeThread: true,
      }),
      providerThread: loaded,
      nativeThreadId,
    } satisfies Binding;
  });

  /** Opens the best account that works. A sign-in can have ended since T3 last checked it. */
  const bind = Effect.fn("LiveVoiceService.bind")(function* (
    threadId: ThreadId,
    seats: ReadonlyArray<Seat>,
  ) {
    const failures = new Map<ProviderInstanceId, LiveVoiceRpcError>();
    for (const seat of seats) {
      const opened = yield* openSeat(threadId, seat, new Set(failures.keys())).pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not open the Codex thread.", cause)),
        Effect.result,
      );
      if (opened._tag === "Success") return opened.success;
      failures.set(seat.modelSelection.instanceId, opened.failure);
      yield* Effect.logWarning("A Codex account could not open a live voice call.", {
        threadId,
        providerInstanceId: seat.modelSelection.instanceId,
        cause: opened.failure,
      });
    }
    // The preferred account's failure is the one to act on.
    const [first] = failures.values();
    return yield* first ?? voiceError(threadId, "Could not open the Codex thread.");
  });

  /**
   * The account for the next call. One that was opened ahead of it is used only while it is still
   * the best choice, apart from accounts that did not open then. Caller holds the thread lock.
   */
  const bindingFor = Effect.fn("LiveVoiceService.bindingFor")(
    function* (threadId: ThreadId, requested: ProviderInstanceId | undefined) {
      const voice = voices.get(threadId) ?? { binding: null, call: null, preparedBy: null };
      voices.set(threadId, voice);
      if (voice.call !== null && voice.binding !== null) return { voice, binding: voice.binding };
      const prepared = voice.binding;
      voice.binding = null;
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      const seats = yield* resolveSeats(thread, requested);
      const best = seats.find(
        ({ modelSelection }) => prepared?.failed.has(modelSelection.instanceId) !== true,
      );
      voice.binding =
        prepared !== null &&
        best?.modelSelection.instanceId === prepared.seat.modelSelection.instanceId
          ? prepared
          : yield* bind(threadId, seats);
      return { voice, binding: voice.binding };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not open the Codex thread.", cause)),
        Effect.tapError(() =>
          Effect.sync(() => {
            const voice = voices.get(threadId);
            if (voice?.binding === null && voice.call === null) voices.delete(threadId);
          }),
        ),
      ),
  );

  /** Caller holds the thread lock. */
  const closeCall = Effect.fn("LiveVoiceService.closeCall")(function* (
    threadId: ThreadId,
    call: Call,
    end?: Parameters<typeof publishStatus>[3],
  ) {
    const voice = voices.get(threadId);
    if (voice?.call === call) voices.delete(threadId);
    yield* Scope.close(call.scope, Exit.void);
    const now = yield* Clock.currentTimeMillis;
    const unheard = Array.from(call.requests.values()).filter(({ handoffId }) => {
      const update = call.handoffs.get(handoffId);
      return (
        update?.done !== true ||
        (update.text !== "" &&
          // Codex goes on talking for a while to a phone that has lost its connection.
          (update.deliveredByServer !== true || end?.dropped === true) &&
          now - (call.returnedAt.get(handoffId) ?? now) <= UNHEARD_RESULT_MS)
      );
    });
    if (unheard.length > 0) owed.set(threadId, { handoffs: unheard, since: now });
    // Codex reports no end for a turn the call cut off, but it was said.
    const rows = call.transcript.end(now);
    yield* Effect.forEach(rows, (row) => saveRow(threadId, call, row));
    yield* publishStatus(threadId, call, "closed", end);
  });

  const stopProvider = (threadId: ThreadId, binding: Binding) =>
    binding.realtime.stop({ providerThreadId: binding.nativeThreadId }).pipe(
      Effect.timeoutOrElse({
        duration: STOP_TIMEOUT,
        orElse: () => Effect.fail(voiceError(threadId, "Codex did not confirm the call ended.")),
      }),
      Effect.mapError((cause) => voiceError(threadId, "Could not stop live voice.", cause)),
    );

  /** The call stops being current before anything unwinds, so no update can follow the stop. */
  const endProviderCall = (threadId: ThreadId, binding: Binding, call: Call) =>
    Effect.suspend(() => {
      if (isCurrent(threadId, call)) voices.delete(threadId);
      return Scope.close(call.followers, Exit.void);
    }).pipe(Effect.andThen(stopProvider(threadId, binding)));

  /** The provider ended the call on its own. */
  const endCall = (threadId: ThreadId, call: Call, error?: string) =>
    locks.withLock(
      threadId,
      Effect.suspend(() =>
        isCurrent(threadId, call)
          ? closeCall(threadId, call, { error, dropped: true })
          : Effect.void,
      ),
    );

  const updateHandoff = (threadId: ThreadId, call: Call, update: HandoffUpdate) =>
    Effect.suspend(() => {
      if (!isCurrent(threadId, call) || call.handoffs.get(update.handoffId)?.done === true)
        return Effect.void;
      call.handoffs.set(update.handoffId, update);
      return publish({ type: "handoff", threadId, callId: call.callId, ...update });
    });

  /**
   * Gives Codex an update for a call that is still current. "refused" means Codex certainly did
   * not take it; without an answer it may have. Neither ends the call.
   */
  const appendToCall = (
    threadId: ThreadId,
    call: Call,
    append: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>,
  ): Effect.Effect<AppendOutcome> => {
    const warn = (cause: unknown) =>
      Effect.logWarning("Codex did not confirm an update for a live voice call.", {
        threadId,
        cause,
      });
    return Effect.suspend(() => {
      if (!isCurrent(threadId, call)) return Effect.succeed("refused" as const);
      return append.pipe(
        Effect.as("taken" as const),
        Effect.catch((error) =>
          warn(error).pipe(
            Effect.as(
              error._tag === "ProviderAdapterProtocolError" && error.reason === "outcome_unknown"
                ? ("unknown" as const)
                : ("refused" as const),
            ),
          ),
        ),
        // Giving up only stops the wait. Codex can still have the request.
        Effect.timeoutOrElse({
          duration: APPEND_TIMEOUT,
          orElse: () => warn("No answer in time.").pipe(Effect.as("unknown" as const)),
        }),
        Effect.catchCause((cause) => warn(cause).pipe(Effect.as("unknown" as const))),
      );
    });
  };

  /**
   * Has Codex say a text over its own connection to the call, so it arrives while a locked phone
   * suspends the client. `rest` is what Codex did not confirm. Caller holds `call.giving`.
   */
  const speak = Effect.fnUntraced(function* (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    text: string,
  ): Effect.fn.Return<{ readonly outcome: AppendOutcome; readonly rest: string }> {
    const { appendSpeech } = binding.realtime;
    if (appendSpeech === undefined) return { outcome: "refused", rest: text };
    const pieces = splitLiveVoiceText(text);
    for (const [index, piece] of pieces.entries()) {
      const outcome = yield* appendToCall(
        threadId,
        call,
        appendSpeech({ providerThreadId: binding.nativeThreadId, text: piece }),
      );
      if (outcome !== "taken") return { outcome, rest: pieces.slice(index).join("") };
    }
    return { outcome: "taken", rest: "" };
  });

  /** Returns a handoff's result to the call. Caller holds `call.giving`. */
  const returnResult = Effect.fnUntraced(function* (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    handoff: Handoff,
    result: string,
    status: "ok" | "failed" | "timeout" | "cancelled" | "error",
    run?: OrchestrationV2Run,
  ) {
    const { handoffId, request, routing, receivedAt } = handoff;
    const text = result === "" ? "" : describeResult(request, result);
    const { rest } = text === "" ? { rest: "" } : yield* speak(threadId, call, binding, text);
    const now = yield* Clock.currentTimeMillis;
    call.returnedAt.set(handoffId, now);
    if (routing && !routing.completed) {
      routing.completed = true;
      const selection = run?.modelSelection;
      const effort = selection?.options?.find(({ id }) =>
        ["reasoningEffort", "effort", "effortLevel", "reasoning_effort", "variant"].includes(id),
      )?.value;
      yield* Effect.logInfo("live_voice.handoff.completed", {
        handoffId: scrubModelId(handoffId) ?? null,
        threadId,
        turnId: run?.id ?? routing.turnId ?? null,
        status,
        agentTurnMs:
          run?.startedAt && run.completedAt
            ? DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(run.startedAt)
            : null,
        handoffToSpeechAckMs: rest === "" && text !== "" ? now - receivedAt : null,
        provider: selection ? (scrubModelId(selection.instanceId) ?? null) : null,
        model: selection ? (scrubModelId(selection.model) ?? null) : null,
        effort:
          typeof effort === "string" &&
          /^(none|minimal|low|medium|high|xhigh|max|ultrathink|ultracode|brutal)$/.test(effort)
            ? effort
            : null,
        serviceTier: selection ? resolveProviderTurnServiceTier(selection) : null,
      });
    }
    // A client that is awake sends what Codex did not confirm. Hearing a piece twice is better than
    // a result nobody hears.
    const undelivered = rest === text ? result : rest;
    yield* updateHandoff(threadId, call, {
      handoffId,
      kind: "handoff",
      text: rest === "" ? result : undelivered,
      done: true,
      phase: "done",
      ...(rest === "" && text !== "" ? { deliveredByServer: true } : {}),
    });
  });

  /** The run a message sits on now, and whether that run took it if it was sent as a steer. */
  const readPlace = Effect.fnUntraced(function* (threadId: ThreadId, messageId: MessageId) {
    const { messages, turnItems } = yield* threads.getThreadRecords(
      threadId,
      ["messages", "turnItems"],
      { messageIds: [messageId], firstUserMessageItemForMessageId: messageId },
    );
    const deliveries = yield* threads.getSteerDeliveries(threadId, turnItems);
    return { runId: messages[0]?.runId ?? null, delivery: deliveries.get(messageId) };
  });

  /** The prompts of a run, and whether it took the ones sent as steers. */
  const readPrompts = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { runs, turnItems } = yield* threads.getThreadRecords(threadId, ["runs", "turnItems"], {
      runIds: [runId],
      turnItemRunIds: [runId],
      turnItemTypes: ["user_message"],
    });
    return {
      run: runs[0],
      messageIds: turnItems.flatMap((item) =>
        item.type === "user_message" ? [item.messageId] : [],
      ),
      deliveries: yield* threads.getSteerDeliveries(threadId, turnItems),
    };
  });

  /**
   * Waits until `done` holds, checking when these messages' steers settle and whenever their rows
   * change. A steer that runs out of retries settles without any event.
   */
  const awaitSteers = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    messageIds: ReadonlyArray<MessageId>,
    done: Effect.Effect<boolean, Orchestrator.OrchestratorV2Error>,
  ) {
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    if (yield* done) return;
    yield* Stream.mergeAll(
      [
        ...messageIds.map((messageId) =>
          Stream.fromEffect(threads.awaitActiveSteerDelivery(threadId, { messageId, runId })),
        ),
        threads
          .streamStoredEventsFrom({ threadId, afterSequence, eventType: "turn-item.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "user_message" &&
                messageIds.includes(event.payload.messageId),
            ),
            Stream.map(() => undefined),
          ),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Stream.mapEffect(() => done),
      Stream.filter((settled) => settled),
      Stream.runHead,
    );
  });

  /**
   * The run that executed a message, once it ends, or "unread" as soon as no run will. A declined
   * or unread steer moves to its own run, and a queued message can move into a running one, so the
   * run it was sent to may not be the run that answers it.
   */
  const awaitExecution = Effect.fnUntraced(function* (
    projectId: ProjectId,
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    while (true) {
      const { runId } = yield* readPlace(threadId, messageId);
      if (runId === null) return null;
      const placeIs = (done: (place: Effect.Success<ReturnType<typeof readPlace>>) => boolean) =>
        awaitSteers(
          threadId,
          runId,
          [messageId],
          readPlace(threadId, messageId).pipe(
            Effect.map((place) => place.runId !== runId || done(place)),
          ),
        );
      const ended = yield* Effect.raceFirst(
        threads.waitForThread({ projectId, threadId, runId, timeoutMs: HANDOFF_WAIT_MS }),
        // The turn can run long after it refused the message, or the message left it.
        placeIs(({ delivery }) => delivery === "undelivered").pipe(Effect.as("left" as const)),
      );
      if (ended !== "left") {
        if (ended.run === null || ended.timedOut) return null;
        yield* placeIs(({ delivery }) => delivery !== "pending").pipe(
          Effect.timeoutOption(HANDOFF_SETTLE_WAIT),
        );
      }
      const place = yield* readPlace(threadId, messageId);
      if (place.runId !== runId) continue;
      if (place.delivery === "undelivered") return "unread" as const;
      if (ended === "left") continue;
      return place.delivery === "pending" ? ("unread" as const) : ended.run;
    }
  });

  const moveStage = Effect.fn("LiveVoiceService.moveStage")(function* (
    threadId: ThreadId,
    call: Call,
    handoff: Handoff,
  ): Effect.fn.Return<NonNullable<Handoff["routing"]>> {
    if (handoff.routing) return handoff.routing;
    const { messageId, request, receivedAt } = handoff;
    const { decision, details } = yield* decisions.decide(threadId, request);
    const handoffToDecisionsMs = details.decisionsEnabled
      ? (yield* Clock.currentTimeMillis) - receivedAt
      : null;
    // Finish recording the move before a dropped call can pass this request to a new call.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const applied = decision && (yield* Effect.result(decision.apply));
        const moved = applied?._tag === "Success";
        const skipReason =
          applied?._tag === "Failure"
            ? applied.failure._tag === "StageChangedError"
              ? "stale_revision"
              : "stage_error"
            : details.skipReason;
        const confirmation =
          moved && decision && !decision.needsAgent ? decision.confirmation : null;
        handoff.routing = {
          details: { ...details, skipReason },
          handoffToDecisionsMs,
          handoffToStageApplyMs: moved ? (yield* Clock.currentTimeMillis) - receivedAt : null,
          confirmation,
        };
        if (confirmation !== null)
          yield* saveRow(threadId, call, { messageId, role: "user", text: request });
        return handoff.routing;
      }),
    );
  });

  const dispatchHandoff = Effect.fn("LiveVoiceService.dispatchHandoff")(function* (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    handoff: Handoff,
  ) {
    const { messageId } = handoff;
    // Deterministic, so a replayed or owed request reuses the run it already started.
    const commandId = liveVoiceHandoffMessageId(threadId, handoff.handoffId);
    let modelSelection: ModelSelection | undefined;
    const config = call.handoffConfig;
    if (config !== undefined) {
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      // The orchestrator validates these like any client change; the turn clamps them.
      if (thread.runtimeMode !== config.runtimeMode) {
        yield* threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`${commandId}:runtime-mode`),
          threadId,
          runtimeMode: config.runtimeMode,
        });
      }
      if (thread.interactionMode !== config.interactionMode) {
        yield* threads.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make(`${commandId}:interaction-mode`),
          threadId,
          interactionMode: config.interactionMode,
        });
      }
    }
    // Decisions and permission updates can take time. Resolve the latest pick just before sending.
    while (call.handoffConfig) {
      const pick = call.handoffConfig;
      if (pick.checkedThrough === null) break;
      const { changed, throughSequence } = yield* selectionChangedSince(
        threads,
        threadId,
        pick.checkedThrough,
      );
      if (pick !== call.handoffConfig) continue;
      pick.checkedThrough = changed ? null : throughSequence;
      if (!changed) modelSelection = pick.modelSelection;
      break;
    }
    return yield* threads.sendToThread({
      projectId: binding.projectId,
      commandId: CommandId.make(commandId),
      threadId,
      messageId,
      text: handoff.request,
      attachments: [],
      ...(modelSelection === undefined ? {} : { modelSelection }),
      mode: "auto",
      // The user's own words, whether a row of theirs moves into the run or this adds one.
      createdBy: "user",
      creationSource: "web",
    });
  });

  const runHandoff = Effect.fn("LiveVoiceService.runHandoff")(function* (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    handoff: Handoff,
  ) {
    const { messageId } = handoff;
    const routing = yield* moveStage(threadId, call, handoff);
    const logRoute = Effect.fnUntraced(function* (turnId?: RunId) {
      if (turnId) routing.turnId = turnId;
      if (routing.logged) return;
      routing.logged = true;
      const { details, handoffToDecisionsMs, handoffToStageApplyMs, confirmation } = routing;
      yield* Effect.logInfo("live_voice.handoff.routed", {
        handoffId: scrubModelId(handoff.handoffId) ?? null,
        threadId,
        turnId: turnId ?? null,
        ...details,
        route:
          confirmation !== null
            ? "stage_only"
            : handoffToStageApplyMs === null
              ? "agent_only"
              : "both",
        ...(handoffToDecisionsMs === null ? {} : { handoffToDecisionsMs }),
        handoffToStageApplyMs,
        handoffToAgentDispatchMs: turnId
          ? (yield* Clock.currentTimeMillis) - handoff.receivedAt
          : null,
      });
    });
    let completedRun: OrchestrationV2Run | undefined;
    const finish = (text: string, status?: "timeout" | "cancelled") =>
      returnResult(
        threadId,
        call,
        binding,
        handoff,
        text,
        status ??
          (completedRun === undefined || completedRun.status === "completed"
            ? "ok"
            : completedRun.status === "failed"
              ? "failed"
              : "cancelled"),
        completedRun,
      );
    if (routing.confirmation !== null) {
      yield* logRoute();
      return yield* call.giving.withPermits(1)(finish(routing.confirmation));
    }
    yield* dispatchHandoff(threadId, call, binding, handoff).pipe(
      Effect.onExit((exit) => logRoute(Exit.isSuccess(exit) ? exit.value.run.id : undefined)),
    );
    yield* updateHandoff(threadId, call, {
      handoffId: handoff.handoffId,
      kind: "handoff",
      text: "",
      done: false,
      phase: "working",
    });
    const executed = yield* awaitExecution(binding.projectId, threadId, messageId).pipe(
      Effect.timeoutOption(HANDOFF_WAIT_MS),
    );
    if (Option.isNone(executed) || executed.value === null)
      return yield* call.giving.withPermits(1)(
        finish("T3 is still working on that. The result will be in the thread.", "timeout"),
      );
    if (executed.value === "unread")
      return yield* call.giving.withPermits(1)(
        finish("T3 did not get to that request. Ask again if you still need it.", "cancelled"),
      );
    const run = executed.value;
    completedRun = run;
    const { messages, turnItems } = yield* threads.getProjectThreadRecords(
      { projectId: binding.projectId, threadId },
      ["messages", "turnItems"],
      {
        messageRunIds: [run.id],
        messageRoles: ["assistant"],
        turnItemRunIds: [run.id],
        turnItemTypes: ["assistant_message"],
      },
    );
    const answer = finalAnswer(messages, turnItems);
    if (answer === undefined)
      return yield* call.giving.withPermits(1)(
        finish(
          run.status === "completed"
            ? "T3 finished without a summary."
            : `T3 finished with status ${run.status}.`,
        ),
      );
    yield* call.giving.withPermits(1)(
      Effect.gen(function* () {
        if (call.returnedAnswers.has(answer.id)) return yield* finish("");
        // A steer can be confirmed long after its turn ended and was shared as a typed one. A call
        // that started with an owed answer in its context has not said it.
        if (handoff.owed !== true && call.knownMessages.has(answer.id))
          return yield* finish(
            "T3 handled that together with the typed request. Its answer is already in this conversation.",
          );
        call.knownMessages.add(answer.id);
        call.returnedAnswers.add(answer.id);
        call.transcript.willReadBack(answer.text, yield* Clock.currentTimeMillis);
        yield* finish(describeAnswer(answer.text.trim()));
      }),
    );
  });

  /** Has the thread do the work and the call say the result, whatever comes of it. */
  const followHandoff = (threadId: ThreadId, call: Call, binding: Binding, handoff: Handoff) =>
    Effect.suspend(() => {
      call.requests.set(handoff.messageId, handoff);
      call.knownMessages.add(handoff.messageId);
      return updateHandoff(threadId, call, {
        handoffId: handoff.handoffId,
        kind: "handoff",
        text: "",
        done: false,
        phase: "queued",
      });
    }).pipe(
      Effect.andThen(
        runHandoff(threadId, call, binding, handoff).pipe(
          Effect.catchCause((cause) =>
            call.giving.withPermits(1)(
              returnResult(
                threadId,
                call,
                binding,
                handoff,
                `T3 could not complete that request. ${causeMessage(cause) ?? ""}`.trim(),
                "error",
              ),
            ),
          ),
          Effect.forkIn(call.scope),
        ),
      ),
      Effect.asVoid,
    );

  /** Before the answer arrives, start() owns cleanup and reports `message`. */
  const endedByProvider = (threadId: ThreadId, call: Call, message: string, error?: string) =>
    Deferred.fail(call.answer, voiceError(threadId, message)).pipe(
      Effect.flatMap((failedStart) =>
        failedStart
          ? Effect.void
          : endCall(threadId, call, error).pipe(Effect.forkIn(serviceScope), Effect.asVoid),
      ),
    );

  const handleRealtimeEvent = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    event: ProviderAdapter.ProviderAdapterRealtimeEvent,
  ): Effect.Effect<void> => {
    if (event.threadId !== binding.nativeThreadId) return Effect.void;
    switch (event.type) {
      case "sdp":
        return Deferred.succeed(call.answer, event.answerSdp).pipe(Effect.asVoid);
      case "transcript": {
        const { role, text, done } = event;
        const heard = { type: "transcript", threadId, callId: call.callId, role } as const;
        return Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => {
            const row = done
              ? call.transcript.finish(role, text, at)
              : call.transcript.hear(role, text, at);
            const said = done ? Effect.void : publish({ ...heard, text, done: false });
            if (row === null)
              // Nothing new, so clients drop the phrase they were showing.
              return done ? publish({ ...heard, text: "", done: true }) : said;
            return saveRow(threadId, call, row).pipe(
              Effect.andThen(
                publish({ ...heard, text: row.text, done: true, messageId: row.messageId }),
              ),
              Effect.andThen(said),
            );
          }),
        );
      }
      case "item": {
        const handoff = readRealtimeHandoff(event.item);
        if (handoff === null || call.handoffs.has(handoff.handoffId)) return Effect.void;
        const { handoffId } = handoff;
        return Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => {
            const requested = call.transcript.request(handoff.request, at);
            // The request it repeats returns the answer.
            if (requested.type === "repeat")
              return updateHandoff(threadId, call, {
                handoffId,
                kind: "handoff",
                text: "",
                done: true,
                phase: "done",
              });
            const request = {
              handoffId,
              messageId: requested.messageId ?? liveVoiceHandoffMessageId(threadId, handoffId),
              request: requested.text,
              receivedAt: at,
            };
            return Effect.all(
              [
                publish({
                  type: "transcript",
                  threadId,
                  callId: call.callId,
                  role: "user",
                  text: request.request,
                  done: true,
                  messageId: request.messageId,
                }),
                followHandoff(threadId, call, binding, request),
              ],
              { discard: true },
            );
          }),
        );
      }
      case "error":
        if (call.status !== "active" || !isContextAppendError(event.message))
          return endedByProvider(threadId, call, event.message, event.message);
        return Clock.currentTimeMillis.pipe(
          Effect.tap((at) =>
            Effect.sync(() => {
              call.refusedText = { message: event.message, at };
            }),
          ),
          Effect.andThen(
            Effect.logWarning("Codex refused text added to a live voice call.", {
              threadId,
              cause: event.message,
            }),
          ),
        );
      case "closed":
        return Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => {
            const { refusedText } = call;
            const specific =
              event.reason !== undefined && !UNSPECIFIC_CLOSE_REASONS.has(event.reason);
            const caused =
              refusedText !== null &&
              !specific &&
              now - refusedText.at <= REFUSED_TEXT_CLOSE_WINDOW_MS;
            return endedByProvider(
              threadId,
              call,
              event.reason ?? "Codex ended the call.",
              caused ? refusedText.message : undefined,
            );
          }),
        );
    }
  };

  const prepare: LiveVoiceServiceShape["prepare"] = Effect.fn("LiveVoiceService.prepare")(
    function* (input) {
      yield* locks.withLock(
        input.threadId,
        Effect.gen(function* () {
          const { voice } = yield* bindingFor(input.threadId, input.providerInstanceId);
          if (voice.call === null) voice.preparedBy = input.attemptId;
        }),
      );
      return { prepared: true };
    },
    Effect.scoped,
  );

  const configure: LiveVoiceServiceShape["configure"] = Effect.fn("LiveVoiceService.configure")(
    function* (input) {
      return yield* locks.withLock(
        input.threadId,
        Effect.gen(function* () {
          const call = voices.get(input.threadId)?.call;
          if (call == null) return { configured: false };
          const previous = call.handoffConfig;
          const config = input.handoffConfig;
          if (previous && modelSelectionsEqual(previous.modelSelection, config.modelSelection)) {
            call.handoffConfig = { ...previous, ...config };
            return { configured: true };
          }
          const checkedThrough = yield* threads
            .getThreadEventSequence(input.threadId)
            .pipe(
              Effect.mapError((cause) =>
                voiceError(input.threadId, "Could not read the thread.", cause),
              ),
            );
          call.handoffConfig = { ...config, checkedThrough };
          recordComposerPick(input.threadId);
          return { configured: true };
        }),
      );
    },
  );

  const sendText: LiveVoiceServiceShape["sendText"] = Effect.fn("LiveVoiceService.sendText")(
    function* ({ threadId, text, attemptId }) {
      const { binding, call } = voices.get(threadId) ?? {};
      if (call == null || binding == null || call.status !== "active")
        return yield* voiceError(threadId, "There is no live call on this thread.");
      const { appendText } = binding.realtime;
      if (appendText === undefined)
        return yield* voiceError(threadId, "This Codex version takes no text during a call.");
      const attempt = attemptId ?? (yield* random.uuidV4());
      const messageId = liveVoiceTypedMessageId(attempt);
      const deliver = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // An earlier call may have taken it, and this one then started with it in its context.
          const { messages } = yield* threads
            .getThreadRecords(threadId, ["messages"], { messageIds: [messageId] })
            .pipe(
              Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
            );
          if (messages.length > 0) return { messageId };
          if (!call.heardTyped.has(attempt)) {
            const outcome = yield* restore(
              appendToCall(
                threadId,
                call,
                appendText({
                  providerThreadId: binding.nativeThreadId,
                  role: "user",
                  text: boundAppendText(text),
                }),
              ),
            );
            if (outcome === "refused")
              return yield* voiceError(threadId, "The call did not take that message.");
            call.heardTyped.add(attempt);
            call.transcript.remember(messageId, text, yield* Clock.currentTimeMillis);
          }
          // Only what a call has, or may have, is part of the conversation. Ending the call now
          // must not lose it.
          yield* threads
            .dispatch({
              type: "voice.transcript.append",
              commandId: CommandId.make(messageId),
              threadId,
              messageId,
              role: "user",
              text,
            })
            .pipe(
              Effect.mapError((cause) =>
                voiceError(threadId, "Could not save the message.", cause),
              ),
            );
          return { messageId };
        }),
      );
      // A client that drops off meanwhile must not leave the message heard but unsaved.
      const delivery = yield* call.typing.withPermits(1)(deliver).pipe(Effect.forkIn(call.scope));
      const delivered = yield* Fiber.await(delivery);
      return yield* Exit.hasInterrupts(delivered)
        ? voiceError(threadId, "The call ended before it took that message.")
        : delivered;
    },
  );

  /** Native subagent results reach the call as check-ins it can speak or queue. */
  const followCheckIns = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    afterSequence: number,
  ) =>
    threads.streamStoredEventsFrom({ threadId, afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.runForEach(
        Effect.fnUntraced(function* ({ event }) {
          if (event.type !== "subagent.updated") return;
          const subagent = event.payload;
          const handoffId = `subagent:${subagent.id}`;
          if (!FINISHED_SUBAGENT_STATUSES.has(subagent.status) || call.handoffs.has(handoffId))
            return;
          const text = boundAppendText(describeCheckIn(subagent));
          const { outcome, rest } = yield* call.giving.withPermits(1)(
            speak(threadId, call, binding, text),
          );
          yield* updateHandoff(threadId, call, {
            handoffId,
            kind: "checkin",
            text: outcome === "refused" ? rest : text,
            done: true,
            // Nobody asked for it, so one that may have been spoken is not worth hearing twice.
            ...(outcome === "refused" ? {} : { deliveredByServer: true }),
          });
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Live voice check-ins stopped.", { threadId, cause }),
      ),
    );

  /** Whether a handoff of this call returns the run's answer, also through a restart. */
  const answersHandoff = Effect.fnUntraced(function* (
    threadId: ThreadId,
    call: Call,
    prompts: Effect.Success<ReturnType<typeof readPrompts>>,
  ) {
    const chain = [prompts];
    for (const { run, messageIds, deliveries } of chain) {
      const read = messageIds.some(
        // A steer still pending after its turn ended was not read by it.
        (id) => call.requests.has(id) && (deliveries.get(id) ?? "read") === "read",
      );
      if (read) return true;
      const source = run?.restartContinuationOfRunId ?? run?.safeguardsContinuationOfRunId;
      if (source !== undefined) chain.push(yield* readPrompts(threadId, source));
    }
    return false;
  });

  /** Gives the call one completed turn, unless a handoff returns its answer. */
  const shareTurn = Effect.fnUntraced(
    function* (threadId: ThreadId, call: Call, binding: Binding, runId: RunId) {
      const providerThreadId = binding.nativeThreadId;
      const { appendText } = binding.realtime;
      const isPending = (delivery: string) => delivery === "pending";
      const sent = yield* readPrompts(threadId, runId);
      // An unread steer leaves only after the run ends. Until then it looks answered by this run.
      yield* awaitSteers(
        threadId,
        runId,
        sent.messageIds,
        readPrompts(threadId, runId).pipe(
          Effect.map(({ deliveries }) => !Array.from(deliveries.values()).some(isPending)),
        ),
      ).pipe(Effect.timeoutOption(SHARE_SETTLE_WAIT));
      const prompts = yield* readPrompts(threadId, runId);
      const handedOff = yield* answersHandoff(threadId, call, prompts);
      yield* call.giving.withPermits(1)(
        Effect.gen(function* () {
          // Read last and sent in one piece: undoing or clearing the turn must not leave half of it.
          const records = yield* threads.getThreadRecords(
            threadId,
            ["messages", "runs", "turnItems"],
            {
              messageRunIds: [runId],
              messageRoles: ["user", "assistant"],
              turnItemRunIds: [runId],
              turnItemTypes: ["user_message", "assistant_message"],
            },
          );
          const turn = settledConversation(records, prompts.deliveries).filter(
            ({ id, role }) => !call.knownMessages.has(id) && !(handedOff && role === "assistant"),
          );
          if (turn.length === 0) return;
          const answer = turn.findLast(({ role }) => role === "assistant");
          const sharedImage = records.messages.some(
            ({ role, attachments }) =>
              role === "user" && attachments.some(({ type }) => type === "image"),
          );
          // Asked for on a call that a server restart ended, which left nothing owed.
          const asked = turn.findLast(
            ({ id, role }) => role === "user" && isLiveVoiceMessageId(id),
          );
          const speech =
            answer === undefined
              ? undefined
              : asked !== undefined
                ? describeResult(asked.text, describeAnswer(answer.text))
                : sharedImage
                  ? // The call cannot see an image, so it waits to hear what the thread made of it.
                    describeImageAnswer(answer.text)
                  : undefined;
          let outcome: AppendOutcome = "refused";
          if (answer !== undefined && speech !== undefined) {
            call.transcript.willReadBack(answer.text, yield* Clock.currentTimeMillis);
            outcome = (yield* speak(threadId, call, binding, speech)).outcome;
          }
          if (outcome === "refused" && appendText !== undefined)
            outcome = yield* appendToCall(
              threadId,
              call,
              appendText({
                providerThreadId,
                role: "developer",
                text: speech === undefined ? describeTurn(turn) : boundAppendText(speech),
              }),
            );
          // Without Codex's word that it has the answer, a handoff that returns it still has to.
          if (outcome === "taken") for (const { id } of turn) call.knownMessages.add(id);
        }),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not share a finished turn with a live voice call.", {
            threadId,
            cause,
          }),
        ),
      ),
  );

  /**
   * Turns typed during the call reach it once they complete, so the request always arrives with
   * its answer. Spoken phrases have no run, and a handoff returns its own answer.
   */
  const followTypedTurns = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    afterSequence: number,
  ) => {
    const { appendSpeech, appendText } = binding.realtime;
    if (appendText === undefined && appendSpeech === undefined) return Effect.void;
    const shared = new Set<RunId>();
    return threads
      .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
      .pipe(
        Stream.runForEach(({ event }) => {
          if (event.type !== "run.updated" || event.payload.status !== "completed")
            return Effect.void;
          const { id } = event.payload;
          if (shared.has(id)) return Effect.void;
          shared.add(id);
          return shareTurn(threadId, call, binding, id);
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Live voice stopped following typed turns.", { threadId, cause }),
        ),
      );
  };

  const startRealtime = Effect.fn("LiveVoiceService.startRealtime")(
    function* (
      threadId: ThreadId,
      binding: Binding,
      input: LiveVoiceStartInput,
      context: ReadonlyArray<LiveVoiceContextMessage>,
    ) {
      const model = input.model ?? (yield* settings.getSettings).liveVoiceModel;
      const request = {
        offerSdp: input.offerSdp,
        ...(model === null ? {} : { model }),
        ...(context.length === 0
          ? {}
          : { initialItems: context.map(({ role, text }) => ({ role, text })) }),
      };
      const first = yield* Effect.result(
        binding.realtime.start({ ...request, providerThreadId: binding.nativeThreadId }),
      );
      if (first._tag === "Success") return;
      if (!isMissingThreadError(causeMessage(first.failure) ?? "")) return yield* first.failure;
      const providerThread = yield* binding.recreateThread;
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId == null)
        return yield* voiceError(threadId, "The Codex thread has no native id.");
      binding.providerThread = providerThread;
      binding.nativeThreadId = nativeThreadId;
      yield* binding.realtime.start({ ...request, providerThreadId: nativeThreadId });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) =>
          voiceError(threadId, "Codex could not start live voice.", cause),
        ),
      ),
  );

  /** Starts the call and waits for its answer, without the context if this Codex refuses that. */
  const negotiate = (
    threadId: ThreadId,
    call: Call,
    binding: Binding,
    input: LiveVoiceStartInput,
    context: ReadonlyArray<LiveVoiceContextMessage>,
  ): Effect.Effect<string, LiveVoiceRpcError> =>
    startRealtime(threadId, binding, input, context).pipe(
      // Codex accepts the request before it checks the items, so a refusal can be either failure.
      Effect.andThen(Effect.suspend(() => Deferred.await(call.answer))),
      Effect.tap(() =>
        Effect.sync(() => {
          for (const { id } of context) call.knownMessages.add(id);
        }),
      ),
      Effect.catchIf(
        (error) => context.length > 0 && isInitialItemsError(error.message),
        Effect.fnUntraced(function* (error) {
          yield* Effect.logWarning("Codex refused the live voice context.", { threadId, error });
          call.answer = yield* Deferred.make<string, LiveVoiceRpcError>();
          return yield* negotiate(threadId, call, binding, input, []);
        }),
      ),
    );

  const readStartup = Effect.fn("LiveVoiceService.readStartup")(
    function* (threadId: ThreadId) {
      // Taken first, so a turn or subagent that ends while the call connects still reaches it.
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      // One read, so a prompt edited just before its turn completed cannot pass for the one that ran.
      const { messages, runs } = yield* threads.getThreadRecords(threadId, ["messages", "runs"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: STARTUP_READ_LIMIT,
      });
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: Array.from(
          new Set(messages.flatMap(({ runId }) => (runId === null ? [] : [runId]))),
        ),
        turnItemTypes: ["user_message", "assistant_message"],
      });
      const deliveries = yield* threads.getSteerDeliveries(threadId, turnItems);
      const context = startupContext({ messages, runs, turnItems }, deliveries);
      const last = context.at(-1);
      // The new call answers what the last one left open, often by handing it over.
      const unanswered = messages.find(
        ({ id, role, runId }) =>
          id === last?.id && role === "user" && runId === null && isLiveVoiceMessageId(id),
      );
      return { afterSequence, context, unanswered };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
      ),
  );

  const start: LiveVoiceServiceShape["start"] = Effect.fn("LiveVoiceService.start")(
    function* (input) {
      const threadId = input.threadId;
      return yield* locks.withLock(
        threadId,
        Effect.gen(function* () {
          const previous = voices.get(threadId);
          if (previous?.call != null && previous.binding !== null) {
            const replaced = previous.call;
            if (input.rejoinOf !== undefined && input.rejoinOf !== replaced.callId)
              return yield* voiceError(
                threadId,
                "This thread is on a call on another device. End that one first.",
              );
            yield* endProviderCall(threadId, previous.binding, replaced).pipe(Effect.ignore);
            // Without a network, the client could not say that its call dropped.
            yield* closeCall(
              threadId,
              replaced,
              input.rejoinOf === undefined ? undefined : { dropped: true },
            );
          }
          const { voice, binding } = yield* bindingFor(threadId, input.providerInstanceId);
          const { afterSequence, context, unanswered } = yield* readStartup(threadId);
          const scope = yield* Scope.fork(serviceScope);
          const callId = yield* random.uuidV4();
          let said = 0;
          const call: Call = {
            attemptId: input.attemptId,
            callId,
            providerInstanceId: binding.seat.modelSelection.instanceId,
            scope,
            followers: yield* Scope.fork(scope),
            answer: yield* Deferred.make<string, LiveVoiceRpcError>(),
            handoffConfig: input.handoffConfig && {
              ...input.handoffConfig,
              checkedThrough: afterSequence,
            },
            handoffs: new Map(),
            knownMessages: new Set(),
            requests: new Map(),
            returnedAnswers: new Set(),
            returnedAt: new Map(),
            transcript: new LiveVoiceTranscript(() => liveVoiceMessageId(callId, (said += 1))),
            saves: 0,
            heardTyped: new Set(),
            typing: yield* Semaphore.make(1),
            refusedText: null,
            giving: yield* Semaphore.make(1),
            status: "starting",
          };
          const now = yield* Clock.currentTimeMillis;
          const left = owed.get(threadId);
          const unheard =
            left === undefined || now - left.since > OWED_RESULT_MS ? [] : left.handoffs;
          for (const { messageId, request } of unheard)
            call.transcript.remember(messageId, request, now, true);
          if (
            unanswered !== undefined &&
            !unheard.some(({ messageId }) => messageId === unanswered.id)
          )
            call.transcript.remember(unanswered.id, unanswered.text, now);
          voice.preparedBy = null;
          voice.call = call;
          if (input.handoffConfig) recordComposerPick(threadId);
          const realtimeEvents = yield* binding.realtime.subscribe.pipe(Scope.provide(call.scope));
          yield* Stream.runForEach(realtimeEvents, (event) =>
            handleRealtimeEvent(threadId, call, binding, event),
          ).pipe(Effect.forkIn(call.scope));
          yield* publishStatus(threadId, call, "starting");
          const answerSdp = yield* negotiate(threadId, call, binding, input, context).pipe(
            Effect.timeoutOrElse({
              duration: ANSWER_TIMEOUT,
              orElse: () =>
                Effect.fail(voiceError(threadId, "Codex did not return a WebRTC answer.")),
            }),
            Effect.tapError((error) =>
              endProviderCall(threadId, binding, call).pipe(
                Effect.ignore,
                Effect.andThen(closeCall(threadId, call, { error: error.message })),
              ),
            ),
          );
          // Like a running turn, a call keeps its provider session and thread loaded.
          yield* sessions
            .keepAlive({
              providerSessionId: binding.providerSessionId,
              providerThreadId: binding.providerThread.id,
              key: `live-voice:${call.callId}`,
            })
            .pipe(Scope.provide(call.scope));
          for (const follow of [followCheckIns, followTypedTurns]) {
            yield* follow(threadId, call, binding, afterSequence).pipe(
              Effect.forkIn(call.followers),
            );
          }
          call.status = "active";
          yield* publishStatus(threadId, call, "active");
          // Only now, so that a call that could not start leaves them to the next one.
          owed.delete(threadId);
          for (const handoff of unheard)
            yield* followHandoff(threadId, call, binding, { ...handoff, owed: true });
          return { callId: call.callId, answerSdp };
        }),
      );
    },
    // Another thread's open cannot replace a session opened here before `keepAlive` holds it.
    Effect.scoped,
  );

  const stop: LiveVoiceServiceShape["stop"] = Effect.fn("LiveVoiceService.stop")(function* (input) {
    const threadId = input.threadId;
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        const voice = voices.get(threadId);
        if (voice === undefined) return { stopped: false };
        const { binding, call } = voice;
        if (call === null && voice.preparedBy === input.attemptId) voices.delete(threadId);
        if (binding === null || call?.attemptId !== input.attemptId) return { stopped: false };
        voices.delete(threadId);
        call.status = "stopping";
        yield* publishStatus(threadId, call, "stopping");
        const stopped = yield* Effect.result(endProviderCall(threadId, binding, call));
        const error = stopped._tag === "Failure" ? stopped.failure : undefined;
        yield* closeCall(threadId, call, {
          error: error?.message,
          ...(input.dropped === true ? { dropped: true } : {}),
        });
        if (error !== undefined) return yield* error;
        return { stopped: true };
      }),
    );
  });

  const subscribe: LiveVoiceServiceShape["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(events);
      const snapshot: LiveVoiceEvent = {
        type: "snapshot",
        calls: Array.from(voices).flatMap(([threadId, { call }]) =>
          call === null
            ? []
            : [
                {
                  threadId,
                  callId: call.callId,
                  status: call.status,
                  providerInstanceId: call.providerInstanceId,
                  handoffs: Array.from(call.handoffs.values()),
                },
              ],
        ),
      };
      return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription));
    }),
  );

  return LiveVoiceService.of({
    prepare,
    configure,
    start,
    stop,
    sendText,
    subscribe,
    composerRevision: (threadId) => composerRevisions.get(threadId),
  });
});

export const layer = Layer.effect(LiveVoiceService, make);
