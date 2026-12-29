import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as EventSink from "./EventSink.ts";

/** Starts the command ids of the modes that voice calls write for their user's picks. */
export const VOICE_SETTINGS_COMMAND_PREFIX = "live-voice:settings:";

type ModeCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.runtime-mode.set" | "thread.interaction-mode.set" }
>;

export const isConditionalModeCommand = (
  command: OrchestrationV2ServerCommand,
): command is ModeCommand & { readonly unlessChangedSince: number } =>
  (command.type === "thread.runtime-mode.set" || command.type === "thread.interaction-mode.set") &&
  command.unlessChangedSince !== undefined;

/**
 * Whether a newer choice stands against a conditional mode command. Only right under the thread's
 * command lock. A voice call's earlier write can arrive late, so it is no newer choice.
 */
export const newerModeStays = Effect.fnUntraced(function* (
  eventSink: Pick<EventSink.EventSinkV2["Service"], "latestSequence" | "stream">,
  command: OrchestrationV2ServerCommand,
) {
  if (!isConditionalModeCommand(command)) return false;
  const { threadId, unlessChangedSince: afterSequence } = command;
  const throughSequence = yield* eventSink.latestSequence({ threadId });
  if (throughSequence <= afterSequence) return false;
  const eventType =
    command.type === "thread.runtime-mode.set"
      ? "thread.runtime-mode-updated"
      : "thread.interaction-mode-updated";
  return yield* eventSink.stream({ threadId, afterSequence, throughSequence, eventType }).pipe(
    Stream.filter(({ commandId }) => !commandId?.startsWith(VOICE_SETTINGS_COMMAND_PREFIX)),
    Stream.runHead,
    Effect.map(Option.isSome),
  );
});

/**
 * Whether a running turn has the thread's modes. It keeps those it started with. One that recorded
 * none does not count as having them.
 */
export const runHasThreadModes = (
  { attempts, runs, thread }: Pick<OrchestrationV2ThreadProjection, "attempts" | "runs" | "thread">,
  runId: RunId,
): boolean => {
  const run = runs.find(({ id }) => id === runId);
  const started = attempts.find(({ id }) => id === run?.activeAttemptId)?.startedModes;
  return (
    started?.runtimeMode === thread.runtimeMode &&
    started.interactionMode === thread.interactionMode
  );
};

/**
 * Whether an automatic message can join a running turn: one with the thread's modes, or one with a
 * question open that the next message answers.
 */
export const canJoinRun = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "attempts" | "nodes" | "runs" | "runtimeRequests" | "thread"
  >,
  runId: RunId,
): boolean =>
  runHasThreadModes(projection, runId) ||
  projection.runtimeRequests.some(
    (request) =>
      request.status === "pending" &&
      request.kind === "user_input" &&
      request.responseCapability.type === "message" &&
      projection.nodes.some((node) => node.id === request.nodeId && node.runId === runId),
  );
