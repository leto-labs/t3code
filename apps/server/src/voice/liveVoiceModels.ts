import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { liveVoiceMessageId, type LiveVoiceModelPick } from "@t3tools/contracts/liveVoice";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import {
  isProviderAvailable,
  isProviderSnapshotPickerReady,
  resolveProvidersForCwd,
} from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import {
  draftModelPickMatchesThread,
  formatModelSlugName,
  modelSelectionCommandType,
} from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { selectionChangedSince } from "./liveVoiceSelection.ts";

/** Lost calls that a client can still come back for. */
const KEPT_CALLS = 128;

interface ThreadPick extends LiveVoiceModelPick {
  readonly previous: ModelSelection;
  /** The thread's last event by then. A selection made in the thread since wins. */
  readonly after: number;
}

/** The coding agent that settings choose for calls, given to each thread that a call asks something. */
export const makeLiveVoiceModels = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const random = yield* SecureRandom.SecureRandom;

  const readChosen = (projectId: ProjectId) =>
    settings.getSettings.pipe(
      Effect.map(
        (saved) => resolveProjectSettings(saved, projectId).settings.liveVoiceAgentModelSelection,
      ),
    );

  /** What keeps a thread from running on a model, if anything. */
  const findProblem = Effect.fn("LiveVoiceModels.findProblem")(function* (
    thread: OrchestrationV2AppThread,
    { instanceId, model: slug }: ModelSelection,
  ) {
    const project = yield* projects.get(thread.projectId);
    const saved = yield* settings.getSettings;
    const { managedPolicy } = settings;
    const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const provider = resolveProvidersForCwd(yield* registry.getProviders, cwd).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    const model = provider?.models.find((candidate) => candidate.slug === slug);
    if (
      provider === undefined ||
      model === undefined ||
      !provider.enabled ||
      !provider.installed ||
      !isProviderAvailable(provider) ||
      !isProviderSnapshotPickerReady(provider) ||
      !resolveReportedProviderEnabled(saved, thread.projectId, provider) ||
      (managedPolicy !== undefined && !isManagedDriverAllowed(managedPolicy, provider.driver)) ||
      provider.subProviders?.some(
        ({ name, unavailableReason }) =>
          name === model.subProvider && unavailableReason !== undefined,
      )
    )
      return "isn't available for this thread";
    const { supportedRuntimeModes } = provider;
    const limits =
      cwd === undefined ? [] : yield* registry.runtimeModeLimits({ instanceId, scanCwd: cwd });
    return (supportedRuntimeModes?.length && !supportedRuntimeModes.includes(thread.runtimeMode)) ||
      limits.some(({ mode }) => mode === thread.runtimeMode) ||
      isRuntimeModeAbove(thread.runtimeMode, managedPolicy?.limits?.maxRuntimeMode)
      ? "can't run with this thread's permissions"
      : undefined;
  });

  /** Saves the pick in the thread, or returns nothing if a run has just begun there. */
  const save = Effect.fn("LiveVoiceModels.save")(
    function* (
      { id: threadId, modelSelection: previous, providerInstanceId }: OrchestrationV2AppThread,
      selection: ModelSelection,
    ) {
      // Named like a spoken send, which is no selection that supersedes what the user picks.
      const commandId = CommandId.make(liveVoiceMessageId(yield* random.uuidV4(), 0));
      const { sequence } = yield* threads.dispatch({
        type: modelSelectionCommandType(providerInstanceId, selection),
        threadId,
        commandId,
        modelSelection: selection,
      });
      return { commandId, selection, previous, after: sequence } satisfies ThreadPick;
    },
    (effect) =>
      effect.pipe(
        Effect.catchTags({ OrchestratorProviderSelectionBusyError: () => Effect.undefined }),
        Effect.orElseSucceed(() => "could not be selected"),
      ),
  );

  const notify = Effect.fn("LiveVoiceModels.notify")(
    function* (threadId: ThreadId, text: string) {
      const id = yield* random.uuidV4();
      yield* threads.dispatch({
        type: "voice.transcript.append",
        commandId: CommandId.make(`live-voice:model:${id}`),
        threadId,
        messageId: liveVoiceMessageId(id, 0),
        role: "assistant",
        text,
      });
    },
    (effect) => Effect.ignore(effect, { log: "Warn" }),
  );

  /** `since` is the environment's last event before the call. */
  const makeCall = (since: number, rejoined: ReadonlyArray<ThreadId>) => {
    /** Held while a thread gets the model, so that what the user picks meanwhile comes after it. */
    const giving = Semaphore.makeUnsafe(1);
    /** Null where the thread's own model counts. Without an entry, the thread can still get the pick. */
    const picks = new Map<ThreadId, ThreadPick | null>(rejoined.map((id) => [id, null]));
    return {
      /**
       * Has an idle thread run on the chosen model, as if it was picked in the composer, and returns
       * the pick for that. Once per call, and never over what the user picked there during the call.
       * A request to a thread at work joins the turn there, on that turn's model, and does not wait.
       */
      give: Effect.fn("LiveVoiceModels.give")(
        function* (threadId: ThreadId) {
          if (picks.has(threadId)) return undefined;
          const { runs, thread } = yield* threads.getThreadRecords(threadId, ["runs"], {
            runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
          });
          if (runs.length > 0) return undefined;
          picks.set(threadId, null);
          const selection = yield* readChosen(thread.projectId);
          if (selection === null) return undefined;
          const problem = yield* findProblem(thread, selection);
          if ((yield* selectionChangedSince(threads, threadId, since)).changed) return undefined;
          const pick = problem ?? (yield* save(thread, selection));
          if (pick === undefined) {
            picks.delete(threadId);
            return undefined;
          }
          if (typeof pick === "string") {
            const name = formatModelSlugName(selection.model);
            yield* notify(
              threadId,
              `${name} is set for calls but ${pick}. The thread's own model answers.`,
            );
            return undefined;
          }
          picks.set(threadId, pick);
          return { commandId: pick.commandId, selection } satisfies LiveVoiceModelPick;
        },
        (effect) => giving.withPermit(Effect.orElseSucceed(effect, () => undefined)),
      ),
      /**
       * Takes what a composer shows. `last` is what it showed before. While the call does not know
       * that, anything but the thread's own model is a pick that no message has saved yet.
       */
      configure: Effect.fn("LiveVoiceModels.configure")(
        function* (threadId: ThreadId, shown: ModelSelection, last?: ModelSelection) {
          const pick = picks.get(threadId);
          if (pick === null) return;
          const before =
            last ??
            pick?.previous ??
            (yield* threads.getThreadRecords(threadId, [])).thread.modelSelection;
          const known = pick === undefined ? [before] : [before, pick.selection];
          if (!known.some((selection) => draftModelPickMatchesThread(shown, selection)))
            picks.set(threadId, null);
        },
        (effect) => giving.withPermit(Effect.ignore(effect)),
      ),
      /** What the next request to a thread runs on, if that is the chosen model. */
      next: (threadId: ThreadId): Effect.Effect<ModelSelection | undefined> =>
        picks.has(threadId)
          ? Effect.succeed(picks.get(threadId)?.selection)
          : threads.getThreadRecords(threadId, []).pipe(
              Effect.flatMap(({ thread }) => readChosen(thread.projectId)),
              Effect.map((selection) => selection ?? undefined),
              Effect.orElseSucceed(() => undefined),
            ),
      /** What a request to a thread runs on while the pick for it counts. */
      selectionFor: Effect.fn("LiveVoiceModels.selectionFor")(function* (threadId: ThreadId) {
        const pick = picks.get(threadId);
        if (!pick) return undefined;
        const { changed } = yield* selectionChangedSince(threads, threadId, pick.after);
        if (!changed) return pick.selection;
        picks.set(threadId, null);
        return undefined;
      }),
    };
  };

  const calls = new Map<string, ReturnType<typeof makeCall>>();
  return {
    /** A call that goes on with a lost one also goes on with what that one was given. */
    forCall: Effect.fn("LiveVoiceModels.forCall")(function* (input: {
      readonly callId: string;
      readonly rejoinOf: string | undefined;
      readonly threadId: ThreadId;
      /** What the composer shows. */
      readonly shown: ModelSelection | undefined;
    }) {
      const { callId, rejoinOf, shown, threadId } = input;
      const lost = rejoinOf === undefined ? undefined : calls.get(rejoinOf);
      // Without the sequence, every pick counts as made by the user during the call.
      const since = yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      const call = lost ?? makeCall(since, rejoinOf === undefined ? [] : [threadId]);
      if (lost !== undefined && shown !== undefined) yield* lost.configure(threadId, shown);
      calls.set(callId, call);
      if (calls.size > KEPT_CALLS) calls.delete(calls.keys().next().value!);
      return call;
    }),
  };
});

export type LiveVoiceCallModel = Effect.Success<
  ReturnType<Effect.Success<typeof makeLiveVoiceModels>["forCall"]>
>;
