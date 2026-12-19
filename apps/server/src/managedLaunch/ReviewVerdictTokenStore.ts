import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

interface ReviewVerdictToken {
  readonly dispatchRequestId: string;
  readonly verdictToken: string;
}

export class ReviewVerdictTokenStore extends Context.Service<
  ReviewVerdictTokenStore,
  {
    readonly store: (
      input: ReviewVerdictToken & { readonly threadId: string },
    ) => Effect.Effect<void>;
    readonly getByThread: (threadId: string) => Effect.Effect<ReviewVerdictToken | undefined>;
    readonly deleteByThread: (threadId: string) => Effect.Effect<boolean>;
    readonly deleteByDispatchRequest: (dispatchRequestId: string) => Effect.Effect<boolean>;
    readonly clear: () => Effect.Effect<void>;
  }
>()("t3/managedLaunch/ReviewVerdictTokenStore") {}

const make = Effect.sync(() => {
  const byThread = new Map<string, ReviewVerdictToken>();
  const byDispatchRequest = new Map<string, string>();

  function removeThread(threadId: string): boolean {
    const existing = byThread.get(threadId);
    if (existing === undefined) return false;
    byDispatchRequest.delete(existing.dispatchRequestId);
    return byThread.delete(threadId);
  }

  return ReviewVerdictTokenStore.of({
    store: Effect.fn("ReviewVerdictTokenStore.store")(function* ({
      threadId,
      dispatchRequestId,
      verdictToken,
    }) {
      yield* Effect.sync(() => {
        const previousThread = byDispatchRequest.get(dispatchRequestId);
        if (previousThread !== undefined) removeThread(previousThread);
        removeThread(threadId);
        byThread.set(threadId, { dispatchRequestId, verdictToken });
        byDispatchRequest.set(dispatchRequestId, threadId);
      });
    }),
    getByThread: Effect.fn("ReviewVerdictTokenStore.getByThread")(function* (threadId) {
      return yield* Effect.sync(() => byThread.get(threadId));
    }),
    deleteByThread: Effect.fn("ReviewVerdictTokenStore.deleteByThread")(function* (threadId) {
      return yield* Effect.sync(() => removeThread(threadId));
    }),
    deleteByDispatchRequest: Effect.fn("ReviewVerdictTokenStore.deleteByDispatchRequest")(
      function* (dispatchRequestId) {
        return yield* Effect.sync(() => {
          const threadId = byDispatchRequest.get(dispatchRequestId);
          return threadId !== undefined && removeThread(threadId);
        });
      },
    ),
    clear: Effect.fn("ReviewVerdictTokenStore.clear")(function* () {
      yield* Effect.sync(() => {
        byThread.clear();
        byDispatchRequest.clear();
      });
    }),
  });
});

export const layer = Layer.effect(ReviewVerdictTokenStore, make);
