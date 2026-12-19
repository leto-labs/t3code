import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ReviewVerdictTokenStore from "./ReviewVerdictTokenStore.ts";

it.effect("stores verdict tokens and removes them from either index", () =>
  Effect.gen(function* () {
    const store = yield* ReviewVerdictTokenStore.ReviewVerdictTokenStore;
    const token = { dispatchRequestId: "dispatch-a", verdictToken: "test-token" };
    assert.isUndefined(yield* store.getByThread("thread-a"));
    yield* store.store({ threadId: "thread-a", ...token });
    assert.deepEqual(yield* store.getByThread("thread-a"), token);
    assert.isTrue(yield* store.deleteByThread("thread-a"));
    assert.isFalse(yield* store.deleteByThread("thread-a"));
    assert.isFalse(yield* store.deleteByDispatchRequest("dispatch-a"));

    yield* store.store({ threadId: "thread-a", ...token });
    assert.isTrue(yield* store.deleteByDispatchRequest("dispatch-a"));
    assert.isFalse(yield* store.deleteByDispatchRequest("dispatch-a"));
    assert.isUndefined(yield* store.getByThread("thread-a"));
  }).pipe(Effect.provide(ReviewVerdictTokenStore.layer)),
);

it.effect("keeps the indexes consistent when a thread or dispatch request is replaced", () =>
  Effect.gen(function* () {
    const store = yield* ReviewVerdictTokenStore.ReviewVerdictTokenStore;
    yield* store.store({
      threadId: "thread-a",
      dispatchRequestId: "dispatch-a",
      verdictToken: "old",
    });
    yield* store.store({
      threadId: "thread-a",
      dispatchRequestId: "dispatch-b",
      verdictToken: "new",
    });
    assert.isFalse(yield* store.deleteByDispatchRequest("dispatch-a"));
    assert.deepEqual(yield* store.getByThread("thread-a"), {
      dispatchRequestId: "dispatch-b",
      verdictToken: "new",
    });

    yield* store.store({
      threadId: "thread-b",
      dispatchRequestId: "dispatch-b",
      verdictToken: "moved",
    });
    assert.isUndefined(yield* store.getByThread("thread-a"));
    assert.deepEqual(yield* store.getByThread("thread-b"), {
      dispatchRequestId: "dispatch-b",
      verdictToken: "moved",
    });
    assert.isTrue(yield* store.deleteByDispatchRequest("dispatch-b"));
    assert.isUndefined(yield* store.getByThread("thread-b"));
  }).pipe(Effect.provide(ReviewVerdictTokenStore.layer)),
);

it.effect("clears every token and reverse lookup", () =>
  Effect.gen(function* () {
    const store = yield* ReviewVerdictTokenStore.ReviewVerdictTokenStore;
    yield* store.store({
      threadId: "thread-a",
      dispatchRequestId: "dispatch-a",
      verdictToken: "a",
    });
    yield* store.store({
      threadId: "thread-b",
      dispatchRequestId: "dispatch-b",
      verdictToken: "b",
    });
    yield* store.clear();
    assert.isUndefined(yield* store.getByThread("thread-a"));
    assert.isUndefined(yield* store.getByThread("thread-b"));
    assert.isFalse(yield* store.deleteByDispatchRequest("dispatch-a"));
    assert.isFalse(yield* store.deleteByDispatchRequest("dispatch-b"));
  }).pipe(Effect.provide(ReviewVerdictTokenStore.layer)),
);
