import type { CloudSpeechError } from "@t3tools/contracts/speech";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Socket from "effect/socket/Socket";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as StreamingSpeechSocket from "./streamingSpeechSocket.ts";
import {
  StreamingSpeechConnectionError,
  StreamingSpeechKeyMissingError,
  StreamingSpeechKeyRejectedError,
  StreamingSpeechKeyUnreadableError,
  StreamingSpeechLimitError,
  StreamingSpeechProviderError,
  type StreamingSpeechError,
} from "./StreamingSpeechError.ts";

const provider = "elevenlabs" as const;
const ORIGIN = "wss://api.elevenlabs.io";

const REJECTED_KEY_CODES = new Set([
  "auth_error",
  "authentication_error",
  "invalid_api_key",
  "missing_api_key",
]);
const QUOTA_CODES = new Set(["quota_exceeded", "insufficient_credits", "payment_required"]);
/** ElevenLabs can report exhausted credits in a sentence instead of a status code. */
const QUOTA_WORDS = /quota|credit/i;
const USED_UP =
  /exceed|used|\bout\b|insufficient|enough|exhaust|deplet|remain|reach|left|limit|require|\b(?:no|0|zero|low)\b/i;
const RATE_CODES = new Set([
  "rate_limited",
  "rate_limit_error",
  "rate_limit_exceeded",
  "concurrent_limit_exceeded",
  "commit_throttled",
  "system_busy",
]);

/** `words` may be anything, so they only choose the error and are never part of it. */
function accountError(code: string, words = code) {
  if (REJECTED_KEY_CODES.has(code)) return new StreamingSpeechKeyRejectedError({ provider });
  if (QUOTA_CODES.has(code)) return new StreamingSpeechLimitError({ provider, limit: "quota" });
  if (RATE_CODES.has(code)) return new StreamingSpeechLimitError({ provider, limit: "rate" });
  if (QUOTA_WORDS.test(words) && USED_UP.test(words))
    return new StreamingSpeechLimitError({ provider, limit: "quota" });
  return undefined;
}

const PROVIDER_CODES = new Set([
  "model_access_denied",
  "error",
  "internal_error",
  "queue_overflow",
  "resource_exhausted",
  "service_unavailable",
  "transcriber_error",
  "unaccepted_terms",
  "chunk_size_exceeded",
  "input_error",
  "insufficient_audio_activity",
  "invalid_request",
  "not_found",
  "session_time_limit_exceeded",
  "validation_error",
]);

/** Only documented provider codes can reach an error or trace. */
export const providerError = (code: string, words = code): StreamingSpeechError =>
  accountError(code, words) ??
  new StreamingSpeechProviderError({
    provider,
    code: PROVIDER_CODES.has(code) ? code : "unrecognized",
  });

function socketError(
  { reason }: Socket.SocketError,
  model: string | undefined,
): StreamingSpeechError {
  if (reason._tag === "SocketOpenError") {
    const status = StreamingSpeechSocket.handshakeStatus(reason);
    if (status === 403 && model === "scribe_v3_live") return providerError("model_access_denied");
    if (status === 401 || status === 403) return new StreamingSpeechKeyRejectedError({ provider });
    if (status === 402) return new StreamingSpeechLimitError({ provider, limit: "quota" });
    if (status === 429) return new StreamingSpeechLimitError({ provider, limit: "rate" });
    return new StreamingSpeechConnectionError({
      provider,
      stage: "connect",
      ...(status === undefined ? {} : { status }),
    });
  }
  if (reason._tag === "SocketCloseError" && reason.closeReason === "model_access_denied")
    return providerError(reason.closeReason);
  if (reason._tag === "SocketCloseError")
    return (
      accountError(reason.closeReason ?? "") ??
      new StreamingSpeechConnectionError({ provider, stage: "stream", closeCode: reason.code })
    );
  return new StreamingSpeechConnectionError({ provider, stage: "stream" });
}

const keyError = (cause: CloudSpeechError) =>
  cause.reason === "missing-key"
    ? new StreamingSpeechKeyMissingError({ provider })
    : new StreamingSpeechKeyUnreadableError({ provider, cause });

export const connect = Effect.fn("elevenLabsSocket.connect")(function* <Event>(input: {
  readonly path: string;
  readonly query: Readonly<Record<string, string | undefined>>;
  readonly sizeOf: (event: Event) => number;
}) {
  const cloudSpeech = yield* CloudSpeech.CloudSpeech;
  const key = yield* cloudSpeech.apiKey(provider).pipe(
    Effect.catchTags({
      CloudSpeechError: (cause) => Effect.fail(keyError(cause)),
      ServerSettingsError: (cause) =>
        Effect.fail(new StreamingSpeechKeyUnreadableError({ provider, cause })),
    }),
  );
  const url = new URL(input.path, ORIGIN);
  for (const [name, value] of Object.entries(input.query))
    if (value !== undefined) url.searchParams.set(name, value);

  return yield* StreamingSpeechSocket.connect<Event>({
    provider,
    url: url.toString(),
    headers: { "xi-api-key": Redacted.value(key) },
    mapError: (error) => socketError(error, input.query.model_id),
    sizeOf: input.sizeOf,
  });
});
