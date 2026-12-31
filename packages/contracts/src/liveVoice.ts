import * as Schema from "effect/Schema";

import {
  CommandId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import type { ServerProvider } from "./server.ts";
import {
  STAGE_MAX_HIGHLIGHTS,
  StageAlignment,
  StageArtifactId,
  StageDiagramNodes,
  StageSource,
  StageFoldedRanges,
  StageLayout,
  StagePaneIndex,
  StagePath,
  StageQuote,
  StageRows,
  StageText,
  StageTurnId,
  StageWeights,
  StageWindowControls,
} from "./stage.ts";

export class LiveVoiceRpcError extends Schema.TaggedError<LiveVoiceRpcError>()(
  "LiveVoiceRpcError",
  {
    threadId: ThreadId,
    message: Schema.String,
  },
) {}

export const LiveVoiceAttemptInput = Schema.Struct({
  threadId: ThreadId,
  attemptId: Schema.String.check(Schema.isUUID()),
});
export type LiveVoiceAttemptInput = typeof LiveVoiceAttemptInput.Type;

export const LiveVoiceStopInput = Schema.Struct({
  ...LiveVoiceAttemptInput.fields,
  /** Nobody ended the call: its audio failed, so the next call repeats what was just said. */
  dropped: Schema.optional(Schema.Boolean),
});
export type LiveVoiceStopInput = typeof LiveVoiceStopInput.Type;

/**
 * The Codex account a call runs on. In a request it can also name a pool, and the server chooses
 * when it is absent. Older servers do not say which one they chose.
 */
const LiveVoiceSeat = { providerInstanceId: Schema.optional(ProviderInstanceId) };

export const LiveVoicePrepareInput = Schema.Struct({
  ...LiveVoiceAttemptInput.fields,
  ...LiveVoiceSeat,
});
export type LiveVoicePrepareInput = typeof LiveVoicePrepareInput.Type;

/** Run settings for handoffs; the realtime conversation itself stays on Codex. */
export const LiveVoiceHandoffConfig = Schema.Struct({
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type LiveVoiceHandoffConfig = typeof LiveVoiceHandoffConfig.Type;

export const LiveVoiceStartInput = Schema.Struct({
  ...LiveVoicePrepareInput.fields,
  // SDP is line-oriented and the provider's parser needs the final CRLF, so a
  // trimming schema would corrupt the offer.
  offerSdp: Schema.String.check(Schema.isNonEmpty()),
  /** Overrides the environment's realtime model for this call. */
  model: Schema.optional(TrimmedNonEmptyString),
  handoffConfig: Schema.optional(LiveVoiceHandoffConfig),
  /**
   * The dropped call this one goes on with, on the thread that call had moved to if the client
   * missed it. The server then replaces no other client's call.
   */
  rejoinOf: Schema.optional(TrimmedNonEmptyString),
});
export type LiveVoiceStartInput = typeof LiveVoiceStartInput.Type;

/** Realtime models settings offer by name. Any other can be typed. */
export const LIVE_VOICE_MODELS = ["gpt-live-1.2-codex"] as const;

/** Whether settings show a requested model as typed rather than picked. */
export const isCustomLiveVoiceModel = (model: string | null): boolean =>
  model !== null && !LIVE_VOICE_MODELS.some((preset) => preset === model);

/** Applies to the next handoff; a running handoff keeps the settings it started with. */
export const LiveVoiceConfigureInput = Schema.Struct({
  threadId: ThreadId,
  handoffConfig: LiveVoiceHandoffConfig,
});
export type LiveVoiceConfigureInput = typeof LiveVoiceConfigureInput.Type;

/** Text typed for the call itself, which it answers aloud. */
export const LiveVoiceSendTextInput = Schema.Struct({
  threadId: ThreadId,
  text: TrimmedNonEmptyString,
  /** The same for a message sent again, so it is saved and said once. */
  attemptId: Schema.optional(Schema.String.check(Schema.isUUID())),
});
export type LiveVoiceSendTextInput = typeof LiveVoiceSendTextInput.Type;

export const LiveVoiceSendTextResult = Schema.Struct({ messageId: MessageId });
export type LiveVoiceSendTextResult = typeof LiveVoiceSendTextResult.Type;

/** A thread a call is about, or could be, as the call names it aloud. */
export const LiveVoiceThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** Null when the project was removed. */
  project: Schema.NullOr(Schema.String),
});
export type LiveVoiceThread = typeof LiveVoiceThread.Type;

/** Moves a live call to another thread of the environment. */
export const LiveVoiceSwitchThreadInput = Schema.Struct({
  /** The thread the client knows the call on. The id finds the call wherever it is by now. */
  threadId: ThreadId,
  callId: TrimmedNonEmptyString,
  /** Absent for the thread the call was on before. */
  toThreadId: Schema.optional(ThreadId),
});
export type LiveVoiceSwitchThreadInput = typeof LiveVoiceSwitchThreadInput.Type;

export const LiveVoiceSwitchThreadResult = Schema.Struct({
  /** Only "switched" moved the call. */
  status: Schema.Literals(["switched", "already-there", "not-found"]),
  /** The thread the call is on now. Absent when nothing was chosen. */
  thread: Schema.optional(LiveVoiceThread),
  /** With "switched": whether Codex confirmed that the call knows the new thread's context. */
  contextUpdated: Schema.optional(Schema.Boolean),
});
export type LiveVoiceSwitchThreadResult = typeof LiveVoiceSwitchThreadResult.Type;

/** Gives a live call a new snapshot of its thread and Stage. */
export const LiveVoiceRefreshContextInput = Schema.Struct({
  threadId: ThreadId,
  callId: TrimmedNonEmptyString,
});
export type LiveVoiceRefreshContextInput = typeof LiveVoiceRefreshContextInput.Type;

export const LiveVoiceRefreshContextResult = Schema.Struct({
  thread: LiveVoiceThread,
  contextUpdated: Schema.Boolean,
});
export type LiveVoiceRefreshContextResult = typeof LiveVoiceRefreshContextResult.Type;

/** Steps one presentation can still have to say. */
export const LIVE_VOICE_MAX_CUES = 12;
/** Longer than anything said at once, so it bounds the request. The server says less of it. */
const LIVE_VOICE_CUE_MAX_CHARS = 4_000;

/** What `t3_stage_show` takes, for a change that belongs to something said. */
export const StageCueShow = Schema.Struct({
  kind: Schema.Literals(["file", "diff", "html", "diagram", "snippet"]),
  path: Schema.optional(StagePath),
  startLine: Schema.optional(PositiveInt),
  endLine: Schema.optional(PositiveInt),
  text: Schema.optional(StageQuote),
  highlights: Schema.optional(
    Schema.Array(
      Schema.Struct({
        startLine: Schema.optional(PositiveInt),
        endLine: Schema.optional(PositiveInt),
        text: Schema.optional(StageQuote),
      }),
    ).check(Schema.isMaxLength(STAGE_MAX_HIGHLIGHTS)),
  ),
  dimOthers: Schema.optional(Schema.Boolean),
  foldedRanges: Schema.optional(StageFoldedRanges),
  foldUnfocused: Schema.optional(Schema.Boolean),
  label: Schema.optional(StageText),
  scrollToLine: Schema.optional(PositiveInt),
  revealAlignment: Schema.optional(StageAlignment),
  turnId: Schema.optional(StageTurnId),
  artifactId: Schema.optional(StageArtifactId),
  source: Schema.optional(StageSource),
  language: Schema.optional(StageText),
  highlightNodes: Schema.optional(StageDiagramNodes),
  sketch: Schema.optional(Schema.Boolean),
  title: Schema.optional(StageText),
  pane: Schema.optional(Schema.Literals(["active", "new", ...StagePaneIndex.literals])),
  rows: Schema.optional(StageRows),
  layout: Schema.optional(Schema.Literals(["split", "stage"])),
}).check(
  Schema.makeFilter(
    ({ artifactId, kind, path, source, language, title }) =>
      !(kind === "file" && path === undefined) &&
      !(kind === "html" && artifactId === undefined) &&
      (kind !== "snippet" ||
        (source !== undefined && language !== undefined && title !== undefined)),
    {
      expected:
        "`path` for a file, `artifactId` for html, `source`, `language` and `title` for a snippet",
    },
  ),
);
export type StageCueShow = typeof StageCueShow.Type;

/** Things one step can show, each in a pane of its own. */
const STAGE_CUE_MAX_SHOWS = 4;

/** Everything one step changes on the Stage, applied in this order. */
export const StageCueStep = Schema.Struct({
  /** Every pane without `pane`. */
  close: Schema.optional(Schema.Struct({ pane: Schema.optional(StagePaneIndex) })),
  show: Schema.optional(
    Schema.Union([
      StageCueShow,
      Schema.Array(StageCueShow).check(Schema.isMaxLength(STAGE_CUE_MAX_SHOWS)),
    ]),
  ),
  layout: Schema.optional(
    Schema.Struct({
      layout: Schema.optional(StageLayout),
      /** As in `t3_stage_layout`: the pane to focus, and with `scale` the only one to zoom. */
      pane: Schema.optional(StagePaneIndex),
      chatWidthPct: Schema.optional(Schema.Finite),
      rows: Schema.optional(StageRows),
      columnRatios: Schema.optional(StageWeights),
      rowRatios: Schema.optional(StageWeights),
      equalize: Schema.optional(Schema.Boolean),
      sidebarVisible: Schema.optional(Schema.Boolean),
      ...StageWindowControls.fields,
      scale: Schema.optional(Schema.Finite),
    }),
  ),
  focus: Schema.optional(Schema.Struct({ pane: StagePaneIndex })),
});
export type StageCueStep = typeof StageCueStep.Type;

/** One beat of a presentation: the Stage changes, then the call says this. */
export const LiveVoiceCue = Schema.Struct({
  say: TrimmedNonEmptyString.check(Schema.isMaxLength(LIVE_VOICE_CUE_MAX_CHARS)),
  stage: Schema.optional(StageCueStep),
});
export type LiveVoiceCue = typeof LiveVoiceCue.Type;

/** Takes either `steps` or `resume`. */
export const LiveVoicePresentInput = Schema.Struct({
  steps: Schema.optional(
    Schema.Array(LiveVoiceCue).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(LIVE_VOICE_MAX_CUES),
    ),
  ),
  /** "replace" without it. */
  mode: Schema.optional(Schema.Literals(["replace", "append"])),
  /** Goes on with the steps that an interruption left, or plays those that waited for a call. */
  resume: Schema.optional(Schema.Boolean),
});
export type LiveVoicePresentInput = typeof LiveVoicePresentInput.Type;

