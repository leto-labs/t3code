import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StageCueShow, StageCueStep } from "@t3tools/contracts/liveVoice";
import type { StageSnapshot } from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";

import type * as StageService from "./StageService.ts";
import {
  highlightsOf,
  isSameHighlight,
  type StageItemHighlight,
  type StageItemHistory,
} from "./stageState.ts";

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

/** What a presentation highlights, by item. It is there only while the presentation goes on. */
export interface StageCueHighlights {
  isShown: boolean;
  readonly items: Map<
    string,
    StageItemHistory & { readonly own: StageItemHighlight; readonly before: StageItemHighlight }
  >;
}

export const noHighlights = (): StageCueHighlights => ({ isShown: true, items: new Map() });

/** Finds what a change has highlighted, and what of others it took the place of. */
const noteHighlights = (
  { items }: StageCueHighlights,
  before: StageSnapshot,
  historyBefore: ReadonlyMap<string, StageItemHistory>,
  after: StageSnapshot,
  history: ReadonlyMap<string, StageItemHistory>,
) => {
  const earlier = highlightsOf(before);
  for (const [id, own] of highlightsOf(after)) {
    const previous = earlier.get(id) ?? {};
    if (isSameHighlight(previous, own)) continue;
    const known = items.get(id);
    const isOwn =
      known !== undefined && known.highlightedAt === historyBefore.get(id)?.highlightedAt;
    items.set(id, { own, before: isOwn ? known.before : previous, ...history.get(id)! });
  }
};

/**
 * Takes back what a presentation has highlighted, or shows it again for as long as the presentation
 * goes on, in place of what is highlighted by then. What someone else has highlighted, opened or drawn
 * anew since is theirs, also if it looks the same.
 */
export const showCueHighlights = Effect.fn("stageCue.showCueHighlights")(function* (
  stage: StageService.StageService["Service"],
  threadId: ThreadId,
  highlights: StageCueHighlights,
  isShown: boolean,
): Effect.fn.Return<void, StageService.StageError> {
  const { items } = highlights;
  while (highlights.isShown !== isShown) {
    const snapshot = yield* stage.get(threadId);
    const history = yield* stage.history(threadId);
    const open = highlightsOf(snapshot);
    for (const [id, item] of items) {
      const now = history.get(id);
      const isTheirs = isShown
        ? now?.openedAt !== item.openedAt
        : now?.highlightedAt !== item.highlightedAt;
      if (isTheirs) items.delete(id);
      else if (isShown) items.set(id, { ...item, before: open.get(id) ?? {} });
    }
    yield* stage
      .highlight(
        threadId,
        new Map(Array.from(items, ([id, { before, own }]) => [id, isShown ? own : before])),
        {
          expectedRevision: snapshot.revision,
          onCommit: (_stage, history) => {
            highlights.isShown = isShown;
            for (const [id, item] of items) items.set(id, { ...item, ...history.get(id) });
          },
        },
      )
      .pipe(Effect.catchTags({ StageChangedError: () => Effect.void }));
  }
});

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
  highlights: StageCueHighlights,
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
    const before = yield* stage.get(threadId);
    const historyBefore = yield* stage.history(threadId);
    if ((yield* stage.userRevision(threadId)) > since) return "taken";
    yield* changes[progress.done]!({
      expectedRevision: before.revision,
      onCommit: (after, history) => {
        progress.done += 1;
        noteHighlights(highlights, before, historyBefore, after, history);
      },
    }).pipe(Effect.catchTags({ StageChangedError: () => Effect.void }));
  }
  return "applied";
});
