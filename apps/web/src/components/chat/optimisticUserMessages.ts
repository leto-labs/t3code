import { useAtomValue } from "@effect/atom-react";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { parseUrl } from "@t3tools/shared/url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { type SetStateAction, useEffect } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { isImageAttachment, type ChatMessage } from "../../types";
import { collectUserMessageBlobPreviewUrls } from "../ChatView.logic";

/**
 * Sends a thread shows before the server does, kept per scoped thread key so they outlive ChatView
 * remounts and thread switches. The store owns their blob previews: a preview is revoked when no
 * pending message or handoff references it any more.
 */
export interface PendingSends {
  readonly messages: ChatMessage[];
  /** Queue observations survive navigation, including accepted runs awaiting their timeline item. */
  readonly observedRuns: ReadonlyMap<MessageId, "queued" | "accepted">;
  /** One slot per committed image, in order, with null for images without a blob preview. */
  readonly handoff: Readonly<Record<string, ReadonlyArray<string | null>>>;
}

/** What a loaded server projection shows of the thread's user messages. */
export interface ServerUserMessages {
  /** Messages with a user_message turn item. */
  readonly committed: ReadonlySet<MessageId>;
  /** Includes runs that already left the queue. */
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId" | "ordinal" | "status">>;
}

const EMPTY_PENDING_SENDS: PendingSends = { messages: [], observedRuns: new Map(), handoff: {} };

export const pendingSendsAtom = Atom.family((threadKey: string) =>
  Atom.make(EMPTY_PENDING_SENDS).pipe(Atom.keepAlive, Atom.withLabel(`pending-sends:${threadKey}`)),
);

/**
 * A server row in `projection.messages` alone does not acknowledge a send: queued messages land
 * there before their run. A projected run or turn item acknowledges the send.
 */
export function serverUserMessages(
  projection: Pick<ServerUserMessages, "runs"> | null,
  committed: ReadonlySet<MessageId>,
): ServerUserMessages | null {
  if (projection === null) return null;
  return { committed, runs: projection.runs };
}

/** Returns `state` when the server view changes nothing. */
export function reconcilePendingSends(
  state: PendingSends,
  server: ServerUserMessages | null,
): PendingSends {
  if (server === null || state.messages.length === 0) return state;
  const runs = new Map<MessageId, ServerUserMessages["runs"][number]>();
  for (const run of server.runs) {
    const previous = runs.get(run.userMessageId);
    if (previous === undefined || run.ordinal > previous.ordinal) runs.set(run.userMessageId, run);
  }
  const messages: ChatMessage[] = [];
  const observedRuns = new Map<MessageId, "queued" | "accepted">();
  const handoff = { ...state.handoff };
  let changed = false;
  for (const message of state.messages) {
    const status = runs.get(message.id)?.status;
    const observed = state.observedRuns.get(message.id);
    if (server.committed.has(message.id)) {
      const previewUrls = (message.attachments ?? []).flatMap((attachment) =>
        attachment.type === "image" && isImageAttachment(attachment)
          ? [attachment.previewUrl?.startsWith("blob:") ? attachment.previewUrl : null]
          : [],
      );
      if (previewUrls.some((url) => url !== null)) handoff[message.id] = previewUrls;
      changed = true;
    } else if (
      status === "cancelled" ||
      status === "failed" ||
      (status === undefined && observed === "queued")
    ) {
      changed = true;
    } else {
      const next = status === undefined ? observed : status === "queued" ? "queued" : "accepted";
      if (next !== undefined) observedRuns.set(message.id, next);
      if (next !== observed) changed = true;
      messages.push(message);
    }
  }
  return changed ? { messages, observedRuns, handoff } : state;
}

function previewUrlsOf(state: PendingSends): string[] {
  return [
    ...state.messages.flatMap(collectUserMessageBlobPreviewUrls),
    ...Object.values(state.handoff)
      .flat()
      .filter((url) => url !== null),
  ];
}

