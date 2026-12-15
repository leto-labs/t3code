import { CommandId, MessageId, type RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DelegatedTaskQuestion,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import { reportLabel } from "@t3tools/provider-core/server/notification";

export const isApprovalRequestKind = Schema.is(ProviderRequestKind);

/** Questions and approvals of a delegated child wake its parent. */
export const wakesDelegatedTaskParent = (kind: OrchestrationV2RuntimeRequest["kind"]) =>
  kind === "user_input" || isApprovalRequestKind(kind);

export const delegatedTaskQuestion = (
  request: Pick<OrchestrationV2RuntimeRequest, "id" | "kind" | "responseCapability">,
): OrchestrationV2DelegatedTaskQuestion => ({
  id: request.id,
  blocking: request.responseCapability.type !== "message",
  ...(isApprovalRequestKind(request.kind) ? { kind: request.kind } : {}),
});

export const delegatedTaskQuestionMessageId = (
  task: Pick<OrchestrationV2Subagent, "id" | "threadId" | "remoteChild">,
  requestId: RuntimeRequestId,
) =>
  MessageId.make(
    task.remoteChild === undefined
      ? `message:delegated-task-question:${task.threadId}:${requestId}`
      : `message:delegated-task-question:${task.id}:${requestId}`,
  );

export function delegatedTaskQuestionNotice(
  taskId: string,
  target: string,
  question: {
    readonly id: string;
    readonly blocking: boolean;
    readonly kind?: ProviderRequestKind | undefined;
  },
) {
  const situation =
    question.kind !== undefined
      ? `Delegated task ${taskId} is blocked on a ${question.kind} approval and cannot continue until it is resolved.`
      : question.blocking
        ? `Delegated task ${taskId} is blocked on a question and cannot continue until it is answered.`
        : `Delegated task ${taskId} asked a question and is still working.`;
  return question.kind !== undefined
    ? `${situation} Read it with t3_pending_request action read, ${target}, and requestId ${question.id}. Decline it with action respond and decision decline when the task or the user's instructions call for that; only the user can approve it. If it is no longer pending, it was resolved.`
    : `${situation} Read it with t3_pending_request action read, ${target}, and requestId ${question.id}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`;
}

export function delegatedTaskQuestionWake(
  task: OrchestrationV2Subagent,
  question: OrchestrationV2DelegatedTaskQuestion,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> {
  const messageId = delegatedTaskQuestionMessageId(task, question.id);
  const label = reportLabel(task.title?.trim() || task.prompt);
  const target =
    task.remoteChild === undefined
      ? `threadId ${task.childThreadId}`
      : `environmentId ${task.remoteChild.environmentId}, threadId ${task.remoteChild.threadId}`;
  return {
    type: "message.dispatch",
    origin: "wake",
    commandId: CommandId.make(`server:${messageId.slice("message:".length)}`),
    threadId: task.threadId,
    messageId,
    text: delegatedTaskQuestionNotice(task.id, target, question),
    notification: {
      source: {
        kind: "delegated_task",
        taskIds: [task.id],
        ...(task.childThreadId === null ? {} : { childThreadId: task.childThreadId }),
      },
      ...(task.runId === null ? {} : { sourceRunId: task.runId }),
      outcome: "updated",
      ...(task.remoteChild === undefined
        ? {}
        : {
            threads: [
              {
                environmentId: task.remoteChild.environmentId,
                threadId: task.remoteChild.threadId,
                ...(task.remoteChild.title === undefined ? {} : { title: task.remoteChild.title }),
              },
            ],
          }),
      summary: `Delegated task${label === undefined ? "" : ` "${label}"`} ${question.kind === undefined ? "has a question" : "needs an approval"}`,
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  };
}
