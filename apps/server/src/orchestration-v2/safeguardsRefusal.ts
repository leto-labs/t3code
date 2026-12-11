import { isGrantBackedManagedThread } from "../managedLaunch/threadStamp.ts";
import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";

import { isActiveRun } from "./CommandPolicy.ts";

const MODEL_REFUSAL_CODES = new Set([
  "model_refusal",
  "refusal",
  "content_policy_violation",
  "content_filter",
]);

const SINGLE_MESSAGE_REFUSAL = /\b(?:flagged this message|refused this request)\b/i;
const SESSION_LEVEL_REFUSAL = /\bflagged this session\b/i;
const OUTPUT_BLOCKED_CONTENT_FILTER = /\boutput blocked by content filtering policy\b/i;

/** Recognizes provider safeguards/content-policy refusals across Claude, ACP, and Codex adapters. */
export function isModelRefusalFailure(
  failure: { readonly code?: string | null | undefined } | null | undefined,
): boolean {
  return failure?.code != null && MODEL_REFUSAL_CODES.has(failure.code);
}

/**
 * Automatic prompt replay requires positive evidence that the refusal applies to the session
 * (explicit session-level refusal, or multi-turn content-filtering output block) so request-level
 * refusals (such as ACP `refusal` or single-message flags) are never replayed automatically.
 */
export function isAutoRotatableSafeguardsFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "code" | "message"> | null | undefined,
  sourceRunOrdinal: number,
): boolean {
  if (!isModelRefusalFailure(failure) || failure == null) return false;
  if (SINGLE_MESSAGE_REFUSAL.test(failure.message)) return false;
  if (SESSION_LEVEL_REFUSAL.test(failure.message)) return true;
  return (
    sourceRunOrdinal > 1 &&
    failure.code !== "refusal" &&
    OUTPUT_BLOCKED_CONTENT_FILTER.test(failure.message)
  );
}

export function safeguardsRotationCommandId(threadId: ThreadId, runId: RunId): CommandId {
  return CommandId.make(`safeguards-rotate:${threadId}:${runId}`);
}

export function isSafeguardsContinuationEligible(input: {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    | "archivedAt"
    | "deletedAt"
    | "settledOverride"
    | "providerInstanceId"
    | "modelSelection"
    | "activeProviderThreadId"
    | "managedLaunch"
  >;
  readonly source: OrchestrationV2Run | undefined;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly runtimeRequests: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "status">>;
  readonly contextHandoffs: ReadonlyArray<
    Pick<OrchestrationV2ContextHandoff, "targetRunId" | "strategy">
  >;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  const { thread, source, runs, runtimeRequests, contextHandoffs, turnItems } = input;
  if (source === undefined || source.status !== "failed") return false;
  if (source.safeguardsContinuationOfRunId !== undefined) return false;
  if (
    isGrantBackedManagedThread(thread) ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled"
  ) {
    return false;
  }
  if (runs.some((run) => isActiveRun(run) || run.status === "queued")) return false;
  if (runtimeRequests.some((request) => request.status === "pending")) return false;
  if (latestExecutedRun(runs)?.id !== source.id) return false;
  if (
    thread.providerInstanceId !== source.providerInstanceId ||
    !modelSelectionsEqual(thread.modelSelection, source.modelSelection) ||
    thread.activeProviderThreadId !== source.providerThreadId
  ) {
    return false;
  }
  if (
    contextHandoffs.some(
      (handoff) => handoff.targetRunId === source.id && handoff.strategy === "full_thread_summary",
    )
  ) {
    return false;
  }
  const failure = latestRootProviderFailure(source, turnItems);
  return isAutoRotatableSafeguardsFailure(failure, source.ordinal);
}
