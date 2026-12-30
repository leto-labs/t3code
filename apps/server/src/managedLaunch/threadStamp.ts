import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";

export function managedSessionProfile(stamp: OrchestrationV2AppThread["managedLaunch"]) {
  return stamp?.launchKind === "background"
    ? "background_read_only"
    : stamp?.launchKind === "review"
      ? (stamp.review?.executionProfile ?? "read_only")
      : undefined;
}

export function managedReadOnlyProfile(stamp: OrchestrationV2AppThread["managedLaunch"]) {
  const profile = managedSessionProfile(stamp);
  return profile === "worktree_full_access" ? undefined : profile;
}

export function isGrantBackedManagedThread(
  thread: Pick<OrchestrationV2AppThread, "managedLaunch">,
): boolean {
  return thread.managedLaunch !== undefined;
}

export const ManagedLaunchCreation = Context.Reference<
  | {
      readonly threadId: ThreadId;
      readonly stamp: NonNullable<OrchestrationV2AppThread["managedLaunch"]>;
      readonly lineage?: OrchestrationV2AppThread["lineage"];
      readonly delegatedFrom?: NonNullable<OrchestrationV2AppThread["delegatedFrom"]>;
      readonly baseRef?: string;
    }
  | undefined
>("t3/managedLaunch/ManagedLaunchCreation", { defaultValue: () => undefined });