export const LiveVoicePresentResult = Schema.Struct({
  /** "paused" waits on the call, and "queued_for_call" for one on this thread. */
  status: Schema.Literals(["presenting", "paused", "queued_for_call"]),
  /** Steps that have not been said yet. */
  totalSteps: NonNegativeInt,
  /** With "queued_for_call": whether the first step is on the Stage already. */
  appliedFirstStage: Schema.optional(Schema.Boolean),
  /** What the agent should do now. */
  note: Schema.String,
});
export type LiveVoicePresentResult = typeof LiveVoicePresentResult.Type;

export const LiveVoiceStartResult = Schema.Struct({
  callId: TrimmedNonEmptyString,
  answerSdp: Schema.String,
});
export type LiveVoiceStartResult = typeof LiveVoiceStartResult.Type;

export const LiveVoiceCallStatus = Schema.Literals(["starting", "active", "stopping", "closed"]);
export type LiveVoiceCallStatus = typeof LiveVoiceCallStatus.Type;

const LiveVoiceTimingId = Schema.String.check(Schema.isUUID());
const LiveVoiceTimingMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_600_000 }));

const LiveVoiceCount = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }));

/** Known incoming event names for Realtime and Codex v3 calls. */
const LIVE_VOICE_EVENT_TYPES: ReadonlySet<unknown> = new Set([
  "error",
  "session.closed",
  "session.created",
  "session.started",
  "session.updated",
  "session.usage.updated",
  "session.context.appended",
  "conversation.created",
  ...["added", "created", "deleted", "done", "retrieved", "truncated"].map(
    (name) => `conversation.item.${name}`,
  ),
  ...["completed", "delta", "failed", "segment"].map(
    (name) => `conversation.item.input_audio_transcription.${name}`,
  ),
  ...["cleared", "committed", "speech_started", "speech_stopped", "timeout_triggered"].map(
    (name) => `input_audio_buffer.${name}`,
  ),
  "input_audio.paused",
  "input_audio.resumed",
  "input_audio.speech_started",
  "input_audio.speech_stopped",
  ...["cleared", "started", "stopped"].map((name) => `output_audio_buffer.${name}`),
  "output_audio.playback.started",
  "output_audio.playback.stopped",
  "output_audio.delta",
  "input_transcript.added",
  "output_transcript.added",
  "turn.created",
  "turn.delta",
  "turn.done",
  "delegation.created",
  "conversation.handoff.requested",
  "response.created",
  "response.started",
  "response.cancelled",
  "response.completed",
  "response.done",
  "response.output_item.added",
  "response.output_item.done",
  "response.content_part.added",
  "response.content_part.done",
  ...[
    "audio",
    "audio_transcript",
    "function_call_arguments",
    "output_audio",
    "output_audio_transcript",
    "output_text",
    "text",
  ].flatMap((name) => [`response.${name}.delta`, `response.${name}.done`]),
  "rate_limits.updated",
]);

