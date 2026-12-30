import * as Schema from "effect/Schema";

import { MessageId, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  LiveVoiceAttemptInput,
  LiveVoiceHandoffConfig,
  LiveVoiceModelPick,
  LiveVoiceStartInput,
} from "./liveVoice.ts";
import { SpeechLanguage } from "./speech.ts";

/** @public */
export const STREAMING_VOICE_PATH = "/ws/live-voice";
/** @public */
export const STREAMING_VOICE_MIC_SAMPLE_RATE = 16_000;
/** @public */
export const STREAMING_VOICE_REPLY_SAMPLE_RATE = 24_000;
export const STREAMING_VOICE_MAX_MIC_CHUNK_BYTES = STREAMING_VOICE_MIC_SAMPLE_RATE * 2;

/** After ready, the client can send mono little-endian PCM16 as binary frames of up to one second. */
export const StreamingVoiceMicChunk = Schema.Uint8Array.check(
  Schema.makeFilter(
    ({ byteLength }) =>
      byteLength > 0 && byteLength <= STREAMING_VOICE_MAX_MIC_CHUNK_BYTES && byteLength % 2 === 0,
    { expected: "a nonempty chunk of complete PCM16 samples up to one second" },
  ),
);

const Reply = { replyId: TrimmedNonEmptyString };

/** The saved row that holds this text, or will hold it. Without one, clients go by the words. */
const SavedRow = { messageId: Schema.optionalKey(MessageId) };

/** @public */
export const StreamingVoiceCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("start"),
    ...LiveVoiceAttemptInput.fields,
    speechLanguage: Schema.optionalKey(SpeechLanguage),
    /**
     * What the user picked, when they press Call. A client whose call comes back by itself leaves them
     * out, only for a server whose `ready` has `reconnects`: those of the lost call go on to count
     * from when they were picked, and the thread's own where it knows of none.
     */
    runConfig: Schema.optionalKey(LiveVoiceHandoffConfig),
    /** Continues a dropped call on its latest thread, without replacing any other client's call. */
    rejoinOf: LiveVoiceStartInput.fields.rejoinOf,
    /** As after `mute-replies`. */
    repliesMuted: Schema.optionalKey(Schema.Boolean),
  }),
  /**
   * The user reads the replies, so the server speaks new ones with silence, wherever the call goes.
   * Only for a server whose `ready` has `mutesReplies`: one that does not know it ends the call.
   */
  Schema.Struct({ type: Schema.Literal("mute-replies"), muted: Schema.Boolean }),
  /**
   * Replaces the run settings of every spoken request not yet sent to the thread. The server ignores
   * it when the call is no longer on that thread. After a move, the new thread's own settings apply
   * until a `configure` arrives for it.
   */
  Schema.Struct({
    type: Schema.Literal("configure"),
    threadId: ThreadId,
    runConfig: LiveVoiceHandoffConfig,
  }),
  /**
   * Names the reply being heard. The server cancels it and all later replies already started
   * when it handles this command, with the presentation that any of them belongs to. It sends every
   * resulting `reply-interrupted` before any new `reply-started`. The client plays nothing until
   * it receives `reply-interrupted` for the named reply.
   */
  Schema.Struct({
    type: Schema.Literal("interrupt"),
    ...Reply,
    /** Milliseconds of this reply actually played before the interruption. */
    playedMs: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("playback-finished"),
    ...Reply,
  }),
  /**
   * Asks for a `pong`, when something else says that the network may be gone. A socket can be dead
   * for minutes without closing. Only for a server whose `ready` has `reconnects`.
   */
  Schema.Struct({ type: Schema.Literal("ping") }),
  Schema.Struct({ type: Schema.Literal("stop") }),
]);
export type StreamingVoiceCommand = typeof StreamingVoiceCommand.Type;

/**
 * Clients ignore event types they don't recognize. A socket ending without `closed` is a dropped call.
 *
 * @public
 */
export const StreamingVoiceEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    callId: TrimmedNonEmptyString,
    mutesReplies: Schema.optionalKey(Schema.Boolean),
    /** The server answers `ping`, and takes a call back that sends no run settings. */
    reconnects: Schema.optionalKey(Schema.Boolean),
  }),
  /**
   * The same call continues on this thread. Also sent right after `ready` if a rejoined
   * call is on a different thread from the one named by `start`.
   */
  Schema.Struct({ type: Schema.Literal("switched"), threadId: ThreadId }),
  Schema.Struct({
    type: Schema.Literal("model-pick"),
    threadId: ThreadId,
    pick: LiveVoiceModelPick,
  }),
  /** Replaces any previous partial text for the current utterance. */
  Schema.Struct({ type: Schema.Literal("transcript-partial"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("transcript-final"), text: Schema.String, ...SavedRow }),
  /**
   * Marks the following binary frames as this reply's 24 kHz mono little-endian PCM16.
   * No frame for an earlier reply may follow a new marker, even after an interruption.
   * Each independently played segment, including a presentation cue, gets a fresh reply id.
   * The server ends every started reply with reply-audio-finished or reply-interrupted, even after an error.
   */
  Schema.Struct({ type: Schema.Literal("reply-started"), ...Reply }),
  Schema.Struct({
    type: Schema.Literal("reply-text"),
    ...Reply,
    delta: Schema.String,
    ...SavedRow,
  }),
  /** Sent after the last frame. A client reports playback-finished once all of it has played. */
  Schema.Struct({ type: Schema.Literal("reply-audio-finished"), ...Reply }),
  /**
   * Sent for each reply canceled by `interrupt`, even if all its audio was sent, and for replies
   * cut short by an error. The client discards buffered and arriving audio for those replies
   * and never sends `playback-finished` for them.
   */
  Schema.Struct({ type: Schema.Literal("reply-interrupted"), ...Reply }),
  /** Answers each `ping` at once. */
  Schema.Struct({ type: Schema.Literal("pong") }),
  /** This turn failed. The call continues. */
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  /** The call ended. Includes an error if the call itself failed. */
  Schema.Struct({
    type: Schema.Literal("closed"),
    error: Schema.optionalKey(Schema.String),
    /**
     * The thread's call belongs to another device, so the client must not start one by itself.
     * Older clients can't decode a value they don't know and would miss that the call closed, so a
     * new one needs a capability check first.
     */
    reason: Schema.optionalKey(Schema.Literal("on-another-device")),
  }),
]);
export type StreamingVoiceEvent = typeof StreamingVoiceEvent.Type;
