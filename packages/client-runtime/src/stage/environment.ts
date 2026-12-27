import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  StageAction,
  StageActionResult,
  StageViewer,
  StageThreadInput,
} from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopedThreadKey } from "../environment/index.ts";
import { isRpcClientError, subscribe, subscribeDynamicWithInput } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  isEnvironmentRpcUnavailable,
  runAtomCommand,
  squashAtomCommandFailure,
} from "../state/runtime.ts";
import { createStageSyncManager } from "./sync.ts";
import { createStageViewportReporter } from "./viewport.ts";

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
  const actions = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:stage-actions",
    idleTtlMs: 0,
    subscribe: (input: StageViewer) => subscribe(WS_METHODS.subscribeStageActions, input),
  });
  const reply = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:stage-reply",
    tag: WS_METHODS.stageReply,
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
    const viewport = createStageViewportReporter(async (next, baseRevision) => {
      const result = await runAtomCommand(
        registry,
        sync,
        { environmentId, input: { threadId, baseRevision, ...next } },
        { reportFailure: false },
      );
      return result._tag === "Success";
    });
    const unfollow = registry.subscribe(
      stream({ environmentId, input }),
      (result) => {
        const value = Option.getOrUndefined(AsyncResult.value(result));
        if (!value) return;
        manager.receive(...value);
        viewport.receive(value[1]);
      },
      { immediate: true },
    );
    return {
      manager,
      viewport,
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
    followActions(
      { environmentId, threadId }: ScopedThreadRef,
      handle: (action: StageAction, signal: AbortSignal) => Promise<StageActionResult>,
      capabilities: StageViewer["capabilities"] = "workspace",
    ) {
      const controller = new AbortController();
      let last: string | undefined;
      const stop = registry.subscribe(
        actions({ environmentId, input: { threadId, capabilities } }),
        (state) => {
          if (!AsyncResult.isSuccess(state)) return;
          const { requestId, action } = state.value;
          if (last === requestId || !registry.get(reply.permissionAtom(environmentId))) return;
          last = requestId;
          const attempt = new AbortController();
          const abort = () => attempt.abort();
          controller.signal.addEventListener("abort", abort);
          // oxlint-disable-next-line effecttsgo/global-timers -- the mounted client cancels pending DOM or native list work before the broker expires
          const timeout = setTimeout(abort, 7500);
          void handle(action, attempt.signal)
            .finally(() => {
              clearTimeout(timeout);
              controller.signal.removeEventListener("abort", abort);
            })
            .catch((): StageActionResult => ({
              kind: "error",
              reason: action.kind === "screenshot" ? "capture-failed" : "unavailable",
            }))
            .then((result) => {
              if (controller.signal.aborted) return;
              return runAtomCommand(
                registry,
                reply,
                { environmentId, input: { threadId, requestId, result } },
                { reportFailure: false },
              );
            });
        },
      );
      return () => {
        controller.abort();
        stop();
      };
    },
    acquire(ref: ScopedThreadRef) {
      const key = scopedThreadKey(ref);
      const stage = stages.get(key) ?? connect(ref);
      stages.set(key, stage);
      stage.readers++;
      return {
        ...stage.manager,
        viewport: stage.viewport,
        release() {
          if (--stage.readers > 0) return;
          stages.delete(key);
          stage.dispose();
        },
      };
    },
  };
}
