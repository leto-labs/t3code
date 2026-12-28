import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import {
  StreamingSpeechKeyMissingError,
  StreamingSpeechKeyRejectedError,
  StreamingSpeechKeyUnreadableError,
  StreamingSpeechLimitError,
  StreamingSpeechProviderError,
} from "./StreamingSpeechError.ts";

export const provider = "openai";

export const apiKey = Effect.fn("openAiSpeech.apiKey")(function* (
  cloudSpeech: CloudSpeech.CloudSpeech["Service"],
) {
  return yield* cloudSpeech.apiKey(provider).pipe(
    Effect.catchTags({
      CloudSpeechError: (error) =>
        error.reason === "missing-key"
          ? Effect.fail(new StreamingSpeechKeyMissingError({ provider }))
          : Effect.fail(
              new StreamingSpeechKeyUnreadableError({
                provider,
                cause: new Error("OpenAI credential resolution failed."),
              }),
            ),
      ServerSettingsError: () =>
        Effect.fail(
          new StreamingSpeechKeyUnreadableError({
            provider,
            cause: new Error("Speech settings could not be read."),
          }),
        ),
    }),
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () =>
        Effect.fail(
          new StreamingSpeechKeyUnreadableError({
            provider,
            cause: new Error("OpenAI credential resolution timed out."),
          }),
        ),
    }),
  );
});

const ErrorFields = Schema.Struct({
  code: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export const ErrorBody = Schema.Struct({ error: Schema.optionalKey(ErrorFields) });
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody));

export function accountError(status: number | undefined, error?: typeof ErrorFields.Type) {
  const codes = [error?.code, error?.type];
  if (status === 401 || status === 403 || codes.includes("invalid_api_key")) {
    return new StreamingSpeechKeyRejectedError({ provider });
  }
  if (status === 402 || codes.includes("insufficient_quota")) {
    return new StreamingSpeechLimitError({ provider, limit: "quota" });
  }
  if (status === 429 || codes.includes("rate_limit_exceeded")) {
    return new StreamingSpeechLimitError({ provider, limit: "rate" });
  }
  return undefined;
}

export function httpError(status: number, body: string) {
  const error = Option.getOrUndefined(decodeErrorBody(body))?.error;
  return (
    accountError(status, error) ??
    new StreamingSpeechProviderError({
      provider,
      code: status >= 500 ? "server_error" : "request_failed",
    })
  );
}
