import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ProviderGoalStatus,
} from "@t3tools/contracts/orchestrationV2";
import { isGrantBackedManagedThread } from "../managedLaunch/threadStamp.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

import {
  limitRecoveryDeliveryMode,
  limitRecoveryIsSnoozed,
  limitRecoveryTiming,
} from "./limitRecoveryTiming.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export const limitRecoveryText = (goalStatus: OrchestrationV2ProviderGoalStatus | undefined) =>
  goalStatus === "active" || goalStatus === "usage_limited"
    ? "/goal resume"
    : "Continue where you left off.";

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  goalStatus?: OrchestrationV2ProviderGoalStatus,
  pool?: { readonly hasHeadroom: boolean },
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    isGrantBackedManagedThread(thread) ||
    thread.delegationSealedAt != null ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const timing = limitRecoveryTiming(
    thread.usageLimitResetAt,
    thread.autoPool?.failedAt ??
      thread.latestRunCompletedAt ??
      thread.latestRunRequestedAt ??
      thread.updatedAt,
    pool !== undefined,
  );
  if (!timing) return null;
  const mode = limitRecoveryDeliveryMode(
    timing,
    nowMs,
    pool === undefined ? undefined : thread.autoPool?.canRetryEarly !== false,
  );
  const hasHeadroom = mode === "headroom" && pool?.hasHeadroom === true;
  if (mode === "expired" || (!timing.reported && !hasHeadroom)) return null;
  const { resetMs, resetAt } = timing;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== resetAt) {
    if (pool === undefined && nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs || hasHeadroom)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs && !hasHeadroom,
      },
    };
  }
  if (
    !recovery.autoResume ||
    (mode !== "reset" && !hasHeadroom) ||
    limitRecoveryIsSnoozed(thread, nowMs, hasHeadroom)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    origin: "recovery",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: limitRecoveryText(goalStatus),
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
