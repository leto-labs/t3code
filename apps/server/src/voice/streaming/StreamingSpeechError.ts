import * as Schema from "effect/Schema";

const StreamingSpeechProvider = Schema.Literals(["elevenlabs", "openai"]);

// None of these carry the socket's own error or the provider's message. A `ws` error event holds
// the request with its API key header, and a provider may quote the text it was sent.

export class StreamingSpeechKeyMissingError extends Schema.TaggedError<StreamingSpeechKeyMissingError>()(
  "StreamingSpeechKeyMissingError",
  { provider: StreamingSpeechProvider },
) {
  override get message() {
    return "No API key is saved for streaming speech. Add one in Settings → Voice.";
  }
}

/** A key is saved, but this server could not read it, for example from a locked vault. */
export class StreamingSpeechKeyUnreadableError extends Schema.TaggedError<StreamingSpeechKeyUnreadableError>()(
  "StreamingSpeechKeyUnreadableError",
  { provider: StreamingSpeechProvider, cause: Schema.Defect() },
) {
  override get message() {
    return "The saved API key for streaming speech could not be read.";
  }
}

export class StreamingSpeechKeyRejectedError extends Schema.TaggedError<StreamingSpeechKeyRejectedError>()(
  "StreamingSpeechKeyRejectedError",
  { provider: StreamingSpeechProvider },
) {
  override get message() {
    return "The speech provider rejected the saved API key.";
  }
}

export class StreamingSpeechLimitError extends Schema.TaggedError<StreamingSpeechLimitError>()(
  "StreamingSpeechLimitError",
  { provider: StreamingSpeechProvider, limit: Schema.Literals(["quota", "rate"]) },
) {
  override get message() {
    return this.limit === "quota"
      ? "The speech provider account has no credit left."
      : "The speech provider is limiting requests.";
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
    return this.stage === "connect"
      ? "Could not connect to the speech provider."
      : "The connection to the speech provider was lost.";
  }
}

/** The provider refused or failed the work for a reason other than the account or connection. */
export class StreamingSpeechProviderError extends Schema.TaggedError<StreamingSpeechProviderError>()(
  "StreamingSpeechProviderError",
  { provider: StreamingSpeechProvider, code: Schema.String },
) {
  override get message() {
    return `The speech provider reported an error (${this.code}).`;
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
