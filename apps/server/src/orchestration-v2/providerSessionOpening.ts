import * as NodeUtil from "node:util";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

/** What it takes to open the session of a thread, apart from what only a run can say. */
export const sessionOpenInput = ({
  providerSession,
  providerThread: { driver, nativeMetadata, nativeThreadRef, status },
  thread,
  ...settings
}: {
  readonly thread: OrchestrationV2AppThread;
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

/** Whether a thread still has the settings that a session keeps from its opening. */
export const opensAlike = (left: OrchestrationV2AppThread, right: OrchestrationV2AppThread) =>
  (["modelSelection", "runtimeMode", "interactionMode", "toolOverrides"] as const).every((key) =>
    NodeUtil.isDeepStrictEqual(left[key], right[key]),
  );
