import type { MessageId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** A turn can wait in a queue or restart, so a note outlives the first prompt that carries it. */
const KEPT_NOTES = 128;

/**
 * What a spoken request needs beside its own words, by its message. Only the prompt a provider gets
 * has it: the message is a row the user reads, and names the thread. A restart ends every call and
 * loses these too.
 */
export class LiveVoiceHandoffContext extends Context.Service<
  LiveVoiceHandoffContext,
  {
    readonly set: (messageId: MessageId, note: string) => Effect.Effect<void>;
    readonly get: (messageId: MessageId) => Effect.Effect<string | undefined>;
  }
>()("t3/voice/LiveVoiceHandoffContext") {}

export const layer = Layer.sync(LiveVoiceHandoffContext, () => {
  const notes = new Map<MessageId, string>();
  return LiveVoiceHandoffContext.of({
    set: Effect.fn("LiveVoiceHandoffContext.set")((messageId, note) =>
      Effect.sync(() => {
        notes.delete(messageId);
        notes.set(messageId, note);
        if (notes.size > KEPT_NOTES) notes.delete(notes.keys().next().value!);
      }),
    ),
    get: Effect.fn("LiveVoiceHandoffContext.get")((messageId) =>
      Effect.sync(() => notes.get(messageId)),
    ),
  });
});
