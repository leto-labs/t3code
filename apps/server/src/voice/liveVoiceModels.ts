import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import {
  isProviderAvailable,
  isProviderSnapshotPickerReady,
  resolveProvidersForCwd,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import { readAutoPools, resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import {
  createModelSelection,
  modelSelectionCommandType,
  selectableProviderOptionChoices,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { SpokenModelPick } from "./liveVoiceSelection.ts";

interface ModelOption extends ProviderOptionSelection {
  readonly kind: "speed" | "effort";
  readonly label: string;
}

export interface ModelChoice {
  readonly instanceId: ProviderInstanceId;
  readonly slug: string;
  readonly name: string;
  readonly provider: string;
  readonly options: ReadonlyArray<ModelOption>;
}

/** A model from the list, with the labels of the speed and effort that the user named. */
export interface SpokenModel extends Pick<ModelChoice, "instanceId" | "slug"> {
  readonly speed?: string | undefined;
  readonly effort?: string | undefined;
}

interface ModelSwitch {
  /** What to say, also when it was not possible. */
  readonly words: string;
  readonly pick?: SpokenModelPick;
}

const modelOptions = (model: ServerProviderModel) =>
  (model.capabilities?.optionDescriptors ?? []).flatMap<ModelOption>((option) => {
    const { id } = option;
    if (option.role === "mode") return [];
    if (option.type === "boolean")
      return id === "fastMode"
        ? [
            { id, value: false, kind: "speed", label: "standard" },
            { id, value: true, kind: "speed", label: "fast" },
          ]
        : [];
    const kind =
      id === "serviceTier"
        ? "speed"
        : option.role === "reasoning" ||
            /^(?:reasoning_?effort|effort(?:level)?|thinkinglevel)$/iu.test(id)
          ? "effort"
          : undefined;
    return kind === undefined
      ? []
      : selectableProviderOptionChoices(option).map((choice) => ({
          id,
          value: choice.id,
          kind,
          label: choice.label.toLowerCase(),
        }));
  });

export const makeLiveVoiceModels = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const read = Effect.fn("LiveVoiceModels.read")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    const project = yield* projects.get(thread.projectId);
    const saved = yield* settings.getSettings;
    const { managedPolicy } = settings;
    const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const pooled = new Set(
      readAutoPools(saved.providerInstances).flatMap(({ memberIds }) => memberIds),
    );
    const models = resolveProvidersForCwd(yield* registry.getProviders, cwd)
      .filter(
        (provider) =>
          provider.enabled &&
          provider.installed &&
          isProviderAvailable(provider) &&
          isProviderSnapshotPickerReady(provider) &&
          resolveReportedProviderEnabled(saved, thread.projectId, provider) &&
          (managedPolicy === undefined || isManagedDriverAllowed(managedPolicy, provider.driver)) &&
          !pooled.has(provider.instanceId),
      )
      .flatMap((provider) => {
        const hidden = saved.providerModelPreferences?.[provider.instanceId]?.hiddenModels ?? [];
        const unavailable = (provider.subProviders ?? []).flatMap(({ name, unavailableReason }) =>
          unavailableReason === undefined ? [] : [name],
        );
        return provider.models
          .filter(
            // Seven versions of Opus leave the fast model unsure which one "Opus" is.
            ({ isCustom, isLegacy, slug, subProvider }) =>
              (isCustom || !(isLegacy || hidden.includes(slug))) &&
              (subProvider === undefined || !unavailable.includes(subProvider)),
          )
          .map((model) => ({ provider, model }));
      });
    return { thread, cwd, models };
  });

  const find = Effect.fn("LiveVoiceModels.find")(function* (
    threadId: ThreadId,
    { instanceId, slug }: Pick<SpokenModel, "instanceId" | "slug">,
  ) {
    const { cwd, models, thread } = yield* read(threadId);
    const found = models.find(
      ({ model, provider }) => provider.instanceId === instanceId && model.slug === slug,
    );
    if (found === undefined) return "That model isn't available for this thread.";
    const { supportedRuntimeModes } = found.provider;
    const limits =
      cwd === undefined ? [] : yield* registry.runtimeModeLimits({ instanceId, scanCwd: cwd });
    if (
      (supportedRuntimeModes?.length && !supportedRuntimeModes.includes(thread.runtimeMode)) ||
      limits.some(({ mode }) => mode === thread.runtimeMode) ||
      isRuntimeModeAbove(thread.runtimeMode, settings.managedPolicy?.limits?.maxRuntimeMode)
    )
      return "That model can't run with this thread's permissions.";
    const isShared = models.filter(({ model }) => model.name === found.model.name).length > 1;
    return {
      model: found.model,
      options: modelOptions(found.model),
      label: isShared
        ? `${found.model.name} on ${found.provider.displayName ?? instanceId}`
        : found.model.name,
    };
  });

  /** What keeps a pick from being used by now, if anything. */
  const check = (threadId: ThreadId, { instanceId, model: slug, options }: ModelSelection) =>
    find(threadId, { instanceId, slug }).pipe(
      Effect.map((found) =>
        typeof found === "string"
          ? found
          : options?.every(({ id, value }) =>
                found.options.some((offered) => offered.id === id && offered.value === value),
              ) === false
            ? "That model's options changed. Please ask again."
            : undefined,
      ),
      Effect.orElseSucceed(() => cannotSwitch.words),
    );

  const cannotSwitch: ModelSwitch = { words: "I couldn't switch models. You can try again." };
  /** Has the thread's next turn run on a model, unless the call has left by then. */
  const apply: (
    threadId: ThreadId,
    spoken: SpokenModel,
    commandId: CommandId,
    isCurrent: () => boolean,
  ) => Effect.Effect<ModelSwitch> = Effect.fn("LiveVoiceModels.apply")(
    function* (threadId, spoken, commandId, isCurrent) {
      const found = yield* find(threadId, spoken);
      if (typeof found === "string") return { words: found };
      const { label, model } = found;
      const named = (["speed", "effort"] as const).flatMap((kind) => {
        const wanted = spoken[kind];
        return wanted === undefined
          ? []
          : [{ wanted, option: found.options.find((o) => o.kind === kind && o.label === wanted) }];
      });
      const options = named.flatMap(({ option }) =>
        option === undefined ? [] : [{ id: option.id, value: option.value }],
      );
      const selection = createModelSelection(
        spoken.instanceId,
        model.slug,
        model.capabilities ? withImplicitFastModeDefault(model.capabilities, options) : options,
      );
      const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
      });
      if (!isCurrent()) return cannotSwitch;
      const after = yield* threads.getThreadEventSequence(threadId);
      const saved =
        runs.length === 0
          ? yield* threads
              .dispatch({
                type: modelSelectionCommandType(thread.providerInstanceId, selection),
                threadId,
                commandId,
                modelSelection: selection,
              })
              .pipe(
                Effect.catchTags({
                  OrchestratorProviderSelectionBusyError: () => Effect.undefined,
                }),
              )
          : undefined;
      const taken = named.flatMap(({ option }) => option?.label ?? []);
      const missing = named.flatMap(({ option, wanted }) => (option === undefined ? wanted : []));
      return {
        words: `Now on ${[label, ...taken].join(", ")}.${missing.length > 0 ? ` ${missing.join(" and ")} unavailable.` : ""}`,
        pick: {
          commandId,
          selection,
          after: saved?.sequence ?? after,
          previous: thread.modelSelection,
          check: check(threadId, selection),
        },
      };
    },
    Effect.orElseSucceed(() => cannotSwitch),
  );

  return {
    /** The models that can be picked for a thread, from pools rather than from their members. */
    list: (threadId: ThreadId): Effect.Effect<ReadonlyArray<ModelChoice>> =>
      read(threadId).pipe(
        Effect.map(({ models }) =>
          models.map(({ model, provider }) => ({
            instanceId: provider.instanceId,
            slug: model.slug,
            name: model.name,
            provider: provider.displayName ?? provider.instanceId,
            options: modelOptions(model),
          })),
        ),
        Effect.orElseSucceed(() => []),
      ),
    apply,
  };
});