function writePendingSends(threadKey: string, update: (state: PendingSends) => PendingSends) {
  const atom = pendingSendsAtom(threadKey);
  const current = appAtomRegistry.get(atom);
  const next = update(current);
  if (next === current) return;
  appAtomRegistry.set(atom, next);
  const kept = new Set(previewUrlsOf(next));
  for (const previewUrl of previewUrlsOf(current)) {
    if (!kept.has(previewUrl)) URL.revokeObjectURL(previewUrl);
  }
}

/** A send-path update; a message it removes, such as a failed send, releases its previews. */
export function updatePendingSends(threadKey: string, action: SetStateAction<ChatMessage[]>) {
  writePendingSends(threadKey, (state) => {
    const messages = typeof action === "function" ? action(state.messages) : action;
    return messages === state.messages ? state : { ...state, messages };
  });
}

function dropPendingHandoff(threadKey: string, messageId: MessageId) {
  writePendingSends(threadKey, (state) => {
    if (!(messageId in state.handoff)) return state;
    const { [messageId]: _released, ...handoff } = state.handoff;
    return { ...state, handoff };
  });
}

/** The thread's pending sends as of `server`; acknowledged sends leave in the render it shows them. */
export function usePendingSends(threadKey: string, server: ServerUserMessages | null) {
  const stored = useAtomValue(pendingSendsAtom(threadKey));
  const state = reconcilePendingSends(stored, server);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists what the server showed into the store that outlives this view
  useEffect(() => {
    if (state !== stored) {
      writePendingSends(threadKey, (current) => reconcilePendingSends(current, server));
    }
  }, [threadKey, server, state, stored]);
  const unacknowledgedMessages = state.messages.filter(({ id }) => {
    const observed = state.observedRuns.get(id);
    return observed !== "accepted" && (observed !== "queued" || server === null);
  });
  return { ...state, unacknowledgedMessages };
}

// Server asset URLs carry a signed token, so the error keeps only where the image was loaded from.
class ImagePreloadError extends Schema.TaggedError<ImagePreloadError>()("ImagePreloadError", {
  protocol: Schema.String,
  host: Schema.String,
}) {
  static fromUrl(url: string) {
    const parsed = parseUrl(url, globalThis.location?.href);
    return new ImagePreloadError({ protocol: parsed?.protocol ?? "", host: parsed?.host ?? "" });
  }
}

const preloadImage = Effect.fn("optimisticUserMessages.preloadImage")(function* (url: string) {
  yield* Effect.callback<void, ImagePreloadError>((resume) => {
    const image = new Image();
    image.addEventListener("load", () => resume(Effect.void), { once: true });
    image.addEventListener("error", () => resume(Effect.fail(ImagePreloadError.fromUrl(url))), {
      once: true,
    });
    image.src = url;
    return Effect.sync(() => {
      image.src = "";
    });
  });
});

/**
 * Loads one handoff's server previews, keyed by `[threadKey, messageId, serverUrls]`. Once they
 * have all loaded the handoff ends, which revokes its blobs. A failed load keeps the handoff.
 */
const handoffPreloadAtom = Atom.family((key: string) => {
  const [threadKey, messageId, serverUrls] = JSON.parse(key) as [string, MessageId, string[]];
  return Atom.make(
    typeof Image === "undefined"
      ? Effect.never
      : Effect.forEach(serverUrls, preloadImage, { concurrency: "unbounded", discard: true }).pipe(
          Effect.tap(() => Effect.sync(() => dropPendingHandoff(threadKey, messageId))),
        ),
  );
});

/**
 * Mounts a preload per `[threadKey, messageId, serverUrls]` entry. Each runs in its own atom, so a
 * change to the set does not restart the rest.
 */
export const handoffPreloadsAtom = Atom.family((key: string) => {
  const preloads = JSON.parse(key) as Array<[string, MessageId, string[]]>;
  return Atom.make((get) => {
    for (const preload of preloads) get.mount(handoffPreloadAtom(JSON.stringify(preload)));
  });
});
