import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { StreamingSpeechError } from "./StreamingSpeechError.ts";

/** A spoken word, timed from the start of its reply's audio. */
export interface StreamingTtsWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

export type StreamingTtsEvent =
  | {
      readonly type: "audio";
      readonly contextId: string;
      /** 24 kHz mono PCM16. */
      readonly pcm: Uint8Array;
      /** Words this audio completed; empty when the provider sends no timings. */
      readonly words: ReadonlyArray<StreamingTtsWord>;
    }
  /** All audio of a finished reply was sent. A canceled reply has no such event. */
  | {
      readonly type: "finished";
      readonly contextId: string;
      readonly words: ReadonlyArray<StreamingTtsWord>;
    };

/** One spoken reply. Text written after `finish` or `cancel` is ignored. */
export interface StreamingTtsReply {
  readonly contextId: string;
  /** Adds text in pieces of any size. A word is sent once the text after it shows it is whole. */
  readonly write: (text: string) => Effect.Effect<void, StreamingSpeechError>;
  /** Speaks everything written so far now, best at the end of a sentence. */
  readonly flush: Effect.Effect<void, StreamingSpeechError>;
  /** Speaks what is left and ends the reply. */
  readonly finish: Effect.Effect<void, StreamingSpeechError>;
  /**
   * Silences the reply at once: `events` emits nothing more from it, even audio that already
   * arrived. Returns without waiting for the network, and the connection stays open.
   */
  readonly cancel: Effect.Effect<void>;
}

export interface StreamingTtsConnection {
  readonly startReply: Effect.Effect<StreamingTtsReply>;
  /**
   * Audio of every reply, in order, for one consumer. Read it as fast as it comes rather than at
   * playback speed. A slow reader can delay later replies or exhaust the connection's read buffer.
   */
  readonly events: Stream.Stream<StreamingTtsEvent, StreamingSpeechError>;
}

export class StreamingTts extends Context.Service<
  StreamingTts,
  {
    /** Closing the scope ends the connection and every reply on it. */
    readonly connect: (options?: {
      readonly voiceId?: string | undefined;
      /** An ISO 639-1 code; left out, the provider detects the language. */
      readonly language?: string | undefined;
    }) => Effect.Effect<StreamingTtsConnection, StreamingSpeechError, Scope.Scope>;
  }
>()("t3/voice/streaming/StreamingTts") {}
