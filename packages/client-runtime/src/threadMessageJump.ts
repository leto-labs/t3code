// oxlint-disable effecttsgo/global-date -- Clients call this from React handlers and store snapshots, outside an Effect runtime.
import type { StageAction, StageActionResult } from "@t3tools/contracts/stage";
import { MessageId } from "@t3tools/contracts/baseSchemas";

import {
  messageFoldRunId,
  threadFeedEntryMatchesSource,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "./work-log/threadFeed.ts";

// A palette message result opens its thread at that message. The thread
// screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. A request whose thread
// never showed lapses, so a later plain open does not jump, as on web.
const PENDING_JUMP_MS = 30_000;
let pending: {
  readonly threadKey: string;
  readonly messageId: MessageId;
  readonly at: number;
  readonly finish?: (entry?: ThreadFeedEntry) => void;
} | null = null;
let highlight:
  | { threadKey: string; rowId: string; timer: ReturnType<typeof setTimeout> }
  | undefined;
export function isThreadJumpHighlighted(threadKey: string, rowId: string) {
  return highlight?.threadKey === threadKey && highlight.rowId === rowId;
}

const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadMessageJump(threadKey: string, messageId: MessageId): void {
  pending?.finish?.();
  pending = { threadKey, messageId, at: Date.now() };
  notify();
}

/** The message this thread should open at, if a palette pick asked for one. */
export function pendingThreadMessageJump(threadKey: string): MessageId | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending.messageId
    : null;
}

export function finishThreadMessageJump(threadKey: string, entry?: ThreadFeedEntry): void {
  if (pending?.threadKey !== threadKey) return;
  if (entry) {
    clearTimeout(highlight?.timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- one shared deadline survives native row recycling and resets on the next jump
    const timer = setTimeout(() => {
      highlight = undefined;
      notify();
    }, 1600);
    highlight = { threadKey, rowId: entry.id, timer };
  }
  pending.finish?.(entry);
  pending = null;
  notify();
}

/** Mobile uses the same history loading and run unfolding as a palette result. */
export async function navigateThreadMessage(
  threadKey: string,
  action: StageAction,
  signal: AbortSignal,
): Promise<StageActionResult> {
  if (
    signal.aborted ||
    action.kind !== "navigate" ||
    !("messageId" in action.target) ||
    (pending && pendingThreadMessageJump(pending.threadKey))
  )
    return { kind: "error", reason: "unavailable" };
  const messageId = MessageId.make(action.target.messageId);
  return new Promise((resolve) => {
    const cancel = () => finishThreadMessageJump(threadKey);
    const finish = (entry?: ThreadFeedEntry) => {
      signal.removeEventListener("abort", cancel);
      resolve(
        entry
          ? {
              kind: "jump",
              messageId,
              snippet: (entry.type === "message" ? entry.message.text : entry.id)
                .trim()
                .slice(0, 240),
            }
          : { kind: "error", reason: "missing-message" },
      );
    };
    signal.addEventListener("abort", cancel, { once: true });
    pending = { threadKey, messageId, at: Date.now(), finish };
    notify();
  });
}

export function subscribeThreadMessageJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** What a timeline does next to show the message or tool item a jump names. */
export function threadMessageJumpStep(input: {
  readonly sourceId: string;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly presented: ReadonlyArray<ThreadFeedEntry>;
  readonly latestRun: ThreadFeedLatestRun | null;
}) {
  const { sourceId, feed, presented, latestRun } = input;
  const entry = presented.find((row) => threadFeedEntryMatchesSource(row, sourceId));
  if (entry) return { _tag: "show", entry } as const;
  if (!feed.some((row) => threadFeedEntryMatchesSource(row, sourceId))) {
    return { _tag: "load" } as const;
  }
  const runId = messageFoldRunId(feed, sourceId, presented, latestRun);
  const fold = presented.find(
    (row): row is Extract<ThreadFeedEntry, { type: "run-fold" }> =>
      row.type === "run-fold" && row.runId === runId && !row.expanded,
  );
  return fold ? ({ _tag: "unfold", fold } as const) : ({ _tag: "hidden" } as const);
}
