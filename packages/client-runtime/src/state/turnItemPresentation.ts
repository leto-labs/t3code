import { isLiveVoiceMessageId } from "@t3tools/contracts/liveVoice";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import * as DateTime from "effect/DateTime";

import type { ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

/**
 * A message that another one replaced, so it has nothing to show: a reply the provider withdrew
 * after a retry, or speech whose old row a run's prompt took over.
 */
export function turnItemIsWithdrawnMessage(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "assistant_message" || item.type === "user_message") &&
    item.status === "cancelled" &&
    item.text.length === 0 &&
    !item.attachments?.length
  );
}

type UserMessageItem = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

const lettersOf = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

/** Calls saved both within half a minute. The same words at another time are another request. */
const SAME_VOICE_REQUEST_MS = 60_000;

/**
 * The prompts that repeat a request the thread also shows as it was said. Older servers saved both,
 * the prompt often with only the end of it. Without that row, the prompt is all there is to show.
 */
export function repeatedVoicePromptIds(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlySet<OrchestrationV2TurnItem["id"]> {
  const prompts: Array<UserMessageItem> = [];
  const speech: Array<UserMessageItem> = [];
  for (const { item } of rows)
    if (item.type === "user_message" && isLiveVoiceMessageId(item.messageId))
      (item.creationSource === "server" ? prompts : speech).push(item);
  const savedAt = ({ startedAt, updatedAt }: UserMessageItem) =>
    DateTime.toEpochMillis(startedAt ?? updatedAt);
  return new Set(
    prompts.flatMap((prompt) => {
      const letters = lettersOf(prompt.text);
      const repeats = speech.some(
        (said) =>
          Math.abs(savedAt(said) - savedAt(prompt)) <= SAME_VOICE_REQUEST_MS &&
          letters !== "" &&
          lettersOf(said.text).includes(letters),
      );
      return repeats ? [prompt.id] : [];
    }),
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}