/** An event's type for a log. Anything else a frame has in its place could be its content. */
export const liveVoiceEventName = (type: unknown): string =>
  LIVE_VOICE_EVENT_TYPES.has(type) ? String(type) : "unknown";

/** What a client counted on the call's media connection. Names and numbers only, never a payload. */
export const LiveVoiceMediaDiagnostics = Schema.Struct({
  /** Events on the provider's data channel, by type. */
  events: Schema.Record(
    Schema.String.check(Schema.isPattern(/^[a-z0-9_.-]{1,64}$/)),
    LiveVoiceCount,
  ).check(Schema.isMaxProperties(64)),
  /** How often the user silenced a reply by talking over it. */
  bargeIns: LiveVoiceCount,
});
export type LiveVoiceMediaDiagnostics = typeof LiveVoiceMediaDiagnostics.Type;

const LiveVoiceClassName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.$]{1,128}$/));

/** `SourceFile` is the name R8 gives every file in a release build. */
const JVM_FRAME =
  /^(?:[A-Za-z_$][\w$]*\.)+(?:[A-Za-z_$][\w$]*|<init>|<clinit>)\((?:(?:[A-Za-z_$][\w$]*\.(?:kt|java)|SourceFile):\d{1,9}|Unknown Source|Native Method)\)$/;
