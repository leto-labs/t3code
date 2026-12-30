import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";
import { makeLiveVoiceModels } from "./liveVoiceModels.ts";

/** More would slow every request down, and nobody names a thread that old. */
const MAX_CHOICES = 40;

/** For an agent that gets all that was said, also the switch that has been made. */
export const switchedNote = (words: string): string =>
  `[T3 has made the switch that this request asks for, and has told the user: ${JSON.stringify(words)} Do only the rest of the request.]`;

/** One bounded line for the next prompt on this thread, even after several direct requests. */
export class VoiceActions {
  private pending: string[] = [];

  record(summary: string) {
    this.pending = [...this.pending, summary.slice(0, 100).toWellFormed()].slice(-4);
  }

  take() {
    const taken = this.pending;
    if (taken.length === 0) return undefined;
    this.pending = [];
    return {
      text: `[Since your last turn, voice commands did this. ${JSON.stringify(taken.join(" "))} Do not repeat it for the same request. If the user asks again, do it again.]`,
      giveBack: () => {
        this.pending = [...taken, ...this.pending].slice(-4);
      },
    };
  }
}

export const makeLiveVoiceRouter = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const decisions = yield* LiveVoiceDecisions.LiveVoiceDecisions;
  const models = yield* makeLiveVoiceModels;

  /**
   * The thread a call is on, and the latest ones that it can move to, in all projects. Settled ones
   * are left out: with their similar titles no thread is a sure answer.
   */
  const listThreads = Effect.fn("LiveVoiceRouter.listThreads")(
    function* (threadId: ThreadId, previousThreadId: ThreadId | undefined) {
      const [listed, known] = yield* Effect.all([
        threads.listProjectThreads({ includeSubagents: false }),
        projects.list(),
      ]);
      const titles = new Map(known.map(({ projectId, title }) => [projectId, title]));
      const seen = new Set<ProjectId>();
      const choices = listed.flatMap(({ id, projectId, settledOverride, title }) => {
        const isPrevious = id === previousThreadId;
        if (settledOverride === "settled" && id !== threadId && !isPrevious) return [];
        const isLatest = !seen.has(projectId);
        seen.add(projectId);
        return {
          threadId: id,
          title,
          project: titles.get(projectId) ?? null,
          isLatest,
          isPrevious,
        };
      });
      return {
        current: choices.find((choice) => choice.threadId === threadId),
        threads: choices
          .filter((choice) => choice.threadId !== threadId)
          .filter(
            ({ isLatest, isPrevious }, index) => isLatest || isPrevious || index < MAX_CHOICES,
          ),
      };
    },
    Effect.orElseSucceed(() => ({ current: undefined, threads: [] })),
  );

  return {
    /** Whether the call itself can do what the user says. Null leaves it to the thread's agent. */
    route: (input: {
      readonly threadId: ThreadId;
      readonly previousThreadId: ThreadId | undefined;
      readonly request: string;
      readonly timeoutMs?: number;
      readonly resume?: Effect.Effect<boolean> | undefined;
    }) =>
      decisions.decide({
        threadId: input.threadId,
        request: input.request,
        timeoutMs: input.timeoutMs,
        choices: Effect.all(
          [listThreads(input.threadId, input.previousThreadId), models.list(input.threadId)],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([listed, all]) => ({
            ...listed,
            models: all.slice(0, MAX_CHOICES),
            resume: input.resume,
          })),
        ),
      }),
    applyModel: models.apply,
  };
});
