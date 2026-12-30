import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import type * as Tool from "effect/ai/Tool";

import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as LiveVoiceService from "../../../voice/LiveVoiceService.ts";
import { selectionChangedSince } from "../../../voice/liveVoiceSelection.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import {
  advertisedModel,
  knownOptions,
  modelCatalogSwitchedByOptions,
  providerConstraints,
  requireAdvertisedModel,
  requireOutsideAutoPool,
  validateModelOptions,
  withWorkspaceModels,
} from "../../OrchestratorMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { dispatchFailure, newCommandId, readThread, unavailable } from "../../threadAccess.ts";
import type { ThreadToolkit } from "./tools.ts";

type Input = Tool.Parameters<typeof ThreadToolkit.tools.t3_thread_configure>;

export const makeThreadConfiguration = Effect.gen(function* () {
  const workers = yield* FiberMap.make<ThreadId>();
  const pending = new Map<ThreadId, { modelSelection: ModelSelection; appliesAfterRunId: RunId }>();
  const locks = yield* KeyedLock.make<ThreadId>();
  const voice = Option.getOrUndefined(
    yield* Effect.serviceOption(LiveVoiceService.LiveVoiceService),
  );

  const isOnCall = (threadId: ThreadId) => voice?.hasCall(threadId) ?? Effect.succeed(false);

  const configure = Effect.fn("ThreadConfiguration.configure")(function* (input: Input) {
    const {
      threads,
      limits,
      caller,
      projection: { thread },
    } = yield* readThread(input.threadId);
    const threadId = thread.id;
    const queued = pending.get(threadId);
    const current = queued?.modelSelection ?? thread.modelSelection;
    const configuration = {
      threadId,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      modelSelection: current,
    };
    if (input.options === undefined && input.modelSelection === undefined)
      return { ...configuration, ...queued };
    if (input.options !== undefined && input.modelSelection !== undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass options alone or include them inside modelSelection.",
      });

    if (yield* isOnCall(threadId))
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "This thread is on a voice call, where only the user picks the model: in the composer, or for all calls in Settings, Voice.",
      });

    const composer = voice?.composerRevision(threadId);
    const requestedSequence = yield* threads
      .getThreadEventSequence(threadId)
      .pipe(Effect.mapError(unavailable));
    const { instanceId, model } = input.modelSelection ?? current;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projects = yield* Project.ProjectService;
    const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
    const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const validate = Effect.fnUntraced(function* (selection?: ModelSelection) {
      const snapshot = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      yield* requireOutsideAutoPool(snapshot.providerInstances, instanceId);
      const capable = yield* adapters.list();
      const providers = withWorkspaceModels(yield* registry.getProviders, cwd);
      const provider = providers.find((candidate) => candidate.instanceId === instanceId);
      if (
        !provider ||
        providerConstraints(provider, capable.includes(instanceId)).length > 0 ||
        !resolveProjectProviderInstanceEnabled(snapshot, thread.projectId, instanceId)
      )
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Choose an available provider from orchestrator_capabilities.",
        });
      const replacement = selection ?? input.modelSelection;
      const patch = input.options ?? [];
      const advertised = advertisedModel(provider, model);
      const inherited = current.options?.filter(
        ({ id }) => !patch.some((option) => option.id === id),
      );
      const catalog = modelCatalogSwitchedByOptions(
        provider,
        model,
        replacement ? replacement.options : [...(inherited ?? []), ...patch],
      );
      if (!catalog)
        yield* requireAdvertisedModel(provider, model, {
          providers: providers.filter((other) => capable.includes(other.instanceId)),
          settings: snapshot,
          projectId: thread.projectId,
        });
      const descriptorModel = advertised ?? catalog;
      const descriptors = descriptorModel?.capabilities?.optionDescriptors;
      const picked = replacement
        ? replacement.options
        : [...(knownOptions(inherited, descriptors ?? []) ?? []), ...patch];
      yield* refuseAgentModePick({
        callerRuntimeMode: limits.runtimeMode,
        picked,
        descriptors: providerOptionDescriptors(provider),
        held:
          thread.modelSelection.instanceId === instanceId
            ? thread.modelSelection.options
            : undefined,
      });
      if (picked?.length && !descriptors)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Choose options advertised by orchestrator_capabilities.",
        });
      const options = yield* validateModelOptions(provider, model, picked, descriptorModel);
      return { instanceId, model: advertised?.slug ?? model, ...(options ? { options } : {}) };
    });
    const modelSelection = yield* validate();
    const dispatch = Effect.fnUntraced(function* (
      selection: ModelSelection,
      provider = thread.providerInstanceId,
    ) {
      return yield* threads
        .dispatch({
          type: modelSelectionCommandType(provider, selection),
          threadId,
          commandId: yield* newCommandId(),
          modelSelection: selection,
        })
        .pipe(
          Effect.catchTags({
            OrchestratorProviderSelectionBusyError: (error) =>
              caller?.id === threadId ? Effect.succeed(null) : Effect.fail(error),
          }),
          Effect.mapError(dispatchFailure),
        );
    });

    // The orchestrator checks under its lock whether this would release a running session.
    const ownRun = caller?.id === threadId ? caller.activeRunId : null;
    const result =
      ownRun && instanceId !== thread.providerInstanceId ? null : yield* dispatch(modelSelection);
    if (result !== null) {
      if (queued) yield* FiberMap.remove(workers, threadId);
      return { ...configuration, modelSelection, sequence: result.sequence };
    }
    const runId =
      ownRun ??
      (yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable)))?.activeRunId;
    if (!runId) return yield* unavailable();
    const waiting = { modelSelection, appliesAfterRunId: runId };
    const drop = (reason: string) =>
      Effect.logWarning("thread.configuration.dropped", { threadId, runId, reason });
    const applyWhenIdle = Effect.gen(function* () {
      while (true) {
        const { timedOut } = yield* threads.waitForThread({
          threadId,
          projectId: thread.projectId,
          runId: waiting.appliesAfterRunId,
          timeoutMs: 24 * 60 * 60 * 1000,
        });
        if (timedOut) return yield* drop("timeout");
        const nextRun = yield* locks.withLock(
          threadId,
          Effect.gen(function* () {
            if (pending.get(threadId) !== waiting) return yield* drop("superseded");
            const latest = yield* threads.getThreadShell(threadId);
            if (!latest || latest.deletedAt || latest.archivedAt)
              return yield* drop("thread_closed");
            if (latest.projectId !== thread.projectId || latest.runtimeMode !== thread.runtimeMode)
              return yield* drop("thread_changed");
            if (latest.activeRunId) return latest.activeRunId;
            // A queued message restores its saved selection when it starts.
            const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            });
            const next = runs.find((run) => run.queueHeld !== true);
            if (next) return next.id;
            const selection = yield* validate(modelSelection);
            const { changed } = yield* selectionChangedSince(threads, threadId, requestedSequence);
            const revision = voice?.composerRevision(threadId);
            if (changed || (revision !== undefined && revision !== composer))
              return yield* drop("selection_changed");
            if (yield* isOnCall(threadId)) return yield* drop("voice_call");
            if (yield* dispatch(selection, latest.providerInstanceId)) return;
            const active = (yield* threads.getThreadShell(threadId))?.activeRunId;
            if (!active) return yield* drop("busy");
            return active;
          }),
        );
        if (!nextRun) return;
        waiting.appliesAfterRunId = nextRun;
      }
    });
    pending.set(threadId, waiting);
    yield* applyWhenIdle.pipe(
      Effect.catchCause(() => drop("error")),
      Effect.onInterrupt(() => drop("superseded_or_shutdown")),
      Effect.ensuring(
        Effect.sync(() => {
          if (pending.get(threadId) === waiting) pending.delete(threadId);
        }),
      ),
      FiberMap.run(workers, threadId),
    );
    return { ...configuration, ...waiting };
  });

  return Effect.fnUntraced(function* (input: Input) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const id = input.threadId ?? scope.thread?.threadId;
    if (!id) return yield* configure(input);
    return yield* locks.withLock(id, configure(input));
  });
});
