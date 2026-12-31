import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StageCueShow, StageCueStep } from "@t3tools/contracts/liveVoice";
import type { StageSnapshot } from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";

import type * as StageService from "./StageService.ts";
import { highlightsOf, type StageItemHighlight, type StageItemHistory } from "./stageState.ts";

/** What an agent asked to show, or what its request lacks. */
export function stageShowInput({
  kind,
  path,
  turnId,
  artifactId,
  source,
  language,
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
    case "snippet":
      return source === undefined || title === undefined || language === undefined
        ? "A snippet needs `source`, `language` and `title`."
        : {
            kind: "file",
            path: `.t3-snippets/code-${encodeURIComponent(title.toWellFormed())}`,
            title,
            snippet: { source, language },
            ...lines,
            ...where,
          };
    case "diff":
      return { kind, path, turnId, ...where };
    case "html":
      return artifactId === undefined
        ? "An html page needs the `artifactId` html_render returned."
        : { kind, artifactId, title, ...where };
    case "diagram":
      return { kind, source: source?.trim(), title, highlightNodes, sketch, ...where };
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
  /** The item it showed or focused last, which a change without a target is about. */
  focused?: string | undefined;
  readonly items: Map<string, StageItemHistory & { readonly own: StageItemHighlight }>;
}

export const focusedItemOf = ({ activePane, panes }: StageSnapshot): string | undefined =>
  panes[activePane - 1]?.activeItemId ?? undefined;

export const noHighlights = (): StageCueHighlights => ({ isShown: true, items: new Map() });

/** Finds what a change has highlighted, also if that was the highlight it had. */
const noteHighlights = (
  { items }: StageCueHighlights,
  before: StageSnapshot,
  after: StageSnapshot,
  history: ReadonlyMap<string, StageItemHistory>,
) => {
  for (const [id, own] of highlightsOf(after)) {
    const item = history.get(id)!;
    if (item.highlightedAt > before.revision && Object.keys(own).length > 0)
      items.set(id, { own, ...item });
  }
};

/**
 * Clears what a presentation has highlighted, or shows it again for as long as the presentation goes on,
 * in place of what is highlighted by then. What was there before doesn't come back: the talk has moved
 * on since, and it would look like the next thing to look at. What someone else has highlighted, opened or drawn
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
    for (const [id, item] of items) {
      const now = history.get(id);
      const isTheirs = isShown
        ? now?.openedAt !== item.openedAt
        : now?.highlightedAt !== item.highlightedAt;
      if (isTheirs) items.delete(id);
    }
    yield* stage
      .highlight(
        threadId,
        new Map(Array.from(items, ([id, { own }]) => [id, isShown ? own : {}])),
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

/** Window controls can be refused or retried without repeating the shared arrangement. */
export function splitStageLayout({
  detailsVisible,
  composerVisible,
  captions,
  ...arrangement
}: Parameters<StageService.StageService["Service"]["setLayout"]>[1]) {
  const controls = { detailsVisible, composerVisible, captions };
  const specified = (value: unknown) => value !== undefined;
  return {
    arrangement: Object.values(arrangement).some(specified) ? arrangement : undefined,
    controls: Object.values(controls).some(specified) ? controls : undefined,
  };
}

/**
 * Makes the changes of a step that `progress` lacks, unless the user changes what the Stage shows after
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
  const changes: Array<(guard: Guard) => Effect.Effect<unknown, StageService.StageError>> = [];
  if (close !== undefined)
    changes.push((guard) =>
      stage
        .close(
          threadId,
          close.pane === undefined ? { all: true, ...guard } : { paneIndex: close.pane, ...guard },
        )
        .pipe(
          // It is gone already, which is all that was wanted.
          Effect.catchTags({
            StageTargetError: () =>
              Effect.sync(() => {
                progress.done += 1;
              }),
          }),
        ),
    );
  const focusing = ({ expectedRevision, onCommit }: Guard): Guard => ({
    expectedRevision,
    onCommit: (after, history) => {
      onCommit?.(after, history);
      highlights.focused = focusedItemOf(after);
    },
  });
  for (const input of [show ?? []].flat().map(stageShowInput))
    // The contract refuses a request that lacks something.
    if (typeof input === "object")
      changes.push((guard) =>
        stage.show(threadId, {
          ...input,
          ...focusing(guard),
          focusedItemId: highlights.focused,
        }),
      );
  if (layout !== undefined || focus !== undefined) {
    const { pane, ...settings } = layout ?? {};
    const activePane = focus?.pane ?? pane;
    const { arrangement, controls } = splitStageLayout({
      ...settings,
      scalePane: pane,
      activePane,
    });
    if (arrangement)
      changes.push((guard) =>
        stage.setLayout(threadId, {
          ...arrangement,
          ...(activePane === undefined ? guard : focusing(guard)),
        }),
      );
    if (controls) changes.push((guard) => stage.setLayout(threadId, { ...controls, ...guard }));
  }

  while (progress.done < changes.length) {
    // Read before the user's last change, so one made in between shows up in either.
    const before = yield* stage.get(threadId);
    if ((yield* stage.userRevision(threadId)) > since) return "taken";
    yield* changes[progress.done]!({
      expectedRevision: before.revision,
      onCommit: (after, history) => {
        progress.done += 1;
        noteHighlights(highlights, before, after, history);
      },
    }).pipe(Effect.catchTags({ StageChangedError: () => Effect.void }));
  }
  return "applied";
});
