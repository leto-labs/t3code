import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { StageThreadInput } from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopedThreadKey } from "../environment/index.ts";
import { isRpcClientError, subscribeDynamicWithInput } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  isEnvironmentRpcUnavailable,
  runAtomCommand,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import { createStageSyncManager } from "./sync.ts";

export function createStageEnvironment<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  registry: AtomRegistry.AtomRegistry,
) {
  const stream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:stage",
    idleTtlMs: 0,
    subscribe: ({ threadId }: StageThreadInput) =>
      subscribeDynamicWithInput(WS_METHODS.subscribeStage, () => Effect.succeed({ threadId })),
  });
  const sync = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:stage:sync",
    tag: WS_METHODS.stageSync,
  });
  const read = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:stage:get",
    tag: WS_METHODS.stageGet,
  });
  function connect({ environmentId, threadId }: ScopedThreadRef) {
    const input = { threadId };
    const manager = createStageSyncManager(
      input,
      async (change) => {
        const result = await runAtomCommand(
          registry,
          sync,
          { environmentId, input: change },
          { reportFailure: false },
        );
        if (result._tag === "Success") return result.value;
        const error = squashAtomCommandFailure(result);
        if (
          isAtomCommandInterrupted(result) ||
          isEnvironmentRpcUnavailable(error) ||
          isRpcClientError(error)
        )
          return null;
        throw error;
      },
      async () => {
        const result = await runAtomCommand(
          registry,
          read,
          { environmentId, input },
          { reportFailure: false },
        );
        if (result._tag === "Success") return result.value;
        throw squashAtomCommandFailure(result);
      },
    );
    const unfollow = registry.subscribe(
      stream({ environmentId, input }),
      (result) => {
        const value = Option.getOrUndefined(AsyncResult.value(result));
        if (value) manager.receive(...value);
      },
      { immediate: true },
    );
    return {
      manager,
      dispose: () => {
        unfollow();
        manager.dispose();
      },
      readers: 0,
    };
  }
  const stages = new Map<string, ReturnType<typeof connect>>();
  return {
    permissionAtom: sync.permissionAtom,
    acquire(ref: ScopedThreadRef) {
      const key = scopedThreadKey(ref);
      const stage = stages.get(key) ?? connect(ref);
      stages.set(key, stage);
      stage.readers++;
      return {
        ...stage.manager,
        release() {
          if (--stage.readers > 0) return;
          stages.delete(key);
          stage.dispose();
        },
      };
    },
  };
}
