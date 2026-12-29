import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { StreamingSpeechError } from "./StreamingSpeechError.ts";

export type StreamingSttEvent =
  /** The turn's words so far, which may still change. Replaces the previous partial. */
  | { readonly type: "partial"; readonly text: string }
  /**
   * The same once the user has paused, while the end of the turn is still to come. Its last words can
   * still be on their way. Not every provider tells of it.
   */
  | { readonly type: "paused"; readonly text: string }
  /** The turn ended with a pause, and these are its words. Never blank. */
  | { readonly type: "committed"; readonly text: string };

export interface StreamingSttConnection {
  /**
   * Sends 16 kHz mono PCM16. Waits while the network is behind, so no audio is dropped. Keep
   * sending silence between turns: a pause is heard in the audio, not in its absence, and the
   * provider may close a connection that goes quiet.
   */
  readonly send: (pcm: Uint8Array) => Effect.Effect<void, StreamingSpeechError>;
  /** For one consumer. Fails when the provider or the connection does. */
  readonly events: Stream.Stream<StreamingSttEvent, StreamingSpeechError>;
}

export class StreamingStt extends Context.Service<
  StreamingStt,
  {
    /** Resolves once the provider is ready for audio. Closing the scope ends the connection. */
    readonly connect: (options?: {
      /** An ISO 639 code; left out, the provider detects the language. */
      readonly language?: string | undefined;
      /** How long a pause ends the user's turn, kept within what the provider accepts. */
      readonly endOfTurnSilenceMs?: number | undefined;
    }) => Effect.Effect<StreamingSttConnection, StreamingSpeechError, Scope.Scope>;
  }
>()("t3/voice/streaming/StreamingStt") {}
