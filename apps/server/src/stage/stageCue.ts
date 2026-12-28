import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StageCueShow, StageCueStep } from "@t3tools/contracts/liveVoice";
import type { StageSnapshot } from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";

import type * as StageService from "./StageService.ts";

/** What an agent asked to show, or what its request lacks. */
export function stageShowInput({
  kind,
  path,
  turnId,
  artifactId,
  source,
  highlightNodes,
  sketch,
  title,
  pane,
  layout,
  rows,
  ...lines
}: StageCueShow): StageService.StageShowInput | string {
  const where = { pane, layout, rows };
  switch (kind) {
    case "file":
      return path === undefined
        ? "A file needs a `path`."
        : { kind, path, title, ...lines, ...where };
    case "diff":
      return { kind, path, turnId, ...where };
    case "html":
      return artifactId === undefined
        ? "An html page needs the `artifactId` html_render returned."
        : { kind, artifactId, title, ...where };
    case "diagram":
      return { kind, source, title, highlightNodes, sketch, ...where };
  }
}

/** How far a step has got on the Stage, so that going on with it repeats nothing. */
export interface StageProgress {
  /** Its changes that have been made, in their order. */
  done: number;
}

/**
 * Makes the changes of a step that `progress` lacks, unless the user arranges the Stage after
 * `since`: then it is theirs. Reading files for a change can take time, so each is made only on the
 * revision it was prepared for. None is made twice, not even to bring back what the step has shown: that
 * could push out what the user has opened since.
 */
export const applyStageStep = Effect.fn("stageCue.applyStageStep")(function* (
  stage: StageService.StageService["Service"],
  threadId: ThreadId,
  { close, focus, layout, show }: StageCueStep,
  progress: StageProgress,
  since: number,
): Effect.fn.Return<"applied" | "taken", StageService.StageError> {
  type Guard = Pick<StageService.StageShowInput, "expectedRevision" | "onCommit">;
  const input = show && stageShowInput(show);
  const changes: Array<(guard: Guard) => Effect.Effect<StageSnapshot, StageService.StageError>> =
    [];
  if (close !== undefined)
    changes.push((guard) =>
      stage.close(
        threadId,
        close.pane === undefined ? { all: true, ...guard } : { paneIndex: close.pane, ...guard },
      ),
    );
  // The contract refuses a request that lacks something.
  if (typeof input === "object")
    changes.push((guard) => stage.show(threadId, { ...input, ...guard }));
  if (layout !== undefined || focus !== undefined)
    changes.push((guard) =>
      stage.setLayout(threadId, { ...layout, activePane: focus?.pane, ...guard }),
    );

  while (progress.done < changes.length) {
    // Read before the user's last change, so one made in between shows up in either.
    const { revision } = yield* stage.get(threadId);
    if ((yield* stage.userRevision(threadId)) > since) return "taken";
    yield* changes[progress.done]!({
      expectedRevision: revision,
      onCommit: () => {
        progress.done += 1;
      },
    }).pipe(Effect.catchTags({ StageChangedError: () => Effect.void }));
  }
  return "applied";
});
