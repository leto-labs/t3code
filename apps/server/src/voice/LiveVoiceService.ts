import { modelSelectionsEqual } from "@t3tools/shared/model";
import type { LiveVoiceModelPick } from "@t3tools/contracts/liveVoice";
import {
  CommandId,
  ProviderSessionId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isLiveVoiceMessageId,
  liveVoiceAccountReadiness,
  liveVoiceEventName,
  liveVoiceHandoffMessageId,
  liveVoiceMessageId,
  LiveVoiceRpcError,
  LIVE_VOICE_MAX_CUES,
  liveVoiceTypedMessageId,
  type LiveVoiceCallStatus,
  type LiveVoiceConfigureInput,
  type LiveVoiceCueTiming,
  type LiveVoiceHandoffConfig,
  type LiveVoiceHandoffPhase,
  type LiveVoiceHandoffTiming,
  type LiveVoiceEvent,
  type LiveVoicePrepareInput,
  type LiveVoicePresentInput,
  type LiveVoicePresentResult,
  type LiveVoiceRefreshContextInput,
  type LiveVoiceRefreshContextResult,
  type LiveVoiceReportTimingInput,
  type LiveVoiceReportTimingResult,
  type LiveVoiceSendTextInput,
  type LiveVoiceSendTextResult,
  type LiveVoiceStartInput,
  type LiveVoiceStartResult,
  type LiveVoiceStopInput,
  type LiveVoiceSwitchThreadInput,
  type LiveVoiceSwitchThreadResult,
  type LiveVoiceThread,
} from "@t3tools/contracts/liveVoice";
import { PREFERRED_DEFAULT_CODEX_MODELS } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { StageSnapshot } from "@t3tools/contracts/stage";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { readAutoPools, resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  isLiveVoiceBackchannel,
  isLiveVoiceHum,
  mayBeLiveVoiceBackchannel,
  normalizeLiveVoiceCommand,
  splitLiveVoiceText,
} from "@t3tools/shared/liveVoiceText";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveProviderTurnServiceTier } from "@t3tools/provider-core/server/turnTiming";
import { scrubModelId } from "@t3tools/shared/telemetryScrub";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { applyStageStep } from "../stage/stageCue.ts";
import * as StageService from "../stage/StageService.ts";
import { describeStage } from "../stage/stageState.ts";
import {
  boundAppendText,
  boundSpeech,
  describeImageAnswer,
  describeResult,
  describeThread,
  describeTurn,
  describeUnseenSpeech,
  finalAnswer,
  REST_IN_THREAD,
  settledConversation,
  STARTUP_READ_LIMIT,
  startupContext,
  takesVoiceContext,
  TALL_SCREEN_NOTE,
  type LiveVoiceContextMessage,
  type LiveVoiceThreadSnapshot,
  type SpeechSlice,
} from "./liveVoiceContext.ts";
import { makeLiveVoiceModels, type LiveVoiceCallModel } from "./liveVoiceModels.ts";
import { applyVoiceModes, selectionChangedSince } from "./liveVoiceSelection.ts";
import type * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";
import * as LiveVoiceHandoffContext from "./LiveVoiceHandoffContext.ts";
import { MOVE_REFUSALS, MOVE_WORDS, withBothThreads } from "./liveVoiceMove.ts";
import {
  awaitSpoken,
  describeWaiting,
  noSteps,
  playDeckOnStage,
  PRESENTING_NOTE,
  saveSteps,
  stepsLeft,
  StepSpeech,
  takeStopNote,
  WaitingPresentations,
  type HeardReply,
  type PreparedSteps,
  type PresentationDeck,
  type PresentationNote,
  type PresentationStep,
  type PresentationStop,
  type StepRow,
} from "./liveVoicePresentation.ts";
import { makeLiveVoiceRouter, switchedNote, VoiceActions } from "./liveVoiceRouter.ts";
import { liveVoiceLimitOutcome, MODEL_RATE_LIMIT_NOTICE } from "./liveVoiceFailure.ts";
import {
  LiveVoiceSpeechCadence,
  logLiveVoiceClientCrash,
  makeLiveVoiceTelemetry,
  settleLiveVoiceHandoff,
} from "./liveVoiceTelemetry.ts";
import { LiveVoiceTranscript, type LiveVoiceRow } from "./liveVoiceTranscript.ts";
import * as StreamingVoice from "./streaming/StreamingVoiceService.ts";
import type { ReplyOwner } from "./streaming/streamingVoiceOutput.ts";
import type { MoveAsker } from "./streaming/streamingVoiceRequests.ts";

/** Names a call: a client by its id, and an agent by the turn that the call asked for. */
type LiveVoiceCaller = { readonly callId: string } | { readonly runId: RunId | null };

interface StreamingPresentationState {
  deck?: PresentationDeck;
  presentedAt: number;
  replacedAt: number;
  stoppedAt: number;
}

export interface LiveVoiceServiceShape {
  /** Opens the provider thread while the client is still negotiating media. */
  readonly prepare: (
    input: LiveVoicePrepareInput,
  ) => Effect.Effect<{ readonly prepared: boolean }, LiveVoiceRpcError>;
  /** A draft provider choice need not have a thread event yet. */
  readonly composerRevision: (threadId: ThreadId) => symbol | undefined;
  /** Whether a call of either engine is on the thread. */
  readonly hasCall: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Updates the settings for work that has not been dispatched yet. */
  readonly configure: (
    input: LiveVoiceConfigureInput,
  ) => Effect.Effect<{ readonly configured: boolean }, LiveVoiceRpcError>;
  /** Replaces any call already on the thread. */
  readonly start: (
    input: LiveVoiceStartInput,
  ) => Effect.Effect<LiveVoiceStartResult, LiveVoiceRpcError>;
  readonly openStreaming: (
    input: Parameters<StreamingVoice.StreamingVoiceService["Service"]["open"]>[0],
  ) => ReturnType<StreamingVoice.StreamingVoiceService["Service"]["open"]>;
  readonly stop: (
    input: LiveVoiceStopInput,
  ) => Effect.Effect<{ readonly stopped: boolean }, LiveVoiceRpcError>;
  /** Saves a typed message in the thread and gives it to the live call to answer. */
  readonly sendText: (
    input: LiveVoiceSendTextInput,
  ) => Effect.Effect<LiveVoiceSendTextResult, LiveVoiceRpcError>;
  /**
   * Moves the live call to another thread without touching its audio. What the thread it leaves is
   * still working on for it stays there, and the call names that thread when it says the result.
   */
  readonly switchThread: (
    input: Omit<LiveVoiceSwitchThreadInput, "callId"> & LiveVoiceCaller,
  ) => Effect.Effect<LiveVoiceSwitchThreadResult, LiveVoiceRpcError>;
  /** Tells the live call anew what its thread and Stage are about. */
  readonly refreshContext: (
    input: Omit<LiveVoiceRefreshContextInput, "callId"> & LiveVoiceCaller,
  ) => Effect.Effect<LiveVoiceRefreshContextResult & { readonly note?: string }, LiveVoiceRpcError>;
  /**
   * Has the call that asked for the calling turn say several things, each with its change on the
   * Stage, and returns once it has begun. Without such a call on the thread, they wait for one.
   */
  readonly present: (
    input: LiveVoicePresentInput & { readonly threadId: ThreadId; readonly runId: RunId | null },
  ) => Effect.Effect<LiveVoicePresentResult, LiveVoiceRpcError>;
  readonly reportTiming: (
    input: LiveVoiceReportTimingInput,
  ) => Effect.Effect<LiveVoiceReportTimingResult | undefined>;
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
  readonly timing?: LiveVoiceHandoffTiming;
};

/** Whether Codex has something it was given: certainly, certainly not, or it cannot be known. */
type AppendOutcome = "taken" | "refused" | "unknown";

/** A Codex account a call can run on. */
interface Seat {
  readonly modelSelection: ModelSelection;
}

interface Binding {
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
  /** The thread's position when the modes were picked, or null once they have been resolved. */
  modesAfter: number | null;
}

/**
 * The thread a call is on: where speech is saved and work is handed over. A switch replaces it
 * whole. The call's native Codex thread is not part of it and stays the same.
 */
interface Destination {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /**
   * Sends the thread's updates to Codex. Closed when the call leaves it, and before Codex is told
   * to stop, so none can follow.
   */
  readonly followers: Scope.Closeable;
  readonly transcript: LiveVoiceTranscript;
  readonly sending: Set<Deferred.Deferred<void>>;
  handoffConfig: HandoffConfig | undefined;
  readonly actions: VoiceActions;
  modelPick?: LiveVoiceModelPick;
}

interface Call {
  readonly attemptId: string;
  readonly callId: string;
  /** The lost call that this one goes on with. */
  readonly rejoinOf: string | undefined;
  /** The account the server chose for it. */
  readonly providerInstanceId: ProviderInstanceId;
  readonly scope: Scope.Closeable;
  readonly callModel: LiveVoiceCallModel;
  destination: Destination;
  /** Whether its client got through. The first words of the user are the first sign of that. */
  isConnected: boolean;
  /** Replaced when the start is retried. */
  answer: Deferred.Deferred<string, LiveVoiceRpcError>;
  readonly handoffs: Map<string, HandoffUpdate>;
  /** Thread messages the call has already been given, by either a shared turn or a handoff. */
  readonly knownMessages: Set<MessageId>;
  /** The work this call handed over, by its message. It waits for the answers itself. */
  readonly requests: Map<MessageId, Handoff>;
  /** Answers a handoff of this call returned, so two requests one turn answered say it once. */
  readonly returnedAnswers: Set<MessageId>;
  /** When each handoff's result was returned. */
  readonly returnedAt: Map<string, number>;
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
  /** The latest of what was said, oldest first. Replaced with every word, so it can be kept. */
  spoken: ReadonlyArray<LiveVoiceRow>;
  /** Which parts of each row each thread's agent has been given, or is about to be. */
  readonly given: Map<ThreadId, Map<MessageId, ReadonlyArray<SpeechSlice>>>;
  /** The thread the call was on before this one. */
  previousThreadId: ThreadId | undefined;
  readonly cadence: LiveVoiceSpeechCadence;
  /** On hold, as its client last said. */
  held: boolean;
  /** What it presents, or was presenting when something stopped it. */
  deck: PresentationDeck | undefined;
  /** Follows the call's words while a presentation waits for them. */
  hearing: Queue.Queue<HeardReply> | undefined;
  /** Closed from the first words of a Codex reply until its transcript ends. */
  readonly betweenReplies: Latch.Latch;
  /** The step it is to say now, the one its latest reply began in, and those its replies were about. */
  step: StepSpeech | undefined;
  replyStep: StepSpeech | undefined;
  readonly stepReplies: Map<MessageId, StepSpeech>;
  /** Held while a presentation is replaced, extended or resumed, so the last to ask wins. */
  readonly presenting: Semaphore.Semaphore;
  /**
   * When something last stopped a presentation or would have, when one was last asked for that the
   * call took, and when the last one was that took the place of another. All by `ticks`.
   */
  stoppedAt: number;
  presentedAt: number;
  replacedAt: number;
  /** What the user has said of a turn that is not over, since a presentation began. */
  userTurn: { said: string; readonly isEarlier: boolean } | undefined;
  /** Requests Codex made before it reported the user's words, whose transcript can still come. */
  unheardRequests: ReadonlyArray<{ readonly words: string; readonly at: number }>;
  /** Turns that presented their answer, and whether the call took it. */
  readonly presentedRuns: Map<RunId, ReadonlyArray<Deferred.Deferred<boolean>>>;
  status: Exclude<LiveVoiceCallStatus, "closed">;
}

/** Where a call is, for what it can be asked to move to. */
interface CallPlace {
  readonly threadId: ThreadId;
  readonly previousThreadId: ThreadId | undefined;
}

