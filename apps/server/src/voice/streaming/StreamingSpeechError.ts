import * as Schema from "effect/Schema";

import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  LiveVoiceStreamingSpeechProvider as StreamingSpeechProvider,
} from "@t3tools/contracts/speech";

// None of these carry the socket's own error or the provider's message. A `ws` error event holds
// the request with its API key header, and a provider may quote the text it was sent.

export class StreamingSpeechKeyMissingError extends Schema.TaggedError<StreamingSpeechKeyMissingError>()(
  "StreamingSpeechKeyMissingError",
  { provider: Schema.NullOr(StreamingSpeechProvider) },
) {
  override get message() {
    return this.provider === null
      ? "No API key is saved for streaming speech. Add one in Settings → Voice."
      : `No ${CLOUD_SPEECH_PROVIDER_NAMES[this.provider]} API key is saved for streaming speech. Add one in Settings → Voice.`;
  }
}

/** A key is saved, but this server could not read it, for example from a locked vault. */
export class StreamingSpeechKeyUnreadableError extends Schema.TaggedError<StreamingSpeechKeyUnreadableError>()(
  "StreamingSpeechKeyUnreadableError",
  { provider: StreamingSpeechProvider, cause: Schema.Defect() },
) {
  override get message() {
    return `The saved ${CLOUD_SPEECH_PROVIDER_NAMES[this.provider]} API key could not be read. Check the key or its secret reference in Settings → Voice.`;
  }
}

export class StreamingSpeechKeyRejectedError extends Schema.TaggedError<StreamingSpeechKeyRejectedError>()(
  "StreamingSpeechKeyRejectedError",
  { provider: StreamingSpeechProvider },
) {
  override get message() {
    return `${CLOUD_SPEECH_PROVIDER_NAMES[this.provider]} rejected the saved API key. Replace it in Settings → Voice.`;
  }
}

export class StreamingSpeechLimitError extends Schema.TaggedError<StreamingSpeechLimitError>()(
  "StreamingSpeechLimitError",
  { provider: StreamingSpeechProvider, limit: Schema.Literals(["quota", "rate"]) },
) {
  override get message() {
    const name = CLOUD_SPEECH_PROVIDER_NAMES[this.provider];
    return this.limit === "quota"
      ? `The ${name} account has no credit left. Check your ${name} billing or choose another provider in Settings → Voice.`
      : `${name} is limiting requests. Try again later or check your ${name} rate limits.`;
  }
}

export class StreamingSpeechConnectionError extends Schema.TaggedError<StreamingSpeechConnectionError>()(
  "StreamingSpeechConnectionError",
  {
    provider: StreamingSpeechProvider,
    stage: Schema.Literals(["connect", "stream"]),
    /** The HTTP status that refused the handshake. */
    status: Schema.optionalKey(Schema.Int),
    closeCode: Schema.optionalKey(Schema.Int),
  },
) {
  override get message() {
    const name = CLOUD_SPEECH_PROVIDER_NAMES[this.provider];
    return this.stage === "connect"
      ? `Could not connect to ${name}.`
      : `The connection to ${name} was lost.`;
  }
}

/** The provider refused or failed the work for a reason other than the account or connection. */
export class StreamingSpeechProviderError extends Schema.TaggedError<StreamingSpeechProviderError>()(
  "StreamingSpeechProviderError",
  { provider: StreamingSpeechProvider, code: Schema.String },
) {
  override get message() {
    return `${CLOUD_SPEECH_PROVIDER_NAMES[this.provider]} could not process streaming speech.`;
  }
}

/** Whether the saved key or its account is why, which only the user can put right. */
export const isStreamingSpeechAccountError = Schema.is(
  Schema.Union([
    StreamingSpeechKeyMissingError,
    StreamingSpeechKeyUnreadableError,
    StreamingSpeechKeyRejectedError,
    StreamingSpeechLimitError,
  ]),
);

export type StreamingSpeechError =
  | StreamingSpeechKeyMissingError
  | StreamingSpeechKeyUnreadableError
  | StreamingSpeechKeyRejectedError
  | StreamingSpeechLimitError
  | StreamingSpeechConnectionError
  | StreamingSpeechProviderError;
