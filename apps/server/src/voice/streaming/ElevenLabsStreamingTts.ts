import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as ElevenLabsSocket from "./elevenLabsSocket.ts";
import {
  StreamingTts,
  type StreamingTtsEvent,
  type StreamingTtsReply,
  type StreamingTtsWord,
} from "./StreamingTts.ts";

const MODEL = "eleven_flash_v2_5";
/** 24 kHz mono PCM16. */
const BYTES_PER_MS = 48;
/** The longest ElevenLabs keeps a context without text, and how often an open reply renews it. */
const INACTIVITY_TIMEOUT_SECONDS = 180;
const KEEP_ALIVE_INTERVAL = "60 seconds";
/** Characters to gather before each generation. The first is the least ElevenLabs accepts. */
const CHUNK_LENGTH_SCHEDULE = [50, 120, 160, 250];
/** Writing without spaces, such as Thai, is sent in pieces rather than held to the end. */
const MAX_HELD_CHARACTERS = 100;
// Each message must end at a word, since ElevenLabs asks for a space after it. Chinese and
// Japanese put no spaces between words, so any of their characters can end one.
const WHOLE_WORDS = /^[^]*[\s\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      contextId: Schema.optionalKey(Schema.NullOr(Schema.String)),
      // What ElevenLabs calls it in the messages it receives.
      context_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      audio: Schema.optionalKey(Schema.NullOr(Schema.String)),
      alignment: Schema.optionalKey(Schema.Unknown),
      isFinal: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
      // The guide reads the final marker by this name, the reference by the one above.
      is_final: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
      error: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const Times = Schema.optionalKey(Schema.Array(Schema.Finite));
// Decoded apart from the message, whose audio plays without them. ElevenLabs has spelled the
// times both ways.
const decodeAlignment = Schema.decodeUnknownOption(
  Schema.Struct({
    chars: Schema.Array(Schema.String),
    charStartTimesMs: Times,
    charDurationsMs: Times,
    char_start_times_ms: Times,
    char_durations_ms: Times,
    chars_durations_ms: Times,
  }),
);

interface ReplyState {
  readonly contextId: string;
  /** Text not sent yet because its last word may go on. */
  held: string;
  opened: boolean;
  /** Set by `finish` and `cancel`, after which no text may be sent: it would reopen the context. */
  ended: boolean;
  cancelled: boolean;
  audioBytes: number;
  /** The word that the audio so far has started but not completed. */
  word: StreamingTtsWord | undefined;
}

/** The words an alignment completes. Its times start at its own audio, so `offsetMs` moves them. */
function completedWords(reply: ReplyState, raw: unknown, offsetMs: number) {
  const words: StreamingTtsWord[] = [];
  const alignment = Option.getOrUndefined(decodeAlignment(raw));
  const starts = alignment?.charStartTimesMs ?? alignment?.char_start_times_ms;
  const durations =
    alignment?.charDurationsMs ?? alignment?.char_durations_ms ?? alignment?.chars_durations_ms;
  alignment?.chars.forEach((character, index) => {
    const start = starts?.[index];
    const duration = durations?.[index];
    if (start === undefined || duration === undefined) return;
    if (/^\s*$/.test(character)) {
      if (reply.word) words.push(reply.word);
      reply.word = undefined;
      return;
    }
    reply.word = {
      text: (reply.word?.text ?? "") + character,
      startMs: reply.word?.startMs ?? Math.round(offsetMs + start),
      endMs: Math.round(offsetMs + start + duration),
    };
  });
  return words;
}

const make = Effect.gen(function* () {
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const webSocketConstructor = yield* Socket.WebSocketConstructor;
  const connect: StreamingTts["Service"]["connect"] = Effect.fn("ElevenLabsStreamingTts.connect")(
    function* (options = {}) {
      const scope = yield* Effect.scope;
      const voice = encodeURIComponent(options.voiceId || CloudSpeech.ELEVENLABS_DEFAULT_VOICE);
      const socket = yield* ElevenLabsSocket.connect<{
        readonly reply: ReplyState;
        readonly event: StreamingTtsEvent;
      }>({
        path: `/v1/text-to-speech/${voice}/multi-stream-input`,
        sizeOf: ({ event }) => (event.type === "audio" ? event.pcm.byteLength : 0),
        query: {
          model_id: MODEL,
          output_format: "pcm_24000",
          sync_alignment: "true",
          inactivity_timeout: String(INACTIVITY_TIMEOUT_SECONDS),
          language_code: options.language,
        },
      }).pipe(
        Effect.provideService(CloudSpeech.CloudSpeech, cloudSpeech),
        Effect.provideService(Socket.WebSocketConstructor, webSocketConstructor),
      );
      /** Replies that can still have audio. Messages for any other context are dropped. */
      const replies = new Map<string, ReplyState>();
      // Keeps a reply's messages in order, so none can follow the one that closes its context.
      const sending = yield* Semaphore.make(1);
      let started = 0;
      let dropped = 0;
      let ignored = 0;
      yield* Effect.addFinalizer(() =>
        Effect.logDebug("Streaming speech closed.").pipe(
          Effect.annotateLogs({
            replies: started,
            droppedMessages: dropped,
            ignoredMessages: ignored,
          }),
        ),
      );

      /* Untraced: one per audio chunk. */
      const receive = Effect.fnUntraced(function* (raw: string) {
        const message = Option.getOrUndefined(decodeMessage(raw));
        if (message?.error)
          return yield* ElevenLabsSocket.providerError(
            typeof message.error === "string" ? message.error : "",
          );
        const final = message?.isFinal === true || message?.is_final === true;
        if (!message || (!message.audio && !final)) {
          ignored++;
          return;
        }
        const reply = replies.get(message.contextId ?? message.context_id ?? "");
        if (!reply) {
          dropped++;
          return;
        }
        const { contextId } = reply;
        if (message.audio) {
          const pcm = Buffer.from(message.audio, "base64");
          const offsetMs = reply.audioBytes / BYTES_PER_MS;
          reply.audioBytes += pcm.byteLength;
          const words = completedWords(reply, message.alignment, offsetMs);
          yield* socket.offer({ reply, event: { type: "audio", contextId, pcm, words } });
        }
        if (final && reply.ended) {
          replies.delete(contextId);
          const words = reply.word ? [reply.word] : [];
          yield* socket.offer({ reply, event: { type: "finished", contextId, words } });
        }
      });
      yield* socket.receive(receive);

      yield* Effect.sleep(KEEP_ALIVE_INTERVAL).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.forEach(
              [...replies.values()].filter((reply) => reply.opened),
              (reply) =>
                sending.withPermit(
                  Effect.suspend(() =>
                    reply.ended
                      ? Effect.void
                      : socket.write({ context_id: reply.contextId, text: "" }),
                  ),
                ),
              { discard: true },
            ),
          ),
        ),
        Effect.forever,
        Effect.ignore,
        Effect.forkScoped,
      );

      const startReply = Effect.sync((): StreamingTtsReply => {
        const contextId = `reply-${++started}`;
        const reply: ReplyState = {
          contextId,
          held: "",
          opened: false,
          ended: false,
          cancelled: false,
          audioBytes: 0,
          word: undefined,
        };
        replies.set(contextId, reply);

        const send = (text: string, flags: { readonly flush?: true } = {}) => {
          const message = { context_id: contextId, text: `${text.trim()} `, ...flags };
          if (reply.opened) return socket.write(message);
          reply.opened = true;
          return socket.write(
            {
              context_id: contextId,
              text: " ",
              generation_config: { chunk_length_schedule: CHUNK_LENGTH_SCHEDULE },
            },
            message,
          );
        };
        const inOrder = <E>(run: () => Effect.Effect<void, E>) =>
          sending.withPermit(
            Effect.suspend(() =>
              reply.ended
                ? Effect.void
                : socket.ensureOpen.pipe(Effect.andThen(Effect.suspend(run))),
            ),
          );
        const flushHeld = () => {
          const text = reply.held;
          reply.held = "";
          if (text.trim()) return send(text, { flush: true });
          return reply.opened ? socket.write({ context_id: contextId, flush: true }) : Effect.void;
        };
        const closeContext = { context_id: contextId, close_context: true };

        return {
          contextId,
          write: (text) =>
            inOrder(() => {
              reply.held += text;
              const ready =
                reply.held.length > MAX_HELD_CHARACTERS
                  ? reply.held
                  : (WHOLE_WORDS.exec(reply.held)?.[0] ?? "");
              reply.held = reply.held.slice(ready.length);
              return ready.trim() ? send(ready) : Effect.void;
            }),
          flush: inOrder(flushHeld),
          finish: inOrder(() =>
            flushHeld().pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (reply.ended) return Effect.void;
                  reply.ended = true;
                  if (reply.opened) return socket.write(closeContext);
                  // Nothing was said, so ElevenLabs has no context to finish.
                  replies.delete(contextId);
                  return socket.offer({ reply, event: { type: "finished", contextId, words: [] } });
                }),
              ),
            ),
          ),
          cancel: Effect.suspend(() => {
            const closing = reply.ended;
            reply.cancelled = true;
            reply.ended = true;
            replies.delete(contextId);
            socket.discard((queued) => queued.reply === reply);
            if (closing) return Effect.void;
            return sending
              .withPermit(
                Effect.suspend(() => (reply.opened ? socket.write(closeContext) : Effect.void)),
              )
              .pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid);
          }),
        };
      });

      return {
        startReply,
        events: socket.events.pipe(
          Stream.filter(({ reply }) => !reply.cancelled),
          Stream.map(({ event }) => event),
        ),
      };
    },
  );
  return StreamingTts.of({ connect });
});

/**
 * Provide `NodeWS.layerWebSocketConstructor`. Unlike Node's own WebSocket, `ws` tells when a write
 * has left, and why a handshake was refused.
 */
export const layer = Layer.effect(StreamingTts, make);
