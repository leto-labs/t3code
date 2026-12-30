import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  StageAction,
  StageActionReply,
  StageActionRequest,
  StageActionResult,
  StageCaptureTarget,
  StageNavigation,
  StageViewer,
} from "@t3tools/contracts/stage";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const failures = {
  unavailable: "No active client is viewing this thread.",
  unsupported:
    "The active client does not support relative scrolling. Use top, bottom or a message jump.",
  busy: "The client is still handling another request.",
  timeout: "The active client did not respond within eight seconds.",
  "missing-message": "No matching message could be shown in this thread.",
  "missing-pane": "That Stage pane is not visible.",
  "at-end": "That Stage pane has nothing more to scroll that way.",
  "capture-failed": "The client could not capture this view within the image limits.",
  search: "Could not search this thread.",
  invalid: "The client did not confirm the requested action.",
};
export class StageActionError extends Schema.TaggedError<StageActionError>()("StageActionError", {
  threadId: ThreadId,
  cause: Schema.optional(Schema.Defect()),
  reason: Schema.Literals([
    "unavailable",
    "unsupported",
    "busy",
    "timeout",
    "missing-message",
    "missing-pane",
    "at-end",
    "capture-failed",
    "search",
    "invalid",
  ]),
}) {
  override get message() {
    return failures[this.reason];
  }
}

type Viewer = { queue: Queue.Queue<StageActionRequest>; capabilities: StageViewer["capabilities"] };
type Pending = {
  viewer: Viewer;
  requestId: string;
  answer: Deferred.Deferred<StageActionResult, StageActionError>;
};

/** One live viewer answers each request. Nothing here enters a snapshot or a replay cursor. */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const viewers = new Map<ThreadId, Set<Viewer>>();
  const pending = new Map<ThreadId, Pending>();
  const subscribe = (threadId: ThreadId, capabilities: StageViewer["capabilities"] = "workspace") =>
    Stream.unwrap(
      Effect.gen(function* () {
        const viewer = { queue: yield* Queue.dropping<StageActionRequest>(1), capabilities };
        const open = viewers.get(threadId) ?? new Set<Viewer>();
        open.add(viewer);
        viewers.set(threadId, open);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            open.delete(viewer);
            if (!open.size) viewers.delete(threadId);
            const current = pending.get(threadId);
            if (current?.viewer === viewer)
              yield* Deferred.fail(
                current.answer,
                new StageActionError({ threadId, reason: "unavailable" }),
              );
          }),
        );
        return Stream.fromQueue(viewer.queue);
      }),
    );

  const reply = Effect.fn("StageActions.reply")(function* ({
    threadId,
    requestId,
    result,
  }: StageActionReply) {
    const current = pending.get(threadId);
    if (current?.requestId === requestId) yield* Deferred.succeed(current.answer, result);
  });

  const request = Effect.fn("StageActions.request")(function* (
    threadId: ThreadId,
    action: StageAction,
  ) {
    const answer = yield* Deferred.make<StageActionResult, StageActionError>();
    const viewer = Array.from(viewers.get(threadId) ?? []).findLast(
      ({ capabilities }) =>
        capabilities === "workspace" ||
        (action.kind === "navigate" &&
          (capabilities === "navigation" ||
            "messageId" in action.target ||
            action.target.direction === "top" ||
            action.target.direction === "bottom") &&
          !("pane" in action.target)),
    );
    if (!viewer)
      return yield* new StageActionError({
        threadId,
        reason: action.kind === "navigate" && viewers.has(threadId) ? "unsupported" : "unavailable",
      });
    if (pending.has(threadId)) return yield* new StageActionError({ threadId, reason: "busy" });
    const requestId = SecureRandom.uuidV4Unsafe();

    if (!Queue.offerUnsafe(viewer.queue, { requestId, action }))
      return yield* new StageActionError({ threadId, reason: "busy" });
    pending.set(threadId, { viewer, requestId, answer });
    const result = yield* Deferred.await(answer).pipe(
      Effect.timeoutOrElse({
        duration: "8 seconds",
        orElse: () => Effect.fail(new StageActionError({ threadId, reason: "timeout" })),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(threadId))),
    );
    if (result.kind === "error")
      return yield* new StageActionError({ threadId, reason: result.reason });
    return result;
  });

  const navigate = Effect.fn("StageActions.navigate")(function* (
    threadId: ThreadId,
    input: StageNavigation | { query: string; match?: "first" | "latest" | undefined },
  ) {
    let target: StageNavigation;
    if ("query" in input) {
      const { match } = yield* projections
        .searchThread({
          threadId,
          query: input.query,
          offset: input.match === "latest" ? -1 : 0,
        })
        .pipe(
          Effect.mapError((cause) => new StageActionError({ threadId, reason: "search", cause })),
        );
      if (!match) return yield* new StageActionError({ threadId, reason: "missing-message" });
      target = { messageId: match.entryId };
    } else {
      if ("messageId" in input) {
        const visible = yield* projections
          .hasVisibleTimelineEntry(threadId, input.messageId)
          .pipe(
            Effect.mapError((cause) => new StageActionError({ threadId, reason: "search", cause })),
          );
        if (!visible) return yield* new StageActionError({ threadId, reason: "missing-message" });
      }
      target = input;
    }
    const result = yield* request(threadId, { kind: "navigate", target });
    if (result.kind === "jump" && "messageId" in target && result.messageId === target.messageId)
      return result;
    if (
      result.kind === "scroll" &&
      "direction" in target &&
      result.direction === target.direction &&
      result.pane === target.pane
    )
      return result;
    return yield* new StageActionError({ threadId, reason: "invalid" });
  });

  const screenshot = Effect.fn("StageActions.screenshot")(function* (
    threadId: ThreadId,
    target: StageCaptureTarget,
  ) {
    const result = yield* request(threadId, { kind: "screenshot", target });
    if (result.kind !== "screenshot" || (target.scope === "pane") !== !!result.itemId)
      return yield* new StageActionError({ threadId, reason: "invalid" });
    const { data, width, height } = result.screenshot;
    const bytes = Buffer.from(data, "base64");
    const dimensions = readImageDimensions(bytes);
    if (
      bytes[0] !== 255 ||
      bytes[1] !== 216 ||
      dimensions?.width !== width ||
      dimensions.height !== height
    )
      return yield* new StageActionError({ threadId, reason: "capture-failed" });
    return { ...target, ...result };
  });

  const hasWorkspaceViewer = (threadId: ThreadId) =>
    Array.from(viewers.get(threadId) ?? []).some(
      ({ capabilities }) => capabilities === "workspace",
    );

  return { subscribe, reply, navigate, screenshot, hasWorkspaceViewer };
});
