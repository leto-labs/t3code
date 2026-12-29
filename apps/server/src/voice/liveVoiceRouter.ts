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

export const makeLiveVoiceRouter = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const decisions = yield* LiveVoiceDecisions.LiveVoiceDecisions;
  const models = yield* makeLiveVoiceModels;

  /** The latest threads that a call can move to, in all projects. */
  const listThreads = Effect.fn("LiveVoiceRouter.listThreads")(
    function* (threadId: ThreadId, previousThreadId: ThreadId | undefined) {
      const [listed, known] = yield* Effect.all([
        threads.listProjectThreads({ includeSubagents: false }),
        projects.list(),
      ]);
      const titles = new Map(known.map(({ projectId, title }) => [projectId, title]));
      const seen = new Set<ProjectId>();
      const choices = listed.flatMap(({ id, projectId, title }) => {
        if (id === threadId) return [];
        const isLatest = !seen.has(projectId);
        seen.add(projectId);
        const project = titles.get(projectId) ?? null;
        return { threadId: id, title, project, isLatest, isPrevious: id === previousThreadId };
      });
      return choices.filter(({ isPrevious }, index) => isPrevious || index < MAX_CHOICES);
    },
    Effect.orElseSucceed(() => []),
  );

  return {
    /** Whether the call itself can do what the user says. Null leaves it to the thread's agent. */
    route: (input: {
      readonly threadId: ThreadId;
      readonly previousThreadId: ThreadId | undefined;
      readonly request: string;
      readonly timeoutMs?: number;
    }) =>
      decisions.decide({
        threadId: input.threadId,
        request: input.request,
        timeoutMs: input.timeoutMs,
        choices: Effect.all(
          {
            threads: listThreads(input.threadId, input.previousThreadId),
            models: Effect.map(models.list(input.threadId), (all) => all.slice(0, MAX_CHOICES)),
          },
          { concurrency: 2 },
        ),
      }),
    applyModel: models.apply,
  };
});