const JS_FRAME = /^(?:[A-Za-z_$][\w$.]{0,99}|<anonymous>)@\d{1,9}:\d{1,9}$/;

/** Whether a frame is only a function's name and position. Other text could quote what was said. */
export const isLiveVoiceCrashFrame = (frame: string): boolean =>
  frame.length <= 200 && (JVM_FRAME.test(frame) || JS_FRAME.test(frame));

/**
 * The uncaught exception that ended the mobile app's last session. It has no field for the
 * exception's message, which can quote paths, tokens or speech.
 */
export const LiveVoiceClientCrash = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  occurredAt: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/),
  ),
  source: Schema.Literals(["android_native", "mobile_js"]),
  androidSdk: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
  deviceModel: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.()+ -]{1,64}$/)),
  exceptionClass: LiveVoiceClassName,
  /** The innermost cause. Absent when the exception has none. */
  causeClass: Schema.optional(LiveVoiceClassName),
  frames: Schema.Array(
    Schema.String.check(
      Schema.makeFilter(isLiveVoiceCrashFrame, {
        expected: "`Class.method(File.kt:1)` or `function@1:2`",
      }),
    ),
  ).check(Schema.isMaxLength(12)),
});
export type LiveVoiceClientCrash = typeof LiveVoiceClientCrash.Type;

/** What the client of a Streaming call measured. Numbers only, never sound or words. */
export const LiveVoiceStreamingMeasure = Schema.Struct({
  /** A sound paused a reply, and no words followed. */
  wordlessPause: Schema.optional(
    Schema.Struct({
      /** Of this call so far, with this one. */
      count: LiveVoiceCount,
      pausedMs: LiveVoiceTimingMs,
      /** How many times louder the sound was than the least that counts as a voice. */
      loudness: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1_000 })),
    }),
  ),
  /** From the end of the user's voice to the first sound of a reply. */
  speechEndToHeardMs: Schema.optional(LiveVoiceTimingMs),
});
export type LiveVoiceStreamingMeasure = typeof LiveVoiceStreamingMeasure.Type;

