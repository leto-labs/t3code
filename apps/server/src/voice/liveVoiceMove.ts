import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as KeyedLock from "@t3tools/shared/KeyedLock";
import type * as Effect from "effect/Effect";

/** What a call says about a move to another thread, on either engine. */
export const MOVE_WORDS = {
  switched: (title: string) => `You're now on ${title}.`,
  alreadyThere: (title: string) => `You're already on ${title}.`,
  unsure: (title: string) => `Did you mean ${title}?`,
  declined: "Staying on this thread.",
} as const;

/** Why a call stays where it is. A streaming call says these aloud. */
export const MOVE_REFUSALS = {
  ended: "The call ended before it could move.",
  occupied: "That thread has a call of its own. End that one first.",
  gone: "That thread has been archived or deleted.",
} as const;

/** Always in one order, so two calls that swap threads cannot wait for each other. */
export const withBothThreads = <A, E, R>(
  locks: KeyedLock.KeyedLock<ThreadId>,
  threads: readonly [ThreadId, ThreadId],
  move: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const [first, second] = threads.toSorted();
  return locks.withLock(first!, locks.withLock(second!, move));
};