/** Work a call asked the thread for. */
interface Handoff {
  readonly handoffId: string;
  /** The thread that was asked, wherever the call is by now. */
  readonly destination: Destination;
  readonly telemetryId: string;
  dispatchedAt?: number;
  requestedSelection?: ModelSelection;
  /** The message that starts the work, which may already be a row of the conversation. */
  readonly messageId: MessageId;
  readonly request: string;
  /** What had been said when Codex made the request that its agent had not been given. */
  readonly speech: {
    readonly note: string | undefined;
    /** For a request that does not reach the agent. */
    readonly giveBack: Effect.Effect<void>;
  };
  /** Where a presentation has stopped and what it could not show, for this request alone to tell. */
  readonly stopNote?: PresentationNote | undefined;
  /** An earlier call asked for it and ended before anyone could hear the result. */
  readonly owed?: true;
  /**
   * Presentations of its turn, and whether the call took their words. If it took any, the final reply
   * is only for the thread.
   */
  presented?: ReadonlyArray<Deferred.Deferred<boolean>>;
  readonly receivedAt: number;
  /** A dropped call can replay delivery, but must neither apply nor log the route twice. */
  routing?: {
    readonly details: LiveVoiceDecisions.DecisionDetails;
    readonly handoffToDecisionsMs: number | null;
    turnId?: RunId;
    readonly handoffToStageApplyMs: number | null;
    readonly confirmation: string | null;
    readonly directAction?: "thread" | "resume_presentation";
    /** Whether the thread's agent gets the request too, after what `confirmation` says. */
    readonly needsAgent: boolean;
    /** Where the confirmation says the call is. It is said only while that is so. */
    readonly confirmsThreadId?: ThreadId;
    logged?: true;
    completed?: true;
  };
  /** The same request for the agent of the thread that the call has moved to for it. */
  movedOn?: Handoff;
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
/** How long the user's words can take to arrive after the request that Codex made of them. */
const LATE_REQUEST_MS = 20_000;
/** Wider than a phone that is held upright. */
const PHONE_MAX_WIDTH = 600;
/** More than one request carries, since what is said on one thread can matter on the next. */
const KEPT_SPOKEN_ROWS = 24;

const isSameStage = Schema.toEquivalence(StageSnapshot);
/** What the user has selected paints nothing. */
const looksTheSame = (
  before: StageSnapshot,
  { revision, selection, updatedAt, ...after }: StageSnapshot,
) =>
  isSameStage(
    { ...before, revision, selection, updatedAt },
    { ...after, revision, selection, updatedAt },
  );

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
  const title = Array.from(subagent.title?.trim() ?? "");
  const name = title.slice(0, 100).join("") || "A background task";
  const result = subagent.result?.trim().split(/\n|(?<=[.!?])\s/u, 1)[0];
  const status = `${name} ${subagent.status}`;
  if (!result) return `${status}.`;
  return result.length <= 180 && !/[`/\\|#]/u.test(result)
    ? `${status}: ${result}`
    : `${status}. The report is in the thread.`;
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
  const router = yield* makeLiveVoiceRouter;
  const models = yield* makeLiveVoiceModels;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const stage = yield* StageService.StageService;
  const handoffContext = yield* LiveVoiceHandoffContext.LiveVoiceHandoffContext;
  const streaming = yield* StreamingVoice.StreamingVoiceService;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  const handoffSettings = yield* KeyedLock.make<ThreadId>();
  const events = yield* PubSub.unbounded<LiveVoiceEvent>();
  const voices = new Map<ThreadId, ThreadVoice>();
  const telemetry = yield* makeLiveVoiceTelemetry;
  // A deferred provider switch can outlive the call that superseded it.
  const composerRevisions = new Map<ThreadId, symbol>();
  const recordComposerPick = (threadId: ThreadId) => {
    composerRevisions.delete(threadId);
    composerRevisions.set(threadId, Symbol());
    if (composerRevisions.size > 1024)
      composerRevisions.delete(composerRevisions.keys().next().value!);
  };
  /** Where calls have moved, for a client that missed it and comes back for the call. */
  const movedTo = new Map<
    string,
    { readonly threadId: ThreadId; readonly from: ThreadId | undefined; readonly at: number }
  >();
  const findVoice = (matches: (call: Call) => boolean) =>
    Array.from(voices.values()).flatMap(({ binding, call }) =>
      binding !== null && call !== null && matches(call) ? [{ binding, call }] : [],
    )[0];
  /** Work that calls handed over and ended without its result. Asking again finds the same run. */
  const owed = new Map<
    ThreadId,
    { readonly handoffs: ReadonlyArray<Handoff>; readonly since: number }
  >();

  const waitingPresentations = new WaitingPresentations();
  const streamingPresentations = new WeakMap<
    StreamingVoice.StreamingVoiceCall,
    StreamingPresentationState
  >();
  const streamingAnswers = new WeakMap<PresentationStep, ReplyOwner>();
  const streamingPresentation = (call: StreamingVoice.StreamingVoiceCall) => {
    let state = streamingPresentations.get(call);
    if (state === undefined) {
      state = { presentedAt: 0, replacedAt: 0, stoppedAt: 0 };
      streamingPresentations.set(call, state);
    }
    return state;
  };
  /** Orders what asks for a presentation and what stops one, however long reads take in between. */
  let ticks = 0;

  const publish = (event: LiveVoiceEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);
  const publishStatus = (
    call: Call,
    status: LiveVoiceCallStatus,
    {
      cue,
      ...end
    }: {
      readonly error?: string | undefined;
      readonly dropped?: true;
      readonly cue?: LiveVoiceCueTiming;
    } = {},
  ) =>
    publish({
      type: "status",
      threadId: call.destination.threadId,
      callId: call.callId,
      status,
      providerInstanceId: call.providerInstanceId,
      ...(call.destination.modelPick ? { modelPick: call.destination.modelPick } : {}),
      ...(end.error === undefined ? {} : { error: end.error }),
      ...(end.dropped === undefined ? {} : { dropped: end.dropped }),
      ...(cue === undefined ? {} : { cue }),
    });
  const isCurrent = (call: Call) => voices.get(call.destination.threadId)?.call === call;
  /** Holds the lock of the thread that `threadOf` names, also when that changed while it waited. */
  const withCurrentLock = Effect.fnUntraced(function* <A, E, R>(
    threadOf: () => ThreadId,
    run: (threadId: ThreadId) => Effect.Effect<A, E, R>,
  ) {
    while (true) {
      const threadId = threadOf();
      const done = yield* locks.withLock(
        threadId,
        Effect.suspend(() =>
          threadOf() === threadId ? Effect.asSome(run(threadId)) : Effect.succeedNone,
        ),
      );
      if (Option.isSome(done)) return done.value;
    }
  });

  /** The call takes no more of these words for now, so whoever asked for them is not answered. */
  const refuseRest = (owners: ReadonlySet<Deferred.Deferred<boolean>>) =>
    // Read only then, since a request can add its own while the others play.
    Effect.suspend(() =>
      Effect.forEach(Array.from(owners), (owner) => Deferred.succeed(owner, false), {
        discard: true,
      }),
    );

  /** What an agent is to know of the call, whichever request tells it. */
  const describeCall = Effect.fnUntraced(function* (
    threadId: ThreadId,
    deck: PresentationDeck | undefined,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const { sheet, viewport } = yield* stage.shown(threadId);
    const waiting = waitingPresentations.get(threadId, now);
    // A narrow window hides the chat as well. Until it is measured, a phone is likelier.
    const isPhone = sheet && (viewport?.viewportWidth ?? 0) <= PHONE_MAX_WIDTH;
    return [
      // Going on would play the steps that are left first.
      ...(stepsLeft(waiting).length > 0 && stepsLeft(deck).length === 0
        ? [describeWaiting(waiting)]
        : []),
      ...(isPhone ? [TALL_SCREEN_NOTE] : []),
    ];
  });

  /** Stops a presentation where it is. What is left of it can be resumed. */
  const stopPresenting = (call: Call, stoppedBy: PresentationStop) =>
    Effect.suspend(() => {
      if (stoppedBy !== "replaced") call.stoppedAt = ticks += 1;
      const { deck } = call;
      if (deck === undefined) return Effect.void;
      // Something else can still be stopping it, and what comes next must not get above its rows.
      if (!deck.playing) return saveSteps(deck, saveStepRow(deck.threadId, call));
      deck.playing = false;
      deck.stoppedBy = stoppedBy;
      call.step?.keep();
      const { owners } = deck;
      return (deck.fiber === undefined ? Effect.void : Fiber.interrupt(deck.fiber)).pipe(
        // One that had not begun yet has nothing that could do so.
        Effect.andThen(refuseRest(owners)),
      );
    });

  /** Has what an ended call left of its latest presentation, asked for at `askedAt`, wait for the next. */
  const keepForNextCall = Effect.fnUntraced(function* (
    deck: PresentationDeck | undefined,
    askedAt: number,
  ) {
    if (deck === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const { highlights, next, progress, steps, threadId } = deck;
    if (stepsLeft(deck).length > 0 && waitingPresentations.get(threadId, now).askedAt < askedAt)
      waitingPresentations.put(threadId, { steps, next, progress, highlights, askedAt }, now);
  });

  /** Whether the call took the words of any of these. Waits for those that are about to begin. */
  const tookAny = Effect.fnUntraced(function* (
    presentations: ReadonlyArray<Deferred.Deferred<boolean>> = [],
  ) {
    for (const accepted of presentations) if (yield* Deferred.await(accepted)) return true;
    return false;
  });

  /** Keeps something said for the next request, or more of it. */
  const noteSpoken = (call: Call, row: LiveVoiceRow): void => {
    call.spoken = call.spoken.some(({ messageId }) => messageId === row.messageId)
      ? call.spoken.map((other) => (other.messageId === row.messageId ? row : other))
      : [...call.spoken.slice(1 - KEPT_SPOKEN_ROWS), row];
  };

  /**
   * Sets aside for a request the words its thread's agent lacks, and its own, before anything else
   * can: no other request then carries them too, however long this one takes to get there.
   */
  const reserveSpeech = (
    call: Call,
    threadId: ThreadId,
    messageId: MessageId,
    request: string,
  ): Handoff["speech"] => {
    const given = call.given.get(threadId) ?? new Map<MessageId, ReadonlyArray<SpeechSlice>>();
    call.given.set(threadId, given);
    const { note, slices } = describeUnseenSpeech(
      takesVoiceContext(request)
        ? call.spoken
            .filter((row) => row.messageId !== messageId)
            .map(({ messageId: id, role, text }) => ({
              id,
              role,
              text,
              given: given.get(id) ?? [],
            }))
        : [],
    );
    const taken = [...slices, [messageId, { from: 0, to: request.length }] as const];
    for (const [id, slice] of taken) given.set(id, [...(given.get(id) ?? []), slice]);
    return {
      note,
      // Only its own slices, since another request can have been given the rest of a row meanwhile.
      giveBack: Effect.sync(() => {
        for (const [id, slice] of taken)
          given.set(
            id,
            (given.get(id) ?? []).filter((other) => other !== slice),
          );
      }),
    };
  };

  /** Saves something said, or more of it, in its one place in the thread. */
  const saveRow = (
    threadId: ThreadId,
    call: Call,
    { messageId, role, text }: LiveVoiceRow,
    /** What the thread shows, if that is more than what was said. */
    shown = text,
  ) =>
    Effect.suspend(() => {
      call.saves += 1;
      noteSpoken(call, { messageId, role, text });
      return threads.dispatch({
        type: "voice.transcript.append",
        // The next call can go on with a row of this one, and counts from 1 again.
        commandId: CommandId.make(`${messageId}:save:${call.callId}:${call.saves}`),
        threadId,
        messageId,
        role,
        text: shown,
      });
    }).pipe(
      Effect.uninterruptible,
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to persist a live voice transcript.", {
          threadId,
          interrupted: Cause.hasInterruptsOnly(cause),
        }),
      ),
    );

  const saveStepRow =
    (threadId: ThreadId, call: Call) =>
    ({ messageId, words }: StepRow, shown: string) =>
      saveRow(threadId, call, { messageId, role: "assistant", text: words }, shown);

  /** The step that a reply of the call was about, now that the reply has ended with this row. */
  const stepOf = (call: Call, row: LiveVoiceRow | null): StepSpeech | undefined => {
    const step = (row && call.stepReplies.get(row.messageId)) ?? call.replyStep;
    if (step?.finish(row) !== true || row === null) return undefined;
    call.stepReplies.set(row.messageId, step);
    return step;
  };

  /** Saves a row of the transcript, what is said of a step in the step's own. Returns what it saved. */
  const saveSpeech = Effect.fnUntraced(function* (
    threadId: ThreadId,
    call: Call,
    row: LiveVoiceRow,
    step: StepSpeech | undefined,
  ) {
    if (step === undefined) yield* saveRow(threadId, call, row);
    else yield* saveSteps(step.deck, saveStepRow(step.deck.threadId, call));
    return step === undefined
      ? row
      : { ...row, messageId: step.row.messageId, text: step.row.words };
  });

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
    call: Call,
    end?: Parameters<typeof publishStatus>[2],
  ) {
    const { threadId, transcript } = call.destination;
    const voice = voices.get(threadId);
    if (voice?.call === call) voices.delete(threadId);
    yield* Scope.close(call.scope, Exit.void);
    yield* keepForNextCall(call.deck, call.presentedAt);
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
    if (movedTo.has(call.callId))
      movedTo.set(call.callId, { threadId, from: call.previousThreadId, at: now });
    // Codex reports no end for a turn the call cut off, but it was said.
    const rows = transcript.end(now);
    yield* Effect.forEach(rows, (row) =>
      saveSpeech(threadId, call, row, row.role === "assistant" ? stepOf(call, row) : undefined),
    );
    yield* publishStatus(call, "closed", end);
    yield* Effect.logInfo("live_voice.call.speech", {
      callId: call.callId,
      attemptId: call.attemptId,
      dropped: end?.dropped === true,
      ...call.cadence.totals,
    });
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
  const endProviderCall = (binding: Binding, call: Call) =>
    Effect.suspend(() => {
      const { threadId, followers } = call.destination;
      if (isCurrent(call)) voices.delete(threadId);
      return stopPresenting(call, "call_ended").pipe(
        Effect.andThen(Scope.close(followers, Exit.void)),
        Effect.andThen(stopProvider(threadId, binding)),
      );
    });

  /** The provider ended the call on its own. */
  const endCall = (call: Call, error?: string) =>
    withCurrentLock(
      () => call.destination.threadId,
      () => (isCurrent(call) ? closeCall(call, { error, dropped: true }) : Effect.void),
    );

  /** Published on the thread the call is on, where its client is, whichever thread does the work. */
  const updateHandoff = (call: Call, update: HandoffUpdate) =>
    Effect.suspend(() => {
      if (!isCurrent(call) || call.handoffs.get(update.handoffId)?.done === true)
        return Effect.void;
      const priorTiming = call.handoffs.get(update.handoffId)?.timing;
      const timing = update.timing ? { ...priorTiming, ...update.timing } : priorTiming;
      const next = timing === undefined ? update : { ...update, timing };
      call.handoffs.set(update.handoffId, next);
      const { threadId } = call.destination;
      return publish({ type: "handoff", threadId, callId: call.callId, ...next });
    });

  /** Adds what a client can measure of a handoff that is still going. */
  const addTiming = (
    call: Call,
    handoff: Handoff,
    timing: Pick<LiveVoiceHandoffTiming, "stageRevision" | "stageThreadId" | "switchedThreadId">,
  ) =>
    Effect.suspend(() => {
      const shown = call.handoffs.get(handoff.handoffId);
      return shown === undefined
        ? Effect.void
        : updateHandoff(call, { ...shown, timing: { handoffId: handoff.telemetryId, ...timing } });
    });

  /**
   * Gives Codex an update for a call that is still current. "refused" means Codex certainly did
   * not take it; without an answer it may have. Neither ends the call.
   */
  const appendToCall = (
    call: Call,
    append: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>,
  ): Effect.Effect<AppendOutcome> => {
    const warn = (cause: unknown) =>
      Effect.logWarning("Codex did not confirm an update for a live voice call.", {
        threadId: call.destination.threadId,
        error:
          typeof cause === "object" && cause !== null && "_tag" in cause
            ? String(cause._tag)
            : undefined,
      });
    return Effect.suspend(() => {
      if (!isCurrent(call)) return Effect.succeed("refused" as const);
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
    call: Call,
    binding: Binding,
    text: string,
  ): Effect.fn.Return<{ readonly outcome: AppendOutcome; readonly rest: string }> {
    const { appendSpeech } = binding.realtime;
    if (appendSpeech === undefined) return { outcome: "refused", rest: text };
    const pieces = splitLiveVoiceText(text);
    for (const [index, piece] of pieces.entries()) {
      const outcome = yield* appendToCall(
        call,
        appendSpeech({ providerThreadId: binding.nativeThreadId, text: piece }),
      );
      if (outcome !== "taken") return { outcome, rest: pieces.slice(index).join("") };
    }
    return { outcome: "taken", rest: "" };
  });

  /** Returns a handoff's result to the call. Caller holds `call.giving`. */
  const returnResult = Effect.fnUntraced(function* (
    call: Call,
    binding: Binding,
    handoff: Handoff,
    answer: string,
    status: "ok" | "failed" | "timeout" | "cancelled" | "error",
    run?: OrchestrationV2Run,
  ) {
    const { handoffId, request, routing, receivedAt } = handoff;
    const direct = routing?.directAction !== undefined && !routing.needsAgent;
    // The call can have moved on since, also while this waited for its turn to speak.
    const isStale =
      direct &&
      routing?.confirmsThreadId !== undefined &&
      routing.confirmsThreadId !== call.destination.threadId;
    const result = isStale ? "" : boundSpeech(answer);
    telemetry.finishWork(handoff.telemetryId);
    const { threadId } = handoff.destination;
    const otherThread =
      result === "" || direct || threadId === call.destination.threadId
        ? undefined
        : yield* threads.getThreadRecords(threadId, []).pipe(
            Effect.map(({ thread }) => thread.title),
            Effect.orElseSucceed(() => ""),
          );
    const text = result === "" || direct ? result : describeResult(request, answer, otherThread);
    const speechStartedAt = yield* Clock.currentTimeMillis;
    const speech = text === "" ? undefined : yield* speak(call, binding, text);
    const rest = speech?.rest ?? "";
    const now = yield* Clock.currentTimeMillis;
    call.returnedAt.set(handoffId, now);
    const speechAcknowledgedAt = speech?.outcome === "taken" ? now : undefined;
    yield* settleLiveVoiceHandoff(telemetry, threads, adapters, {
      handoffId: handoff.telemetryId,
      threadId,
      messageId: handoff.messageId,
      outcome: status,
      speechStartedAt,
      speechAcknowledgedAt,
      at: now,
      run,
      dispatchedAt: handoff.dispatchedAt,
      requestedSelection: handoff.requestedSelection,
    }).pipe(Effect.forkIn(serviceScope));
    if (routing && !routing.completed) {
      routing.completed = true;
      const selection = run?.modelSelection;
      const effort = selection?.options?.find(({ id }) =>
        ["reasoningEffort", "effort", "effortLevel", "reasoning_effort", "variant"].includes(id),
      )?.value;
      yield* Effect.logInfo("live_voice.handoff.completed", {
        handoffId: handoff.telemetryId,
        threadId,
        turnId: run?.id ?? routing.turnId ?? null,
        status,
        agentTurnMs:
          run?.startedAt && run.completedAt
            ? DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(run.startedAt)
            : null,
        handoffToSpeechAckMs: speechAcknowledgedAt === undefined ? null : now - receivedAt,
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
    // Its own connection says which request a result is for, but not which thread it comes from.
    const undelivered = rest === text && otherThread === undefined ? result : rest;
    yield* updateHandoff(call, {
      handoffId,
      kind: "handoff",
      text: rest === "" ? result : undelivered,
      done: true,
      phase: "done",
      ...(speechAcknowledgedAt === undefined
        ? {}
        : {
            deliveredByServer: true,
            timing: {
              ...call.handoffs.get(handoffId)?.timing,
              handoffId: handoff.telemetryId,
              speechAcknowledged: true,
            },
          }),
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

  const resumePresentation = (
    threadId: ThreadId,
    callId: string,
    last: PresentationDeck | undefined,
    now: number,
  ) => {
    const deck = last?.threadId === threadId ? last : undefined;
    if (
      deck?.playing ||
      (stepsLeft(deck).length === 0 && waitingPresentations.get(threadId, now).steps.length === 0)
    )
      return undefined;
    return present({ threadId, callId, resume: true }).pipe(
      Effect.map(({ status }) => status === "presenting"),
      Effect.orElseSucceed(() => false),
    );
  };

  const routeHandoff = Effect.fn("LiveVoiceService.routeHandoff")(function* (
    call: Call,
    handoff: Handoff,
  ): Effect.fn.Return<NonNullable<Handoff["routing"]>> {
    if (handoff.routing) return handoff.routing;
    const { messageId, request, receivedAt } = handoff;
    const { threadId } = handoff.destination;
    const decisionsStartedAt = yield* Clock.currentTimeMillis;
    const { stoppedAt } = call;
    const { decision, details } = yield* router.route({
      threadId,
      previousThreadId: call.previousThreadId,
      request,
      resume:
        call.destination === handoff.destination && !call.held
          ? resumePresentation(threadId, call.callId, call.deck, decisionsStartedAt)
          : undefined,
    });
    const decisionsEndedAt = yield* Clock.currentTimeMillis;
    const handoffToDecisionsMs =
      details.decisionsLatencyMs === null ? null : decisionsEndedAt - receivedAt;
    const isHere = call.destination === handoff.destination;
    const switching = isHere && decision?.kind === "switch" ? decision : undefined;
    let words: string | undefined;
    let confirmsThreadId = threadId;
    let isRefused = false;
    if (switching !== undefined) {
      const { toThreadId } = switching;
      const { status, thread } = yield* switchThread({
        threadId,
        callId: call.callId,
        toThreadId,
      }).pipe(
        Effect.catch(({ message }) => Effect.succeed({ status: message, thread: undefined })),
      );
      if (thread === undefined) {
        isRefused = true;
        words = status === "not-found" ? MOVE_REFUSALS.gone : status;
      } else {
        // It moved, also when a newer request has moved it on since. That one says where it is.
        confirmsThreadId = thread.threadId;
        if (status === "switched") {
          if (!switching.needsAgent && call.destination.threadId === confirmsThreadId)
            call.destination.actions.record(MOVE_WORDS.switched(thread.title));
          yield* addTiming(call, handoff, { switchedThreadId: confirmsThreadId });
        }
        words =
          status === "already-there"
            ? MOVE_WORDS.alreadyThere(thread.title)
            : MOVE_WORDS.switched(thread.title);
      }
    }
    // Like a move, resume can wait for the thread lock held by stop while it cancels this handoff.
    const resumed =
      decision?.kind === "resume" &&
      isHere &&
      call.stoppedAt === stoppedAt &&
      (yield* decision.apply);
    // Finish recording the move before a dropped call can pass this request to a new call.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const to = call.destination;
        const applied =
          decision?.kind === "stage" ? yield* Effect.result(decision.apply) : undefined;
        const moved = applied?._tag === "Success";
        if (moved && decision?.kind === "stage")
          handoff.destination.actions.record(decision.summary);
        if (resumed) handoff.destination.actions.record("Resumed the presentation.");
        const stageEndedAt = yield* Clock.currentTimeMillis;
        telemetry.route(
          handoff.telemetryId,
          details.decisionsLatencyMs === null ? undefined : decisionsEndedAt - decisionsStartedAt,
          decision?.kind === "stage" ? stageEndedAt - decisionsEndedAt : undefined,
        );
        const skipReason =
          applied?._tag === "Failure"
            ? applied.failure._tag === "StageChangedError"
              ? "stale_revision"
              : "stage_error"
            : details.skipReason;
        // A switch that is refused takes the work with it, which was meant for after that.
        const needsAgent =
          !isRefused && (decision?.needsAgent || !(resumed || moved || words !== undefined));
        const confirmation =
          words ??
          (moved && decision?.kind === "stage" && !needsAgent ? decision.confirmation : null);
        handoff.routing = {
          details: { ...details, skipReason },
          handoffToDecisionsMs,
          handoffToStageApplyMs: moved ? stageEndedAt - receivedAt : null,
          confirmation: resumed ? "" : confirmation,
          needsAgent,
          ...(resumed
            ? { directAction: "resume_presentation" as const }
            : words === undefined
              ? {}
              : { directAction: "thread" as const, confirmsThreadId }),
        };
        if (moved && applied.success !== undefined)
          yield* addTiming(call, handoff, {
            stageRevision: applied.success,
            stageThreadId: threadId,
          });
        if (needsAgent && to !== handoff.destination && to.threadId === confirmsThreadId) {
          handoff.movedOn = {
            ...handoff,
            destination: to,
            messageId: liveVoiceHandoffMessageId(to.threadId, handoff.handoffId),
            // What was said keeps its row on the thread that the call has left.
            speech: reserveSpeech(call, to.threadId, messageId, request),
            stopNote: undefined,
          };
          call.requests.delete(messageId);
          call.requests.set(handoff.movedOn.messageId, handoff.movedOn);
        }
        // The agent's prompt shows the request on the thread that gets it.
        if (resumed || (confirmation !== null && (!needsAgent || handoff.movedOn !== undefined)))
          yield* saveRow(threadId, call, { messageId, role: "user", text: request });
        return handoff.routing;
      }),
    );
  });

  const readHandoffSequence = Effect.fn("LiveVoiceService.readHandoffSequence")(function (
    threadId: ThreadId,
  ) {
    return threads
      .getThreadEventSequence(threadId)
      .pipe(Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)));
  });

  const applyHandoffModes = Effect.fn("LiveVoiceService.applyHandoffModes")(function* (
    call: Call,
    destination: Destination,
  ) {
    // A request sent after leaving a thread can still tighten its modes.
    const ownsSettings = () => isCurrent(call) && destination === call.destination;
    const config = destination.handoffConfig;
    if (config === undefined || config.modesAfter === null) return;
    const { threadId } = destination;
    const attemptId = `${call.callId}:${yield* random.uuidV4()}`;
    if (
      yield* applyVoiceModes(threads, threadId, config, config.modesAfter, attemptId, ownsSettings)
    )
      config.modesAfter = null;
  });

  /** Gives a thread the model chosen for calls. The composer of the call's client shows it. */
  const giveCallModel = Effect.fn("LiveVoiceService.giveCallModel")(function* (
    call: Call,
    destination: Destination,
  ) {
    const pick = yield* call.callModel.give(destination.threadId);
    if (pick === undefined) return;
    destination.modelPick = pick;
    if (isCurrent(call) && call.destination === destination)
      yield* publishStatus(call, call.status);
  });

  const dispatchHandoff = Effect.fn("LiveVoiceService.dispatchHandoff")(function* (
    call: Call,
    handoff: Handoff,
  ) {
    const { destination, messageId } = handoff;
    const { threadId } = destination;
    // Deterministic, so a replayed or owed request reuses the run it already started.
    const commandId = liveVoiceHandoffMessageId(threadId, handoff.handoffId);
    const sent = yield* Deferred.make<void>();
    return yield* Effect.gen(function* () {
      const modelSelection = yield* handoffSettings.withLock(
        threadId,
        Effect.gen(function* () {
          yield* applyHandoffModes(call, destination);
          if (handoff.owed !== true) yield* giveCallModel(call, destination);
          const pick = destination.handoffConfig;
          let selected: ModelSelection | undefined;
          if (pick !== undefined && pick.checkedThrough !== null) {
            const { changed, throughSequence } = yield* selectionChangedSince(
              threads,
              threadId,
              pick.checkedThrough,
            );
            pick.checkedThrough = changed ? null : throughSequence;
            if (!changed) selected = pick.modelSelection;
          }
          const chosen = yield* call.callModel.selectionFor(threadId);
          destination.sending.add(sent);
          return chosen ?? selected;
        }),
      );
      const actions = takesVoiceContext(handoff.request) ? destination.actions.take() : undefined;
      const notes = [
        handoff.stopNote?.text,
        actions?.text,
        ...(handoff.routing?.confirmation == null
          ? []
          : [switchedNote(handoff.routing.confirmation)]),
        ...(call.destination === destination ? yield* describeCall(threadId, call.deck) : []),
        handoff.speech.note,
      ].filter((note) => note !== undefined);
      if (notes.length > 0) yield* handoffContext.set(messageId, notes.join("\n\n"));
      handoff.dispatchedAt ??= yield* Clock.currentTimeMillis;
      if (modelSelection !== undefined) handoff.requestedSelection ??= modelSelection;
      return yield* threads
        .sendToThread({
          projectId: destination.projectId,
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
        })
        .pipe(Effect.onError(() => Effect.sync(() => actions?.giveBack())));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => destination.sending.delete(sent)).pipe(
          Effect.andThen(Deferred.succeed(sent, undefined)),
        ),
      ),
    );
  });

  /**
   * Tells the client each Stage revision to measure while a request's turn runs. The Stage does not
   * say who changed it, so what the user moves by hand meanwhile counts too. Never ends.
   */
  const followStage = (call: Call, handoff: Handoff, before: StageSnapshot) => {
    const { threadId } = handoff.destination;
    let shown = before;
    return stage.subscribe(threadId).pipe(
      Stream.runForEach((next) => {
        const painted = next.revision > shown.revision && !looksTheSame(shown, next);
        shown = next;
        return painted
          ? addTiming(call, handoff, { stageRevision: next.revision, stageThreadId: threadId })
          : Effect.void;
      }),
      Effect.andThen(Effect.never),
    );
  };

  const runHandoff = Effect.fn("LiveVoiceService.runHandoff")(function* (
    call: Call,
    binding: Binding,
    handoff: Handoff,
  ) {
    const { messageId } = handoff;
    const { projectId, threadId } = handoff.destination;
    const giveBack = Effect.andThen(
      handoff.speech.giveBack,
      Effect.sync(() => handoff.stopNote?.giveBack()),
    );
    const routing = yield* routeHandoff(call, handoff).pipe(Effect.onError(() => giveBack));
    if (handoff.movedOn !== undefined) {
      yield* giveBack;
      return yield* followHandoff(call, binding, handoff.movedOn);
    }
    const logRoute = Effect.fnUntraced(function* (turnId?: RunId) {
      if (turnId) routing.turnId = turnId;
      if (routing.logged) return;
      routing.logged = true;
      const { details, handoffToDecisionsMs, handoffToStageApplyMs, confirmation } = routing;
      yield* Effect.logInfo("live_voice.handoff.routed", {
        handoffId: handoff.telemetryId,
        threadId,
        turnId: turnId ?? null,
        ...details,
        route:
          routing.directAction ??
          (confirmation !== null
            ? "stage_only"
            : handoffToStageApplyMs === null
              ? "agent_only"
              : "both"),
        ...(handoffToDecisionsMs === null ? {} : { handoffToDecisionsMs }),
        handoffToStageApplyMs,
        handoffToAgentDispatchMs: turnId
          ? (yield* Clock.currentTimeMillis) - handoff.receivedAt
          : null,
      });
    });
    let completedRun: OrchestrationV2Run | undefined;
    const give = (text: string, status?: "timeout" | "cancelled") =>
      returnResult(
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
    const finish = (...result: Parameters<typeof give>) =>
      call.giving.withPermits(1)(give(...result));
    if (routing.confirmation !== null && !routing.needsAgent) {
      yield* giveBack;
      yield* logRoute();
      return yield* routing.directAction === "resume_presentation"
        ? give("")
        : finish(routing.confirmation);
    }
    if (
      routing.confirmation !== null &&
      handoff.dispatchedAt === undefined &&
      routing.confirmsThreadId === call.destination.threadId
    ) {
      yield* call.giving.withPermits(1)(speak(call, binding, routing.confirmation));
    }
    const stageBefore = yield* stage.get(threadId);
    yield* dispatchHandoff(call, handoff).pipe(
      Effect.onError(() => giveBack),
      Effect.onExit((exit) => logRoute(Exit.isSuccess(exit) ? exit.value.run.id : undefined)),
    );
    yield* updateHandoff(call, {
      handoffId: handoff.handoffId,
      kind: "handoff",
      text: "",
      done: false,
      phase: "working",
    });
    const executed = yield* awaitExecution(projectId, threadId, messageId).pipe(
      Effect.timeoutOption(HANDOFF_WAIT_MS),
      Effect.raceFirst(followStage(call, handoff, stageBefore)),
    );
    if (Option.isNone(executed) || executed.value === null)
      return yield* finish(
        "T3 is still working on that. The result will be in the thread.",
        "timeout",
      );
    if (executed.value === "unread")
      return yield* finish(
        "T3 did not get to that request. Ask again if you still need it.",
        "cancelled",
      );
    const run = executed.value;
    telemetry.finishWork(handoff.telemetryId);
    completedRun = run;
    const limit = yield* liveVoiceLimitOutcome(threads, run);
    if (limit === "limited") return yield* finish(MODEL_RATE_LIMIT_NOTICE);
    if (limit === "recovering") return yield* give("");
    // It speaks nothing, so it does not wait for the presentation to end either.
    if (run.status === "completed" && (yield* tookAny(handoff.presented))) return yield* give("");
    const { messages, turnItems } = yield* threads.getProjectThreadRecords(
      { projectId, threadId },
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
      return yield* finish(
        run.status === "completed"
          ? "T3 finished without a summary."
          : `T3 finished with status ${run.status}.`,
      );
    yield* call.giving.withPermits(1)(
      Effect.gen(function* () {
        if (call.returnedAnswers.has(answer.id)) return yield* give("");
        // A steer can be confirmed long after its turn ended and was shared as a typed one. A call
        // that started with an owed answer in its context has not said it.
        if (handoff.owed !== true && call.knownMessages.has(answer.id))
          return yield* give(
            "T3 handled that together with the typed request. Its answer is already in this conversation.",
          );
        // Another thread does not show the answer, so there the call's words are the only copy.
        const { destination } = call;
        if (destination.threadId === threadId)
          destination.transcript.willReadBack(
            `${answer.text}\n${REST_IN_THREAD}`,
            yield* Clock.currentTimeMillis,
          );
        call.knownMessages.add(answer.id);
        call.returnedAnswers.add(answer.id);
        yield* give(answer.text);
      }),
    );
  });

  /** Has the thread do the work and the call say the result, whatever comes of it. */
  const followHandoff = (call: Call, binding: Binding, handoff: Handoff): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (handoff.owed) telemetry.rejoin(handoff.telemetryId, call.attemptId);
      call.requests.set(handoff.messageId, handoff);
      call.knownMessages.add(handoff.messageId);
      return updateHandoff(call, {
        handoffId: handoff.handoffId,
        kind: "handoff",
        text: "",
        done: false,
        phase: "queued",
        timing: {
          handoffId: handoff.telemetryId,
          receivedAtMs: handoff.receivedAt,
          ...(handoff.owed ? { replayed: true } : {}),
        },
      });
    }).pipe(
      Effect.andThen(
        runHandoff(call, binding, handoff).pipe(
          Effect.catchCause(
            Effect.fnUntraced(function* (cause) {
              const error = Cause.squash(cause);
              const refusal = isLiveVoiceRpcError(error) ? error.message : undefined;
              const { destination, messageId, request } = handoff;
              if (refusal !== undefined)
                yield* saveRow(destination.threadId, call, {
                  messageId,
                  role: "user",
                  text: request,
                });
              yield* call.giving.withPermits(1)(
                returnResult(
                  call,
                  binding,
                  handoff,
                  refusal ?? `T3 could not complete that request. ${causeMessage(cause) ?? ""}`,
                  "error",
                ),
              );
            }),
          ),
          Effect.forkIn(call.scope),
        ),
      ),
      Effect.asVoid,
    );

  /** Before the answer arrives, start() owns cleanup and reports `message`. */
  const endedByProvider = (call: Call, message: string, error?: string) =>
    Deferred.fail(call.answer, voiceError(call.destination.threadId, message)).pipe(
      Effect.flatMap((failedStart) =>
        failedStart
          ? Effect.void
          : endCall(call, error).pipe(Effect.forkIn(serviceScope), Effect.asVoid),
      ),
    );

  /**
   * Whether the user talks now, with more than an "okay". `isNews` is false for a turn whose words
   * the thread already has.
   */
  const userTalks = (
    call: Call,
    { done, text }: { readonly done: boolean; readonly text: string },
    at: number,
    isNews: boolean,
  ): boolean => {
    const turn = call.userTurn;
    if (!done) {
      const said = (turn?.said ?? "") + text;
      call.userTurn = { said, isEarlier: turn?.isEarlier ?? false };
      return !mayBeLiveVoiceBackchannel(said);
    }
    call.userTurn = undefined;
    const words = normalizeLiveVoiceCommand(text);
    const late = call.unheardRequests.find(
      (request) => request.words === words && at - request.at <= LATE_REQUEST_MS,
    );
    // Said once more, the same words are a new question.
    call.unheardRequests = call.unheardRequests.filter((request) => request !== late);
    // A turn can end long after its words, so the end of an earlier one says nothing new.
    if (turn !== undefined) {
      const said = turn.isEarlier ? turn.said : text || turn.said;
      return !isLiveVoiceBackchannel(said);
    }
    return isNews && late === undefined && !isLiveVoiceBackchannel(text);
  };

  const handleRealtimeEvent = (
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
        if (role === "user" && !call.isConnected) {
          call.isConnected = true;
          return giveCallModel(call, call.destination).pipe(
            Effect.forkIn(call.scope),
            Effect.andThen(handleRealtimeEvent(call, binding, event)),
          );
        }
        return Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => {
            const { threadId, transcript } = call.destination;
            if (role === "assistant" && call.betweenReplies.isOpen()) {
              call.replyStep = call.step;
              if (call.step?.isUnsaid) transcript.beginAnew();
            }
            const anomaly =
              role === "assistant"
                ? done
                  ? call.cadence.finish()
                  : call.cadence.hear(text, at)
                : undefined;
            const diagnosed =
              anomaly === undefined
                ? Effect.void
                : Effect.logWarning("live_voice.speech.anomaly", {
                    callId: call.callId,
                    attemptId: call.attemptId,
                    ...anomaly,
                  });
            const heard = { type: "transcript", threadId, callId: call.callId, role } as const;
            const row = done ? transcript.finish(role, text, at) : transcript.hear(role, text, at);
            const said = done ? Effect.void : publish({ ...heard, text, done: false });
            let step: StepSpeech | undefined;
            if (role === "assistant") {
              if (done) step = stepOf(call, row);
              else call.replyStep?.hear(text);
              const { hearing } = call;
              if (done) call.betweenReplies.openUnsafe();
              else if (!isLiveVoiceHum(text)) call.betweenReplies.closeUnsafe();
              if (hearing !== undefined) Queue.offerUnsafe(hearing, { text, done });
            }
            const followed =
              role === "user" && userTalks(call, event, at, row !== null)
                ? Effect.andThen(stopPresenting(call, "barge_in"), diagnosed)
                : diagnosed;
            if (row === null)
              // Nothing new, so clients drop the phrase they were showing.
              return followed.pipe(
                Effect.andThen(done ? publish({ ...heard, text: "", done: true }) : said),
              );
            return followed.pipe(
              Effect.andThen(saveSpeech(threadId, call, row, step)),
              Effect.flatMap(({ messageId, text }) =>
                publish({ ...heard, text, done: true, messageId }),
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
        return Effect.all([Clock.currentTimeMillis, random.uuidV4()]).pipe(
          Effect.flatMap(([at, telemetryId]) => {
            const { destination } = call;
            const { threadId } = destination;
            const requested = destination.transcript.request(handoff.request, at);
            // The request it repeats returns the answer, and a noise has none.
            if (requested.type !== "request")
              return updateHandoff(call, {
                handoffId,
                kind: "handoff",
                text: "",
                done: true,
                phase: "done",
              });
            telemetry.begin(telemetryId, call.attemptId, at);
            if (requested.messageId === null)
              call.unheardRequests = [
                ...call.unheardRequests.filter((request) => at - request.at <= LATE_REQUEST_MS),
                { words: normalizeLiveVoiceCommand(requested.text), at },
              ];
            const messageId = requested.messageId ?? liveVoiceHandoffMessageId(threadId, handoffId);
            const speech = reserveSpeech(call, threadId, messageId, requested.text);
            noteSpoken(call, { messageId, role: "user", text: requested.text });
            const request = {
              handoffId,
              destination,
              telemetryId,
              messageId,
              request: requested.text,
              speech,
              receivedAt: at,
            };
            return Effect.all(
              [
                stopPresenting(call, "new_request"),
                publish({
                  type: "transcript",
                  threadId,
                  callId: call.callId,
                  role: "user",
                  text: request.request,
                  done: true,
                  messageId: request.messageId,
                }),
                // Only now that it has stopped, and before any later request can tell the same.
                Effect.suspend(() =>
                  followHandoff(call, binding, {
                    ...request,
                    stopNote: takesVoiceContext(request.request)
                      ? takeStopNote(call.deck)
                      : undefined,
                  }),
                ),
              ],
              { discard: true },
            );
          }),
        );
      }
      case "error":
        if (call.status !== "active" || !isContextAppendError(event.message))
          return endedByProvider(call, event.message, event.message);
        return Clock.currentTimeMillis.pipe(
          Effect.tap((at) =>
            Effect.sync(() => {
              call.refusedText = { message: event.message, at };
            }),
          ),
          Effect.andThen(
            Effect.logWarning("Codex refused text added to a live voice call.", {
              threadId: call.destination.threadId,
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
      const modesAfter = yield* readHandoffSequence(input.threadId);
      const target = yield* locks.withLock(
        input.threadId,
        Effect.sync(() => {
          const call = voices.get(input.threadId)?.call;
          return call == null ? undefined : { call, destination: call.destination };
        }),
      );
      if (target === undefined) return { configured: false };
      const { call, destination } = target;
      return yield* handoffSettings.withLock(
        input.threadId,
        Effect.gen(function* () {
          yield* Effect.forEach(destination.sending, Deferred.await, { discard: true });
          if (!isCurrent(call) || call.destination !== destination) return { configured: false };
          const previous = destination.handoffConfig;
          const config = input.handoffConfig;
          const sameModel =
            previous !== undefined &&
            modelSelectionsEqual(previous.modelSelection, config.modelSelection);
          yield* call.callModel.configure(
            input.threadId,
            config.modelSelection,
            previous?.modelSelection,
          );
          destination.handoffConfig = {
            ...config,
            checkedThrough: sameModel ? previous.checkedThrough : modesAfter,
            modesAfter:
              !sameModel &&
              previous !== undefined &&
              previous.runtimeMode === config.runtimeMode &&
              previous.interactionMode === config.interactionMode
                ? previous.modesAfter
                : modesAfter,
          };
          if (!sameModel) recordComposerPick(input.threadId);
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
      const { destination } = call;
      yield* stopPresenting(call, "new_request");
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
            // The call must not leave the thread between this check and the message.
            yield* restore(call.giving.take(1));
            yield* Effect.gen(function* () {
              if (call.destination !== destination)
                return yield* voiceError(threadId, "The call has moved to another thread.");
              const outcome = yield* restore(
                appendToCall(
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
              destination.transcript.remember(messageId, text, yield* Clock.currentTimeMillis);
              noteSpoken(call, { messageId, role: "user", text });
            }).pipe(Effect.ensuring(call.giving.release(1)));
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
          const text = boundSpeech(describeCheckIn(subagent));
          const { outcome, rest } = yield* call.giving.withPermits(1)(speak(call, binding, text));
          yield* updateHandoff(call, {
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

  /** The run that `run` goes on with, after a restart or a stop for safety. */
  const continuedFrom = (run: OrchestrationV2Run | undefined) =>
    run?.restartContinuationOfRunId ?? run?.safeguardsContinuationOfRunId;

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
      const source = continuedFrom(run);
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
      const handedOff =
        (yield* answersHandoff(threadId, call, prompts)) ||
        (yield* tookAny(call.presentedRuns.get(runId)));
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
                ? describeResult(asked.text, answer.text)
                : sharedImage
                  ? // The call cannot see an image, so it waits to hear what the thread made of it.
                    describeImageAnswer(answer.text)
                  : undefined;
          let outcome: AppendOutcome = "refused";
          if (answer !== undefined && speech !== undefined) {
            call.destination.transcript.willReadBack(
              `${answer.text}\n${REST_IN_THREAD}`,
              yield* Clock.currentTimeMillis,
            );
            outcome = (yield* speak(call, binding, speech)).outcome;
          }
          if (outcome === "refused" && appendText !== undefined)
            outcome = yield* appendToCall(
              call,
              appendText({
                providerThreadId,
                role: "developer",
                text: speech ?? describeTurn(turn),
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

  /** What the thread the call is on settles by itself reaches the call until it leaves. */
  const followThread = (call: Call, binding: Binding, afterSequence: number) =>
    Effect.forEach(
      [followCheckIns, followTypedTurns],
      (follow) =>
        follow(call.destination.threadId, call, binding, afterSequence).pipe(
          Effect.forkIn(call.destination.followers),
        ),
      { discard: true },
    );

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
      const { thread, messages, runs } = yield* threads.getThreadRecords(
        threadId,
        ["messages", "runs"],
        { messageRoles: ["user", "assistant"], recentMessageLimit: STARTUP_READ_LIMIT },
      );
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
      const working = runs.findLast(ThreadManagementService.isActiveRun);
      return {
        afterSequence,
        context,
        unanswered,
        projectId: thread.projectId,
        title: thread.title,
        working: messages.find(({ id }) => id === working?.userMessageId),
      };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
      ),
  );

  const start: LiveVoiceServiceShape["start"] = Effect.fn("LiveVoiceService.start")(
    function* (input) {
      const { attemptId, rejoinOf } = input;
      const modesAfter =
        input.handoffConfig === undefined ? null : yield* readHandoffSequence(input.threadId);
      const left = rejoinOf === undefined ? undefined : movedTo.get(rejoinOf);
      const recovered =
        left !== undefined && (yield* Clock.currentTimeMillis) - left.at <= OWED_RESULT_MS
          ? {
              threadId: left.threadId,
              free: yield* takesCalls(left.threadId).pipe(Effect.orElseSucceed(() => false)),
            }
          : undefined;
      // A client can miss that its call moved. Going on elsewhere would leave it with two calls, also
      // when it only missed the answer to this very start.
      const threadOf = () =>
        findVoice(
          (call) =>
            call.attemptId === attemptId ||
            (rejoinOf !== undefined && (call.callId === rejoinOf || call.rejoinOf === rejoinOf)),
        )?.call.destination.threadId ??
        // Another call there refuses this one below, rather than leaving the client with two.
        (recovered !== undefined && (recovered.free || voices.get(recovered.threadId)?.call != null)
          ? recovered.threadId
          : input.threadId);
      return yield* withCurrentLock(
        threadOf,
        Effect.fnUntraced(function* (threadId) {
          if (rejoinOf !== undefined && Option.isSome(yield* streaming.find(threadId)))
            return yield* voiceError(
              threadId,
              new StreamingVoice.StreamingVoiceOnAnotherDeviceError({
                threadId,
                moved: threadId !== input.threadId,
              }).message,
            );
          // The run settings are the ones its composer shows for the thread it knows.
          const handoffConfig = threadId === input.threadId ? input.handoffConfig : undefined;
          const prepared = voices.get(input.threadId);
          if (
            threadId !== input.threadId &&
            prepared?.call === null &&
            prepared.preparedBy === attemptId
          )
            voices.delete(input.threadId);
          const previous = voices.get(threadId);
          if (previous?.call != null && previous.binding !== null) {
            const replaced = previous.call;
            if (input.rejoinOf !== undefined && input.rejoinOf !== replaced.callId)
              return yield* voiceError(
                threadId,
                threadId === input.threadId
                  ? "This thread is on a call on another device. End that one first."
                  : "Your call moved to a thread that is on a call on another device. End that one first.",
              );
            yield* endProviderCall(previous.binding, replaced).pipe(Effect.ignore);
            // Without a network, the client could not say that its call dropped.
            yield* closeCall(
              replaced,
              input.rejoinOf === undefined ? undefined : { dropped: true },
            );
          }
          const { voice, binding } = yield* bindingFor(threadId, input.providerInstanceId);
          const { afterSequence, context, projectId, unanswered } = yield* readStartup(threadId);
          yield* streaming.end(threadId);
          const scope = yield* Scope.fork(serviceScope);
          const callId = yield* random.uuidV4();
          let said = 0;
          const destination: Destination = {
            threadId,
            projectId,
            followers: yield* Scope.fork(scope),
            transcript: new LiveVoiceTranscript(() => liveVoiceMessageId(callId, (said += 1))),
            sending: new Set(),
            actions: new VoiceActions(),
            handoffConfig: handoffConfig && {
              ...handoffConfig,
              checkedThrough: afterSequence,
              modesAfter,
            },
          };
          const call: Call = {
            attemptId: input.attemptId,
            callId,
            rejoinOf,
            providerInstanceId: binding.seat.modelSelection.instanceId,
            scope,
            callModel: yield* models.forCall({
              callId,
              rejoinOf,
              threadId,
              shown: handoffConfig?.modelSelection,
            }),
            destination,
            isConnected: rejoinOf !== undefined,
            answer: yield* Deferred.make<string, LiveVoiceRpcError>(),
            handoffs: new Map(),
            knownMessages: new Set(),
            requests: new Map(),
            returnedAnswers: new Set(),
            returnedAt: new Map(),
            saves: 0,
            heardTyped: new Set(),
            typing: yield* Semaphore.make(1),
            refusedText: null,
            giving: yield* Semaphore.make(1),
            spoken: [],
            given: new Map(),
            // A client that rejoins goes on with the same conversation.
            previousThreadId: rejoinOf === undefined ? undefined : movedTo.get(rejoinOf)?.from,
            cadence: new LiveVoiceSpeechCadence(),
            held: false,
            deck: undefined,
            hearing: undefined,
            betweenReplies: Latch.makeUnsafe(true),
            step: undefined,
            replyStep: undefined,
            stepReplies: new Map(),
            presenting: yield* Semaphore.make(1),
            stoppedAt: 0,
            presentedAt: 0,
            replacedAt: 0,
            userTurn: undefined,
            unheardRequests: [],
            presentedRuns: new Map(),
            status: "starting",
          };
          const now = yield* Clock.currentTimeMillis;
          const waiting = owed.get(threadId);
          const unheard = (
            waiting === undefined || now - waiting.since > OWED_RESULT_MS ? [] : waiting.handoffs
          ).map((handoff) => {
            // The last call may have asked for it on another thread before it moved to this one.
            return {
              ...handoff,
              destination:
                handoff.destination.threadId === threadId ? destination : handoff.destination,
            };
          });
          for (const handoff of unheard)
            if (handoff.destination === destination)
              destination.transcript.remember(handoff.messageId, handoff.request, now, true);
          if (
            unanswered !== undefined &&
            !unheard.some(({ messageId }) => messageId === unanswered.id)
          )
            destination.transcript.remember(unanswered.id, unanswered.text, now);
          voice.preparedBy = null;
          voice.call = call;
          if (handoffConfig) recordComposerPick(threadId);
          const realtimeEvents = yield* binding.realtime.subscribe.pipe(Scope.provide(call.scope));
          yield* Stream.runForEach(realtimeEvents, (event) =>
            handleRealtimeEvent(call, binding, event),
          ).pipe(Effect.forkIn(call.scope));
          yield* publishStatus(call, "starting");
          const answerSdp = yield* negotiate(threadId, call, binding, input, context).pipe(
            Effect.timeoutOrElse({
              duration: ANSWER_TIMEOUT,
              orElse: () =>
                Effect.fail(voiceError(threadId, "Codex did not return a WebRTC answer.")),
            }),
            Effect.tapError((error) =>
              endProviderCall(binding, call).pipe(
                Effect.ignore,
                Effect.andThen(closeCall(call, { error: error.message })),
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
          yield* followThread(call, binding, afterSequence);
          call.status = "active";
          yield* publishStatus(call, "active");
          // Only now, so that a call that could not start leaves them to the next one.
          owed.delete(threadId);
          for (const handoff of unheard)
            yield* followHandoff(call, binding, { ...handoff, owed: true, presented: [] });
          return { callId: call.callId, answerSdp };
        }),
      );
    },
    // Another thread's open cannot replace a session opened here before `keepAlive` holds it.
    Effect.scoped,
  );

  /**
   * The live call that asks for something about itself, and what it asked the turn for. A turn acts
   * on the call that asked for it, wherever that is by now, and never on another one that has started
   * on the turn's thread since. Undefined when that call has ended.
   */
  const findAskingVoice = Effect.fn("LiveVoiceService.findAskingVoice")(
    function* (input: { readonly threadId: ThreadId } & LiveVoiceCaller) {
      const { threadId } = input;
      const active = (matches: (call: Call) => boolean, asked: ReadonlyArray<MessageId> = []) => {
        const voice = findVoice((call) => call.status === "active" && matches(call));
        return (
          voice && {
            ...voice,
            asked: asked.flatMap((id) => voice.call.requests.get(id) ?? []),
          }
        );
      };
      if ("callId" in input)
        return { voice: active(({ callId }) => callId === input.callId), messageIds: [] };
      const asked: Array<MessageId> = [];
      for (let runId = input.runId ?? undefined; runId !== undefined;) {
        const { messageIds, run } = yield* readPrompts(threadId, runId);
        asked.push(...messageIds.filter(isLiveVoiceMessageId));
        runId = continuedFrom(run);
      }
      // A later call only says the result of what an ended one asked for. The turn is not its own.
      const askers = new Set(
        asked.map(
          (id) =>
            findVoice(({ requests }) => {
              const request = requests.get(id);
              return request !== undefined && request.owed !== true;
            })?.call,
        ),
      );
      if (askers.size > 1)
        return yield* voiceError(
          threadId,
          "More than one call asked for this turn. Have the user ask again once it is done.",
        );
      const [asker] = askers;
      return {
        voice:
          asked.length === 0
            ? active(({ destination }) => destination.threadId === threadId)
            : active((call) => call === asker, asked),
        messageIds: asked,
      };
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
      ),
  );

  /** The streaming call that asked for a turn, wherever it is by now, or that a client names. */
  const findAskingStreaming = (
    caller: LiveVoiceCaller,
    messageIds: ReadonlyArray<MessageId>,
  ): Effect.Effect<Option.Option<StreamingVoice.StreamingVoiceCall>> =>
    streaming.findCall((call) =>
      "callId" in caller
        ? call.callId === caller.callId
        : messageIds.length > 0 && messageIds.every(call.ownsRequest),
    );

  /** Whether a call can go on there. Workflow steps and native subagents take no messages. */
  const takesCalls = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(
        Effect.map(
          (shell) =>
            shell !== null &&
            shell.deletedAt === null &&
            shell.archivedAt === null &&
            shell.lineage.workflowStep !== true &&
            !isProviderNativeSubagentThread(shell),
        ),
      );

  const projectTitle = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = yield* projects.get(projectId);
    return Option.getOrUndefined(project)?.title ?? null;
  });

  /** Reads what a call has to know about a thread, before anything of the call changes. */
  const readThread = Effect.fn("LiveVoiceService.readThread")(
    function* (threadId: ThreadId, call: Call, change: "switched" | "refreshed") {
      const { afterSequence, context, projectId, title, working } = yield* readStartup(threadId);
      const project = yield* projectTitle(projectId);
      const shown = yield* stage.get(threadId);
      const snapshot = describeThread({
        change,
        title,
        project,
        conversation: context,
        // What the call itself asked for is no news to it.
        working: working === undefined || call.requests.has(working.id) ? undefined : working.text,
        stage: { layout: shown.layout, open: describeStage(shown) },
        prepared:
          waitingPresentations.get(threadId, yield* Clock.currentTimeMillis).steps.length > 0,
      });
      const thread: LiveVoiceThread = { threadId, title, project };
      return { afterSequence, projectId, snapshot, thread };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
      ),
  );

  /** Whether Codex confirmed all of it. Caller holds `call.giving`. */
  const giveSnapshot = Effect.fnUntraced(function* (
    call: Call,
    { nativeThreadId, realtime }: Binding,
    { messages, pieces }: LiveVoiceThreadSnapshot,
  ) {
    const { appendText } = realtime;
    if (appendText === undefined) return false;
    for (const text of pieces) {
      const outcome = yield* appendToCall(
        call,
        appendText({ providerThreadId: nativeThreadId, role: "developer", text }),
      );
      if (outcome !== "taken") return false;
    }
    for (const { id } of messages) call.knownMessages.add(id);
    return true;
  });

  /** A caller that goes away, such as a stopped turn, must not leave the call half told. */
  const inCall = <A>(threadId: ThreadId, call: Call, effect: Effect.Effect<A, LiveVoiceRpcError>) =>
    call.giving
      .withPermits(1)(effect)
      .pipe(
        Effect.forkIn(call.scope),
        Effect.flatMap(Fiber.await),
        Effect.flatMap((exit) =>
          Exit.hasInterrupts(exit)
            ? Effect.fail(voiceError(threadId, "The call ended before that was done."))
            : exit,
        ),
      );

  const hasCall = Effect.fnUntraced(function* (threadId: ThreadId) {
    return voices.get(threadId)?.call != null || Option.isSome(yield* streaming.find(threadId));
  });

  /** Fails if no call can move there. Caller holds the thread. */
  const checkMayMoveTo = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (yield* hasCall(threadId)) return yield* voiceError(threadId, MOVE_REFUSALS.occupied);
    // It can have been archived since it was found.
    const isOpen = yield* takesCalls(threadId).pipe(
      Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
    );
    if (!isOpen) return yield* voiceError(threadId, MOVE_REFUSALS.gone);
  });

  /** Whether it moved. Caller holds `call.giving`. */
  const moveCall = Effect.fn("LiveVoiceService.moveCall")(function* (
    call: Call,
    binding: Binding,
    { afterSequence, projectId, thread }: Effect.Success<ReturnType<typeof readThread>>,
  ) {
    const { threadId } = thread;
    const from = call.destination;
    // The same switch asked for twice at once.
    if (from.threadId === threadId) return false;
    const move = Effect.gen(function* () {
      const voice = voices.get(from.threadId);
      if (voice?.call !== call || call.status !== "active")
        return yield* voiceError(threadId, MOVE_REFUSALS.ended);
      yield* checkMayMoveTo(threadId);
      const at = yield* Clock.currentTimeMillis;
      const followers = yield* Scope.fork(call.scope);
      yield* Scope.close(from.followers, Exit.void);
      const { rows, next } = from.transcript.leave(at);
      const said = rows.map(
        (row) => [row, row.role === "assistant" ? stepOf(call, row) : undefined] as const,
      );
      // What the call says from here on belongs to the other thread.
      call.replyStep = undefined;
      call.stepReplies.clear();
      // No handoff settings yet: the thread's own apply until a client shows its composer.
      call.destination = {
        threadId,
        projectId,
        followers,
        transcript: next,
        sending: new Set(),
        actions: new VoiceActions(),
        handoffConfig: undefined,
      };
      call.previousThreadId = from.threadId;
      call.deck = undefined;
      voices.delete(from.threadId);
      voices.set(threadId, voice);
      for (const [callId, moved] of movedTo)
        if (
          at - moved.at > OWED_RESULT_MS &&
          findVoice((other) => other.callId === callId) === undefined
        )
          movedTo.delete(callId);
      movedTo.set(call.callId, { threadId, from: from.threadId, at });
      yield* publish({
        type: "switched",
        threadId,
        callId: call.callId,
        fromThreadId: from.threadId,
      });
      yield* followThread(call, binding, afterSequence);
      yield* Effect.forEach(said, ([row, step]) => saveSpeech(from.threadId, call, row, step), {
        discard: true,
      });
    }).pipe(Effect.uninterruptible);
    yield* withBothThreads(locks, [from.threadId, threadId], move);
    return true;
  });

  const placeOf = ({ destination, previousThreadId }: Call): CallPlace => ({
    threadId: destination.threadId,
    previousThreadId,
  });

  /** The thread a call is to move to, or why it stays. Without an id, the one it was on before. */
  const chooseThread = Effect.fnUntraced(
    function* (toThreadId: ThreadId | undefined, placeOf: () => CallPlace) {
      const chosen = toThreadId ?? placeOf().previousThreadId;
      const shell = chosen === undefined ? null : yield* threads.getThreadShell(chosen);
      if (shell === null || !(yield* takesCalls(shell.id))) return { status: "not-found" } as const;
      const project = yield* projectTitle(shell.projectId);
      const thread: LiveVoiceThread = { threadId: shell.id, title: shell.title, project };
      return shell.id === placeOf().threadId
        ? ({ status: "already-there", thread } as const)
        : ({ status: "found", thread } as const);
    },
    (effect, _toThreadId, placeOf) =>
      effect.pipe(
        Effect.mapError((cause) =>
          voiceError(placeOf().threadId, "Could not look for the thread.", cause),
        ),
      ),
  );

  /** Moves a streaming call, for something said on it or for the agent it asked. */
  const switchStreaming = Effect.fn("LiveVoiceService.switchStreaming")(function* (
    call: StreamingVoice.StreamingVoiceCall,
    toThreadId: ThreadId | undefined,
    asker: MoveAsker,
  ): Effect.fn.Return<LiveVoiceSwitchThreadResult, LiveVoiceRpcError> {
    const chosen = yield* chooseThread(toThreadId, () => call);
    if (chosen.status !== "found") return chosen;
    const { thread } = chosen;
    while (true) {
      const from = call.threadId;
      // The same switch asked for twice at once.
      if (from === thread.threadId) return { status: "already-there", thread };
      const isDone = yield* withBothThreads(
        locks,
        [from, thread.threadId],
        Effect.gen(function* () {
          // Another switch can have come first.
          if (call.threadId !== from) return false;
          yield* call.move(thread, asker, checkMayMoveTo(thread.threadId));
          // What is left of a presentation is about the thread it was made for.
          delete streamingPresentation(call).deck;
          return true;
        }),
      );
      if (isDone) return { status: "switched", thread };
    }
  });

  const switchThread: LiveVoiceServiceShape["switchThread"] = Effect.fn(
    "LiveVoiceService.switchThread",
  )(function* (input) {
    const { voice, messageIds } = yield* findAskingVoice(input);
    if (voice === undefined) {
      const streamingCall = yield* findAskingStreaming(input, messageIds);
      if (Option.isNone(streamingCall))
        return yield* voiceError(input.threadId, "There is no live call here to change.");
      return yield* switchStreaming(streamingCall.value, input.toThreadId, {
        type: "agent",
        messageId: messageIds.at(-1),
      });
    }
    const { binding, call } = voice;
    const asked = voice.asked.at(-1);
    const chosen = yield* chooseThread(input.toThreadId, () => placeOf(call));
    if (chosen.status !== "found") return chosen;
    const { thread } = chosen;
    const target = yield* readThread(thread.threadId, call, "switched");
    yield* stopPresenting(call, "thread_switched");
    return yield* inCall(
      thread.threadId,
      call,
      Effect.gen(function* () {
        if (!(yield* moveCall(call, binding, target)))
          return { status: "already-there" as const, thread };
        if (asked !== undefined)
          yield* addTiming(call, asked, { switchedThreadId: thread.threadId });
        const contextUpdated = yield* giveSnapshot(call, binding, target.snapshot);
        return { status: "switched" as const, thread, contextUpdated };
      }),
    );
  });

  const refreshContext: LiveVoiceServiceShape["refreshContext"] = Effect.fn(
    "LiveVoiceService.refreshContext",
  )(function* (input) {
    const { voice, messageIds } = yield* findAskingVoice(input);
    if (voice === undefined) {
      const streamingCall = yield* findAskingStreaming(input, messageIds);
      if (Option.isNone(streamingCall))
        return yield* voiceError(input.threadId, "There is no live call here to change.");
      const { threadId } = streamingCall.value;
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(
          Effect.mapError((cause) => voiceError(threadId, "Could not read the thread.", cause)),
        );
      if (shell === null) return yield* voiceError(threadId, "Could not read the thread.");
      const project = yield* projectTitle(shell.projectId).pipe(
        Effect.mapError((cause) => voiceError(threadId, "Could not read the project.", cause)),
      );
      return {
        thread: { threadId, title: shell.title, project },
        contextUpdated: false,
        note: "The thread's own model answers on this streaming call and already has its context.",
      };
    }
    const { binding, call } = voice;
    const { snapshot, thread } = yield* readThread(call.destination.threadId, call, "refreshed");
    yield* stopPresenting(call, "new_request");
    const contextUpdated = yield* inCall(
      thread.threadId,
      call,
      // A switch that got in between has told the call about the thread it is on now.
      Effect.suspend(() =>
        call.destination.threadId === thread.threadId
          ? giveSnapshot(call, binding, snapshot)
          : Effect.succeed(false),
      ),
    );
    return { thread, contextUpdated };
  });

  /** Plays a deck from where it is. Whoever calls this has made it the call's own just before. */
  const playOnCall = Effect.fn("LiveVoiceService.playOnCall")(function* (
    call: Call,
    binding: Binding,
    threadId: ThreadId,
    deck: PresentationDeck,
  ) {
    const play = playDeckOnStage(
      stage,
      threadId,
      call.callId,
      deck,
      {
        mayGoOn: () =>
          isCurrent(call) &&
          call.status === "active" &&
          !call.held &&
          call.deck === deck &&
          call.destination.threadId === threadId,
        newCueId: random.uuidV4(),
        saveRow: saveStepRow(threadId, call),
        speakAndWait: Effect.fnUntraced(
          function* (step) {
            const { accepted, say } = step;
            const replying = !call.betweenReplies.isOpen();
            const speech = (call.step = new StepSpeech(deck, step));
            // Heard from here on, since the voice can begin before Codex confirms the text.
            const hearing = (call.hearing = yield* Queue.unbounded<HeardReply>());
            const { outcome } = yield* speak(call, binding, say);
            if (outcome === "refused") return "speech_refused" as const;
            if (outcome === "taken" && accepted) yield* Deferred.succeed(accepted, true);
            const end = yield* awaitSpoken(say, hearing, replying);
            if (end === "reply_done" || end === "reply_quiet") speech.complete();
            // Codex did not say whether it had the text, but it has said it.
            if (end !== "no_speech" && accepted) yield* Deferred.succeed(accepted, true);
            return end;
          },
          Effect.ensuring(
            Effect.sync(() => {
              call.hearing = undefined;
              call.step?.keep();
              call.step = undefined;
            }),
          ),
        ),
        log: (record) =>
          Effect.logInfo("live_voice.presentation.step", {
            callId: call.callId,
            attemptId: call.attemptId,
            presentationId: deck.presentationId,
            ...record,
          }),
      },
      (cueId, startedAtMs, revision) =>
        publishStatus(call, call.status, {
          cue: { cueId, startedAtMs, stageThreadId: threadId, stageRevision: revision },
        }),
    );
    const { owners } = deck;
    // Codex acknowledges queued speech before it finishes speaking. Its final transcript can be lost.
    const ready = call.betweenReplies.await.pipe(Effect.timeoutOption("1 minute"));
    // Held to the end, so no other result is said between two steps or taken for one of them.
    deck.fiber = yield* call.giving
      .withPermits(1)(Effect.andThen(ready, play))
      .pipe(Effect.ensuring(refuseRest(owners)), Effect.forkIn(call.scope));
  });

  type PresentRequest = Pick<LiveVoicePresentInput, "mode"> & {
    readonly threadId: ThreadId;
    readonly added: ReadonlyArray<PresentationStep>;
    readonly resume: boolean;
    /** Of the steps it adds or resumes. */
    readonly accepted: Deferred.Deferred<boolean>;
    /** When it came, by `ticks` and by the Stage's revision, before anything was read for it. */
    readonly askedAt: number;
    readonly stageSince: number;
  };

  const outdated = (threadId: ThreadId) =>
    voiceError(
      threadId,
      "A presentation that was asked for later has taken the place of this one.",
    );

  /** `added` after the steps that are still to be said. */
  const joinSteps = (
    { added, threadId }: PresentRequest,
    before: PreparedSteps,
  ): Effect.Effect<PreparedSteps, LiveVoiceRpcError> => {
    const { length } = stepsLeft(before);
    if (length + added.length > LIVE_VOICE_MAX_CUES)
      return Effect.fail(
        voiceError(
          threadId,
          `${length} steps are still to be said, and there can be ${LIVE_VOICE_MAX_CUES}.`,
        ),
      );
    return length + added.length === 0
      ? Effect.fail(voiceError(threadId, "There is no presentation to resume."))
      : Effect.succeed({ ...before, steps: [...before.steps, ...added] });
  };

  /**
   * The deck the call has after a request, and what tells whether the call took the words that were
   * asked for. Undefined when the call has left the thread. Caller holds `call.presenting`.
   */
  const presentOnCall = Effect.fn("LiveVoiceService.presentOnCall")(function* (
    call: Call,
    binding: Binding,
    request: PresentRequest,
  ): Effect.fn.Return<
    | {
        readonly deck: PresentationDeck;
        readonly accepted: Deferred.Deferred<boolean> | undefined;
      }
    | undefined,
    LiveVoiceRpcError
  > {
    const { accepted, added, askedAt, mode, resume, stageSince, threadId } = request;
    const goesOn = resume || mode === "append";
    const isHere = () =>
      isCurrent(call) && call.status === "active" && call.destination.threadId === threadId;
    if (!isHere()) return undefined;
    if ((goesOn ? call.replacedAt : call.presentedAt) > askedAt) return yield* outdated(threadId);
    const extended = yield* Effect.suspend(() => {
      const { deck } = call;
      if (!isHere() || !goesOn || deck === undefined || stepsLeft(deck).length === 0)
        return Effect.undefined;
      if (resume)
        return Effect.succeed(
          deck.playing ? { deck, accepted: deck.steps[deck.next]?.accepted } : undefined,
        );
      return joinSteps(request, deck).pipe(
        Effect.map(() => {
          call.presentedAt = Math.max(call.presentedAt, askedAt);
          deck.steps = [...deck.steps, ...added];
          if (deck.playing) deck.owners.add(accepted);
          return { deck, accepted };
        }),
      );
    });
    if (extended !== undefined) return extended;
    while (call.deck?.playing === true) yield* stopPresenting(call, "replaced");
    const isStageTaken = (yield* stage.userRevision(threadId)) > stageSince;
    const presentationId = yield* random.uuidV4();
    const now = yield* Clock.currentTimeMillis;
    // In one step, since the user can stop, hold or move the call at any time before it.
    const deck = yield* Effect.suspend(
      (): Effect.Effect<PresentationDeck | undefined, LiveVoiceRpcError> => {
        if (!isHere()) return Effect.undefined;
        const playing = !call.held && !isStageTaken && call.stoppedAt < askedAt;
        const begin = (next: PresentationDeck) => {
          call.deck = next;
          call.presentedAt = Math.max(call.presentedAt, askedAt);
          if (!goesOn) call.replacedAt = askedAt;
          if (playing) call.userTurn &&= { said: "", isEarlier: true };
          return next;
        };
        const paused = resume && stepsLeft(call.deck).length > 0 ? call.deck : undefined;
        if (paused !== undefined)
          return Effect.succeed(
            begin(
              Object.assign(paused, {
                // Whoever resumes them is answered by them.
                steps: paused.steps.map((step, index) =>
                  index < paused.next ? step : { ...step, accepted },
                ),
                playing,
                owners: new Set([accepted]),
                stageSince,
                stoppedBy: undefined,
                isTold: false,
              }),
            ),
          );
        const kept = goesOn ? waitingPresentations.get(threadId, now) : noSteps();
        return joinSteps(request, kept).pipe(
          Effect.map(({ highlights, next, progress, steps }) => {
            waitingPresentations.take(threadId, now);
            return begin({
              steps: resume ? steps.map((step) => ({ ...step, accepted })) : steps,
              next,
              progress,
              highlights,
              presentationId,
              threadId,
              saving: Semaphore.makeUnsafe(1),
              playing,
              owners: new Set([accepted]),
              stageSince,
            });
          }),
        );
      },
    );
    if (deck === undefined) return undefined;
    if (deck.playing) yield* playOnCall(call, binding, threadId, deck);
    return { deck, accepted };
  }, Effect.uninterruptible);

  /** Keeps steps for the next call. Caller holds the thread lock, so no call can come or go. */
  const queueForCall = Effect.fn("LiveVoiceService.queueForCall")(function* (
    request: PresentRequest,
  ): Effect.fn.Return<LiveVoicePresentResult, LiveVoiceRpcError> {
    const { askedAt, mode, resume, stageSince, threadId } = request;
    const now = yield* Clock.currentTimeMillis;
    const before = waitingPresentations.get(threadId, now);
    const goesOn = resume || mode === "append";
    if (!goesOn && before.askedAt > askedAt) return yield* outdated(threadId);
    const waiting = goesOn ? before : noSteps();
    const joined = yield* joinSteps(request, waiting);
    const { highlights, progress, steps } = joined;
    const [first] = steps;
    let appliedFirstStage = false;
    let unshown = "";
    // Another call on the thread can be showing something else.
    if (
      waiting.steps.length === 0 &&
      first?.stage !== undefined &&
      voices.get(threadId)?.call == null &&
      Option.isNone(yield* streaming.find(threadId))
    ) {
      const applied = yield* applyStageStep(
        stage,
        threadId,
        first.stage,
        progress,
        highlights,
        stageSince,
      ).pipe(
        Effect.catch((error) => {
          // Asked for again, what it has already closed would be gone twice.
          const needsWindow = error._tag === "StageTargetError" && error.target === "window";
          if (progress.done === 0 && !needsWindow)
            return Effect.fail(voiceError(threadId, error.message));
          unshown = ` The first step could not show all of its visuals: ${error.message}`;
          return Effect.succeed("failed" as const);
        }),
      );
      appliedFirstStage = applied === "applied";
    }
    if (!resume)
      waitingPresentations.put(
        threadId,
        { ...joined, askedAt: Math.max(before.askedAt, askedAt) },
        now,
      );
    return {
      status: "queued_for_call",
      totalSteps: stepsLeft(joined).length,
      appliedFirstStage,
      note: `No live call of this turn is on the thread. The steps wait 15 minutes for one, and nothing has been said yet: reply as usual.${unshown}`,
    };
  });

  const presentOnStreaming = Effect.fn("LiveVoiceService.presentOnStreaming")(function* (
    call: StreamingVoice.StreamingVoiceCall,
    request: PresentRequest,
    runId: RunId | null,
  ): Effect.fn.Return<LiveVoicePresentResult, LiveVoiceRpcError> {
    const { askedAt, mode, resume, stageSince, threadId } = request;
    const answer = runId === null ? undefined : yield* call.answerFor(runId);
    const state = streamingPresentation(call);
    const previous = state.deck;
    const goesOn = resume || mode === "append";
    if ((goesOn ? state.replacedAt : state.presentedAt) > askedAt) return yield* outdated(threadId);
    const remaining = goesOn ? stepsLeft(previous) : [];
    const now = yield* Clock.currentTimeMillis;
    const before =
      goesOn && previous !== undefined && remaining.length > 0
        ? previous
        : goesOn
          ? waitingPresentations.get(threadId, now)
          : noSteps();
    const { highlights, next, progress, steps } = yield* joinSteps(request, before);
    const extendsDeck =
      previous !== undefined && goesOn && remaining.length > 0 && (previous.playing || !resume);
    // Resuming paused or queued steps answers the request that starts them again.
    const spoken = resume && !extendsDeck ? steps.map((step) => ({ ...step })) : steps;
    if (answer !== undefined)
      for (const step of resume && !extendsDeck ? spoken.slice(next) : request.added)
        streamingAnswers.set(step, answer);
    const result = (playing: boolean): LiveVoicePresentResult => ({
      status: playing ? "presenting" : "paused",
      totalSteps: steps.length - next,
      note: playing
        ? PRESENTING_NOTE
        : "The presentation is paused, so these steps are not being said. Reply as usual.",
    });
    if (!extendsDeck && previous?.fiber !== undefined) {
      if (previous.playing) previous.stoppedBy = "replaced";
      yield* Fiber.interrupt(previous.fiber);
    }
    const presentationId = yield* random.uuidV4();
    const userRevision = yield* stage.userRevision(threadId);
    // It can have ended in all that time, and what it left waits for the next call by now.
    if (Option.getOrUndefined(yield* streaming.find(threadId)) !== call)
      return yield* queueForCall(request);
    state.presentedAt = Math.max(state.presentedAt, askedAt);
    if (!goesOn) state.replacedAt = askedAt;
    if (extendsDeck) {
      previous.steps = [...previous.steps, ...request.added];
      return result(previous.playing);
    }

    waitingPresentations.take(threadId, now);
    const playing = userRevision <= stageSince && state.stoppedAt < askedAt;
    const deck: PresentationDeck = {
      presentationId,
      threadId,
      saving: Semaphore.makeUnsafe(1),
      steps: spoken,
      next,
      progress,
      highlights,
      playing,
      stageSince,
      owners: new Set(),
    };
    state.deck = deck;
    if (!playing) return result(false);
    deck.fiber = yield* call
      .present(
        (say) =>
          playDeckOnStage(stage, threadId, call.callId, deck, {
            mayGoOn: () => deck.playing,
            newCueId: random.uuidV4(),
            speakAndWait: (step) =>
              say(step.say, {
                answer: streamingAnswers.get(step),
                messageId: step.row.messageId,
                onHeard: (isWhole) => {
                  step.row.words = step.say;
                  if (isWhole && deck.current) deck.current.record.waitReason = "reply_done";
                },
              }).pipe(Effect.map((end) => (end === "played" ? "reply_done" : "no_speech"))),
            saveRow: Effect.fnUntraced(
              function* ({ messageId }, text) {
                const commandId = CommandId.make(`${messageId}:save:${yield* random.uuidV4()}`);
                yield* threads.dispatch({
                  type: "voice.transcript.append",
                  commandId,
                  threadId,
                  messageId,
                  role: "assistant",
                  text,
                });
              },
              // Causes can quote what was said.
              Effect.catchCause(() =>
                Effect.logWarning("Streaming voice could not save a transcript row.", {
                  callId: call.callId,
                }),
              ),
            ),
            log: (record) =>
              Effect.logInfo("live_voice.presentation.step", {
                callId: call.callId,
                presentationId: deck.presentationId,
                ...record,
              }),
          }),
        {
          onStop: (reason) => {
            deck.stoppedBy ??= reason;
            deck.playing = false;
          },
        },
      )
      .pipe(
        Effect.asVoid,
        Effect.interruptible,
        Effect.ensuring(
          Effect.sync(() => {
            deck.playing = false;
            if (deck.stoppedBy === "stage_changed") state.stoppedAt = ticks += 1;
          }),
        ),
        Effect.forkIn(serviceScope, { startImmediately: true }),
      );
    return result(true);
  }, Effect.uninterruptible);

  type PresentForCallOrAgentTurn = (
    input: LiveVoicePresentInput & { readonly threadId: ThreadId } & LiveVoiceCaller,
  ) => ReturnType<LiveVoiceServiceShape["present"]>;
  const present: PresentForCallOrAgentTurn = Effect.fn("LiveVoiceService.present")(
    function* (input) {
      const { mode, resume = false, steps, threadId } = input;
      const runId = "runId" in input ? input.runId : null;
      if (resume === (steps !== undefined))
        return yield* voiceError(threadId, "Give either `steps` or `resume: true`.");
      const askedAt = (ticks += 1);
      const { revision: stageSince } = yield* stage.get(threadId);
      const accepted = yield* Deferred.make<boolean>();
      const rowsId = yield* random.uuidV4();
      const added = (steps ?? []).map((cue, index): PresentationStep => ({
        ...cue,
        say: boundSpeech(cue.say, "", ""),
        row: { messageId: liveVoiceMessageId(rowsId, index + 1), words: "", saved: "" },
        accepted,
      }));
      const request = { threadId, added, mode, resume, accepted, askedAt, stageSince };
      const { voice, messageIds } = yield* findAskingVoice(input);
      const presented =
        voice === undefined || voice.call.destination.threadId !== threadId
          ? undefined
          : voice.binding.realtime.appendSpeech === undefined
            ? yield* voiceError(threadId, "This Codex version cannot present on a call.")
            : yield* voice.call.presenting.withPermits(1)(
                presentOnCall(voice.call, voice.binding, request),
              );
      if (voice === undefined || presented === undefined)
        return yield* locks.withLock(
          threadId,
          Effect.gen(function* () {
            if (voice === undefined) {
              const call = Option.filter(
                yield* findAskingStreaming(input, messageIds),
                (asker) => asker.threadId === threadId,
              );
              if (Option.isSome(call)) return yield* presentOnStreaming(call.value, request, runId);
            }
            if ("callId" in input) return yield* outdated(threadId);
            return yield* queueForCall(request);
          }),
        );
      const { deck } = presented;
      const totalSteps = stepsLeft(deck).length;
      if (!deck.playing)
        return {
          status: "paused",
          totalSteps,
          note: "The user has paused the call or its presentation, so these steps are not being said. Reply as usual.",
        };
      const owners = presented.accepted === undefined ? [] : [presented.accepted];
      for (const handoff of voice.asked)
        handoff.presented = [...(handoff.presented ?? []), ...owners];
      const { presentedRuns } = voice.call;
      if (runId !== null)
        presentedRuns.set(runId, [...(presentedRuns.get(runId) ?? []), ...owners]);
      return {
        status: "presenting",
        totalSteps,
        note: PRESENTING_NOTE,
      };
    },
  );

  const openStreaming: LiveVoiceServiceShape["openStreaming"] = Effect.fn(
    "LiveVoiceService.openStreaming",
  )(function* (input) {
    return yield* streaming.open(input, {
      claim: (threadOf, open) =>
        withCurrentLock(
          threadOf,
          Effect.fnUntraced(function* (threadId) {
            const voice = voices.get(threadId);
            if (voice?.call != null && voice.binding !== null) {
              const { binding, call } = voice;
              if (input.rejoinOf !== undefined)
                return yield* new StreamingVoice.StreamingVoiceOnAnotherDeviceError({
                  threadId,
                  moved: threadId !== input.threadId,
                });
              yield* Effect.gen(function* () {
                yield* endProviderCall(binding, call).pipe(Effect.ignore);
                yield* closeCall(call);
              }).pipe(Effect.uninterruptible);
            }
            return yield* open(threadId);
          }),
        ),
      takesCalls: (threadId) => takesCalls(threadId).pipe(Effect.orElseSucceed(() => false)),
      switchThread: switchStreaming,
      resume: (call, now) =>
        resumePresentation(call.threadId, call.callId, streamingPresentations.get(call)?.deck, now),
      describe: Effect.fnUntraced(function* (threadId, callId) {
        const call = Option.getOrUndefined(yield* streaming.find(threadId));
        if (call?.callId !== callId) return undefined;
        const last = streamingPresentations.get(call)?.deck;
        // The call can have just left the thread that it was presenting on.
        const deck = last?.threadId === threadId ? last : undefined;
        const notes = yield* describeCall(threadId, deck);
        const stopped = takeStopNote(deck);
        return {
          text: [...(stopped === undefined ? [] : [stopped.text]), ...notes].join("\n\n"),
          giveBack: () => stopped?.giveBack(),
        };
      }),
      onInterruption: (call) => {
        streamingPresentation(call).stoppedAt = ticks += 1;
      },
      onEnd: (call) => {
        const { deck, presentedAt } = streamingPresentation(call);
        // Before it has wound up, so that a presentation on the next call can only come later.
        return keepForNextCall(deck, presentedAt);
      },
    });
  });

  const stop: LiveVoiceServiceShape["stop"] = Effect.fn("LiveVoiceService.stop")(function* (input) {
    // A client can end a call before it learns that the call has moved.
    const threadOf = () =>
      findVoice(({ attemptId }) => attemptId === input.attemptId)?.call.destination.threadId ??
      input.threadId;
    return yield* withCurrentLock(
      threadOf,
      Effect.fnUntraced(function* (threadId) {
        const voice = voices.get(threadId);
        if (voice === undefined) return { stopped: false };
        const { binding, call } = voice;
        if (call === null && voice.preparedBy === input.attemptId) voices.delete(threadId);
        if (binding === null || call?.attemptId !== input.attemptId) return { stopped: false };
        voices.delete(threadId);
        // Nobody comes back for a call that the user ended.
        if (input.dropped !== true) movedTo.delete(call.callId);
        call.status = "stopping";
        yield* publishStatus(call, "stopping");
        const stopped = yield* Effect.result(endProviderCall(binding, call));
        const error = stopped._tag === "Failure" ? stopped.failure : undefined;
        yield* closeCall(call, {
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
                  ...(call.destination.modelPick ? { modelPick: call.destination.modelPick } : {}),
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
    openStreaming,
    stop,
    sendText,
    switchThread,
    refreshContext,
    present,
    reportTiming: Effect.fn("LiveVoiceService.reportTiming")(function* (input) {
      if (input.media !== undefined) {
        // The client is not trusted to have sent only names.
        const events: Record<string, number> = {};
        for (const [type, count] of Object.entries(input.media.events)) {
          const name = liveVoiceEventName(type);
          events[name] = (events[name] ?? 0) + count;
        }
        yield* Effect.logInfo("live_voice.media.diagnostics", {
          attemptId: input.attemptId,
          events,
          bargeIns: input.media.bargeIns,
        });
      }
      if (input.streaming !== undefined)
        yield* Effect.logInfo("streaming_voice.client", {
          attemptId: input.attemptId,
          ...input.streaming,
        });
      if (input.clientCrash !== undefined) {
        yield* logLiveVoiceClientCrash(input.clientCrash);
        return { loggedCrashId: input.clientCrash.id };
      }
      telemetry.report(input, yield* Clock.currentTimeMillis);
      if (input.listening === undefined && input.cueId === undefined) return;
      const call = findVoice(({ attemptId }) => attemptId === input.attemptId)?.call;
      if (call === undefined) return;
      const step = call.deck?.current;
      if (step !== undefined && step.cueId === input.cueId)
        step.record.cueStepToPaintMs ??= input.cueStepToPaintMs ?? null;
      if (input.listening === undefined) return;
      if (input.listening !== "interrupted") call.held = input.listening === "held";
      if (input.listening !== "live") yield* stopPresenting(call, call.held ? "held" : "barge_in");
    }),
    subscribe,
    composerRevision: (threadId) => composerRevisions.get(threadId),
    hasCall,
  });
});

export const layer = Layer.effect(LiveVoiceService, make);