export const LiveVoiceReportTimingInput = Schema.Struct({
  /** Absent when the report is about the call and not about one handoff. */
  handoffId: Schema.optional(LiveVoiceTimingId),
  attemptId: LiveVoiceTimingId,
  media: Schema.optional(LiveVoiceMediaDiagnostics),
  streaming: Schema.optional(LiveVoiceStreamingMeasure),
  /** Not about a call: `attemptId` is then the crash's own id. */
  clientCrash: Schema.optional(LiveVoiceClientCrash),
  speechEndToHandoffMs: Schema.optional(LiveVoiceTimingMs),
  stagePaintMs: Schema.optional(LiveVoiceTimingMs),
  firstAudioPlaybackMs: Schema.optional(LiveVoiceTimingMs),
  micReadyWhileWorking: Schema.optional(Schema.Boolean),
  threadSwitchUiReadyMs: Schema.optional(LiveVoiceTimingMs),
  /** Which step of a presentation `cueStepToPaintMs` is about. */
  cueId: Schema.optional(LiveVoiceTimingId),
  cueStepToPaintMs: Schema.optional(LiveVoiceTimingMs),
  /**
   * What only the client knows of its user: whether the call is on hold, or that they talked over it.
   * Either ends a presentation. Here rather than in a request of its own, so older servers ignore it.
   */
  listening: Schema.optional(Schema.Literals(["live", "held", "interrupted"])),
});
export type LiveVoiceReportTimingInput = typeof LiveVoiceReportTimingInput.Type;

/** Older servers return nothing, having dropped the `clientCrash` they do not know. */
export const LiveVoiceReportTimingResult = Schema.Struct({ loggedCrashId: LiveVoiceTimingId });
export type LiveVoiceReportTimingResult = typeof LiveVoiceReportTimingResult.Type;

const LiveVoiceHandoffTiming = Schema.Struct({
  handoffId: LiveVoiceTimingId,
  receivedAtMs: Schema.optional(NonNegativeInt),
  stageRevision: Schema.optional(NonNegativeInt),
  /** Whose Stage that is. The call can be on another thread by now, and each counts its own. */
  stageThreadId: Schema.optional(ThreadId),
  /** The thread that this handoff moved the call to. */
  switchedThreadId: Schema.optional(ThreadId),
  speechAcknowledged: Schema.optional(Schema.Literal(true)),
  replayed: Schema.optional(Schema.Literal(true)),
});
export type LiveVoiceHandoffTiming = typeof LiveVoiceHandoffTiming.Type;

export const LiveVoiceHandoffPhase = Schema.Literals(["queued", "working", "done"]);
export type LiveVoiceHandoffPhase = typeof LiveVoiceHandoffPhase.Type;

const LiveVoiceHandoffFields = {
  handoffId: TrimmedNonEmptyString,
  /** A check-in reports finished background work that the call did not request. */
  kind: Schema.Literals(["handoff", "checkin"]),
  /**
   * The result the call should speak, or what Codex did not confirm of it. Empty until then. Older
   * servers put progress here.
   */
  text: Schema.String,
  done: Schema.Boolean,
  /** Absent from older servers and on check-ins, which arrive finished. */
  phase: Schema.optional(LiveVoiceHandoffPhase),
  timing: Schema.optional(LiveVoiceHandoffTiming),
  /** The server gave all of this to the call, so a client that sends it too makes it speak twice. */
  deliveredByServer: Schema.optional(Schema.Boolean),
};

/** The Stage revision that a step of a presentation made, for its client to time the paint. */
export const LiveVoiceCueTiming = Schema.Struct({
  cueId: LiveVoiceTimingId,
  startedAtMs: NonNegativeInt,
  stageThreadId: ThreadId,
  stageRevision: NonNegativeInt,
});
export type LiveVoiceCueTiming = typeof LiveVoiceCueTiming.Type;

export const LiveVoiceModelPick = Schema.Struct({
  commandId: CommandId,
  selection: ModelSelection,
});
export type LiveVoiceModelPick = typeof LiveVoiceModelPick.Type;

export const LiveVoiceCallSnapshot = Schema.Struct({
  threadId: ThreadId,
  callId: TrimmedNonEmptyString,
  status: LiveVoiceCallStatus,
  ...LiveVoiceSeat,
  modelPick: Schema.optionalKey(LiveVoiceModelPick),
  /** Latest update per handoff, so a reconnecting client can still deliver results. */
  handoffs: Schema.Array(Schema.Struct(LiveVoiceHandoffFields)),
});
export type LiveVoiceCallSnapshot = typeof LiveVoiceCallSnapshot.Type;

