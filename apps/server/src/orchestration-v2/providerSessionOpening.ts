import * as NodeUtil from "node:util";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

const OPENING_FIELDS = [
  "id",
  "projectId",
  "worktreePath",
  "modelSelection",
  "runtimeMode",
  "interactionMode",
  "toolOverrides",
  "managedLaunch",
  "lineage",
  "delegatedFrom",
  "delegationSealedAt",
  "beadId",
  "dispatchRequestId",
] as const;
/** All that opening a session may read of its thread, so that `opensAlike` misses nothing. */
export type SessionOpeningThread = Pick<OrchestrationV2AppThread, (typeof OPENING_FIELDS)[number]>;

/** What it takes to open the session of a thread, apart from what only a run can say. */
export const sessionOpenInput = ({
  providerSession,
  providerThread: { driver, nativeMetadata, nativeThreadRef, status },
  thread,
  ...settings
}: {
  readonly thread: SessionOpeningThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerSession: OrchestrationV2ProviderSession | undefined;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterRuntimePolicy;
}) => ({
  ...settings,
  threadId: thread.id,
  projectId: thread.projectId,
  autoPoolThreadClass:
    thread.managedLaunch?.autoPoolThreadClass ??
    (thread.managedLaunch?.launchPath === "daemon" || isDelegatedAppThread(thread)
      ? ("ephemeral" as const)
      : ("long_lived" as const)),
  expectedDriver: nativeThreadRef?.driver ?? driver,
  ...(providerSession && { resumeFromSession: providerSession }),
  ...(status !== "error" &&
    nativeThreadRef?.nativeId != null && { initialNativeThreadId: nativeThreadRef.nativeId }),
  ...(nativeMetadata?.itemIdentityVersion && {
    initialProviderItemIdentityVersion: nativeMetadata.itemIdentityVersion,
  }),
});

/**
 * Whether a session opened for a thread `before` is the one that it would open `now`. A thread that
 * was settled can be unsettled by the very request that the session is for.
 */
export const opensAlike = (before: OrchestrationV2AppThread, now: OrchestrationV2AppThread) =>
  now.archivedAt === null &&
  (now.settledAt === null || before.settledAt !== null) &&
  OPENING_FIELDS.every((field) => NodeUtil.isDeepStrictEqual(before[field], now[field]));