/** The first event of every subscription is a snapshot of the environment's calls. */
export const LiveVoiceEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    calls: Schema.Array(LiveVoiceCallSnapshot),
  }),
  Schema.Struct({
    type: Schema.Literal("status"),
    threadId: ThreadId,
    callId: TrimmedNonEmptyString,
    status: LiveVoiceCallStatus,
    ...LiveVoiceSeat,
    modelPick: Schema.optionalKey(LiveVoiceModelPick),
    error: Schema.optional(Schema.String),
    /** With "closed": the connection or Codex ended the call, so its client can offer to rejoin. */
    dropped: Schema.optional(Schema.Boolean),
    /** Comes with a status that has not changed, since older clients cannot read a new event. */
    cue: Schema.optional(LiveVoiceCueTiming),
  }),
  /** The same call goes on, on another thread. Its later events name that one. */
  Schema.Struct({
    type: Schema.Literal("switched"),
    threadId: ThreadId,
    callId: TrimmedNonEmptyString,
    fromThreadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("handoff"),
    threadId: ThreadId,
    callId: TrimmedNonEmptyString,
    ...LiveVoiceHandoffFields,
  }),
  /** Partial phrases are live only; a finished phrase names the row it was saved as. */
  Schema.Struct({
    type: Schema.Literal("transcript"),
    threadId: ThreadId,
    callId: TrimmedNonEmptyString,
    role: Schema.Literals(["user", "assistant"]),
    text: Schema.String,
    done: Schema.Boolean,
    messageId: Schema.optional(MessageId),
  }),
]);
export type LiveVoiceEvent = typeof LiveVoiceEvent.Type;

/** The voice saved in an account's ChatGPT settings. Calls on the account speak with it. */
export const LiveVoiceSavedVoice = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
});
export type LiveVoiceSavedVoice = typeof LiveVoiceSavedVoice.Type;

export const LiveVoiceAccountVoice = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  /** With a `problem`, the last one T3 read, if any. */
  voice: Schema.NullOr(LiveVoiceSavedVoice),
  problem: Schema.optional(Schema.Literals(["signed-out", "unsupported", "unreachable"])),
});
export type LiveVoiceAccountVoice = typeof LiveVoiceAccountVoice.Type;

export const LiveVoiceAccountVoicesInput = Schema.Struct({
  /** Asks every account again instead of answering from a recent read. */
  fresh: Schema.optional(Schema.Boolean),
});
export type LiveVoiceAccountVoicesInput = typeof LiveVoiceAccountVoicesInput.Type;

/** Every enabled Codex account that can take a call. A pool is listed as its accounts. */
export const LiveVoiceAccountVoicesResult = Schema.Struct({
  accounts: Schema.Array(LiveVoiceAccountVoice),
});
export type LiveVoiceAccountVoicesResult = typeof LiveVoiceAccountVoicesResult.Type;

/**
 * Whether a Codex account can take a call, by its last status check. Before the first check an
 * account reads as not installed with an unknown sign-in, so only a finished check rules one out.
 */
export function liveVoiceAccountReadiness(
  account: Pick<ServerProvider, "auth" | "availability" | "installed" | "status">,
): "ready" | "unchecked" | "unusable" {
  if (
    account.availability === "unavailable" ||
    account.status === "disabled" ||
    account.auth.status === "unauthenticated" ||
    (account.status === "error" && !account.installed)
  )
    return "unusable";
  return account.status === "ready" ||
    (account.status === "warning" && account.auth.status === "authenticated")
    ? "ready"
    : "unchecked";
}

const SPEECH_ID_PREFIX = "voice:";
const HANDOFF_ID_PREFIX = "voice-handoff:";

/** One thing said on a call; the sequence keeps repeated phrases distinct. */
export const liveVoiceMessageId = (callId: string, sequence: number): MessageId =>
  MessageId.make(`${SPEECH_ID_PREFIX}${callId}:${sequence}`);

/** One typed message, the same each time it is sent and whichever call takes it. */
export const liveVoiceTypedMessageId = (attemptId: string): MessageId =>
  MessageId.make(`${SPEECH_ID_PREFIX}typed:${attemptId}`);

/** A handoff's message when the thread has no message that says what it asks for. */
export const liveVoiceHandoffMessageId = (threadId: ThreadId, handoffId: string): MessageId =>
  MessageId.make(`${HANDOFF_ID_PREFIX}${threadId}:${handoffId}`);

/**
 * Whether a message was said on a call. One without a run is conversation; one with a run is a
 * request the call handed over, which moved into that run.
 */
export const isLiveVoiceMessageId = (id: string): boolean =>
  id.startsWith(SPEECH_ID_PREFIX) || id.startsWith(HANDOFF_ID_PREFIX);

/** A turn item for something said on a call that no run has taken. */
export const isLiveVoiceSpeechItem = (item: {
  readonly runId: string | null;
  readonly messageId?: string;
}): boolean =>
  item.runId === null && item.messageId !== undefined && isLiveVoiceMessageId(item.messageId);
