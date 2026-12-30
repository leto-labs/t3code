import {
  STAGE_MAX_COLUMNS,
  clampStageScale,
  stageRatios,
  stageTracks,
  stageViewportPending,
  STAGE_MAX_PANE_ITEMS,
  STAGE_MAX_PANES,
  StageDiagramItem,
  StageFileItem,
  type StageItem,
  type StageLayout,
  type StageLineRange,
  type StageMark,
  type StagePane,
  type StagePaneIndex,
  type StageRows,
  type StageSnapshot,
  type StageSyncInput,
  type StageViewport,
} from "@t3tools/contracts/stage";
import * as Schema from "effect/Schema";

export type StageState = Pick<
  StageSnapshot,
  | "layout"
  | "activePane"
  | "panes"
  | "selection"
  | "chatWidthPct"
  | "rows"
  | "sidebarRequest"
  | "sidebarControls"
  | "scale"
  | "rowRatios"
  | "columnRatios"
>;

export const EMPTY_STAGE: StageState = {
  layout: "chat",
  activePane: 1,
  panes: [],
  selection: null,
  chatWidthPct: null,
  rows: 1,
  scale: 1,
};

interface DraftPane {
  items: ReadonlyArray<StageItem>;
  activeItemId: string | null;
  scale?: number | undefined;
}

const draftsOf = (panes: ReadonlyArray<StagePane>): Array<DraftPane> =>
  panes.map(({ items, activeItemId, scale }) => ({ items, activeItemId, scale }));

const paneIndexOf = (position: number) => (position + 1) as StagePaneIndex;

/** Whether an item shows this file. The whole diff shows any file. */
const showsFile = (item: StageItem, path: string) =>
  item.kind === "file"
    ? item.path === path
    : item.kind === "diff" && (item.path === undefined || item.path === path);

const isFileOpen = (panes: ReadonlyArray<StagePane>, path: string) =>
  panes.some(({ items }) => items.some((item) => showsFile(item, path)));

const withoutItems = (draft: DraftPane, remove: (item: StageItem) => boolean) => {
  const active = draft.items.findIndex(({ id }) => id === draft.activeItemId);
  const items = draft.items.filter((item) => !remove(item));
  if (!items.some(({ id }) => id === draft.activeItemId)) {
    // The tab that takes the closed one's place, or the last one.
    const before = draft.items.slice(0, active).filter((item) => !remove(item)).length;
    draft.activeItemId = items[Math.min(before, items.length - 1)]?.id ?? null;
  }
  draft.items = items;
};

/** Closes empty panes, numbers the rest from 1, and drops what no longer fits them. */
const settle = (
  state: Omit<StageState, "activePane" | "panes">,
  drafts: ReadonlyArray<DraftPane>,
  focused: DraftPane | undefined,
): StageState => {
  const open = drafts.filter(({ items }) => items.length > 0);
  const panes = open.map(({ items, activeItemId, scale }, position) => ({
    paneIndex: paneIndexOf(position),
    activeItemId,
    items,
    ...(scale === undefined ? {} : { scale }),
  }));
  const kept = focused === undefined ? -1 : open.indexOf(focused);
  // A pane that closed hands the focus to the one that takes its place, or the last one.
  const before =
    focused === undefined
      ? 0
      : drafts.slice(0, drafts.indexOf(focused)).filter(({ items }) => items.length > 0).length;
  const position = kept === -1 ? Math.min(before, Math.max(0, open.length - 1)) : kept;
  return {
    layout: state.layout,
    activePane: paneIndexOf(position),
    panes,
    selection:
      state.selection !== null && isFileOpen(panes, state.selection.path) ? state.selection : null,
    chatWidthPct: state.chatWidthPct,
    rows:
      panes.length === 0
        ? 1
        : (Math.max(state.rows ?? 1, Math.ceil(panes.length / STAGE_MAX_COLUMNS)) as StageRows),
    scale: state.scale,
    columnRatios: state.columnRatios,
    rowRatios: state.rowRatios,
    sidebarRequest: state.sidebarRequest,
    sidebarControls: state.sidebarControls,
  };
};

/** Sorted from the top down, with ranges that overlap made one. */
export const mergeRanges = (
  ranges: ReadonlyArray<StageLineRange>,
): ReadonlyArray<StageLineRange> => {
  const merged: Array<StageLineRange> = [];
  for (const { startLine, endLine } of ranges.toSorted((a, b) => a.startLine - b.startLine)) {
    const last = merged.at(-1);
    if (last === undefined || startLine > last.endLine) merged.push({ startLine, endLine });
    else if (endLine > last.endLine) merged[merged.length - 1] = { ...last, endLine };
  }
  return merged;
};

/**
 * Marks from the top down. Lines that overlap become one mark, while text keeps a mark of its own:
 * two parts of a line stay two, also inside marked lines.
 */
export const mergeMarks = (marks: ReadonlyArray<StageMark>): ReadonlyArray<StageMark> => {
  const quotes = new Map(
    marks
      .filter(({ text }) => text !== undefined)
      .map((mark) => [
        `${mark.startLine}:${mark.startColumn}:${mark.endLine}:${mark.endColumn}`,
        mark,
      ]),
  );
  const lines: ReadonlyArray<StageMark> = mergeRanges(
    marks.filter(({ text }) => text === undefined),
  );
  return [...lines, ...quotes.values()].toSorted(
    (a, b) => a.startLine - b.startLine || (a.startColumn ?? 0) - (b.startColumn ?? 0),
  );
};

export const findItem = (state: StageState, id: string): StageItem | undefined =>
  state.panes.flatMap(({ items }) => items).find((item) => item.id === id);

export type StagePaneTarget = "active" | "new" | StagePaneIndex;

/**
 * Shows an item and focuses it. One that is already open is replaced where it is, or moves to the
 * pane that was asked for. Panes stay without gaps, so a number past the last pane opens the next.
 */
export const showItem = (
  state: StageState,
  item: StageItem,
  options: {
    readonly pane?: StagePaneTarget | undefined;
    readonly layout?: StageLayout | undefined;
    readonly rows?: StageRows | undefined;
  },
): StageState => {
  const drafts = draftsOf(state.panes);
  const openIn = drafts.find(({ items }) => items.some(({ id }) => id === item.id));
  const position =
    options.pane === "new"
      ? Math.min(drafts.length, STAGE_MAX_PANES - 1)
      : typeof options.pane === "number"
        ? Math.min(options.pane - 1, drafts.length)
        : options.pane === undefined && openIn !== undefined
          ? drafts.indexOf(openIn)
          : state.activePane - 1;
  const target = (drafts[position] ??= { items: [], activeItemId: null });
  if (openIn === target) {
    target.items = target.items.map((open) => (open.id === item.id ? item : open));
  } else {
    if (openIn !== undefined) withoutItems(openIn, ({ id }) => id === item.id);
    // The oldest tabs make room.
    target.items = [...target.items, item].slice(-STAGE_MAX_PANE_ITEMS);
  }
  target.activeItemId = item.id;
  return settle(
    {
      ...state,
      layout: options.layout ?? (state.layout === "chat" ? "split" : state.layout),
      rows: options.rows ?? state.rows,
    },
    drafts,
    target,
  );
};

export interface StageArrangement {
  readonly layout?: StageLayout | undefined;
  readonly activePane?: StagePaneIndex | undefined;
  /** Focuses an open item, wherever it is. */
  readonly itemId?: string | undefined;
  readonly swapPanes?: readonly [StagePaneIndex, StagePaneIndex] | undefined;
  readonly chatWidthPct?: number | undefined;
  readonly columnRatios?: readonly number[] | undefined;
  readonly rowRatios?: readonly number[] | undefined;
  readonly scale?: number | undefined;
  /** The only pane that `scale` is for. Without it, every pane gets that size. */
  readonly scalePane?: StagePaneIndex | undefined;
  readonly equalize?: boolean | undefined;
  readonly rows?: StageRows | undefined;
}

function sizing(
  state: StageState,
  change: Pick<
    StageArrangement,
    "rows" | "equalize" | "scale" | "scalePane" | "columnRatios" | "rowRatios"
  >,
) {
  const tracks = stageTracks(state.panes.length, change.rows ?? state.rows);
  const ratios = (
    count: number,
    next: readonly number[] | undefined,
    previous: readonly number[] | undefined,
  ) =>
    change.equalize
      ? stageRatios(count)
      : next?.length === count
        ? stageRatios(count, next)
        : previous;
  return {
    columnRatios: ratios(tracks.columns, change.columnRatios, state.columnRatios),
    rowRatios: ratios(tracks.rows, change.rowRatios, state.rowRatios),
    scale:
      change.scale === undefined || change.scalePane !== undefined
        ? state.scale
        : clampStageScale(change.scale),
  };
}

/** Focus stays on what was focused when panes swap. Focusing something shows a hidden Stage. */
export const arrange = (state: StageState, change: StageArrangement): StageState => {
  const { layout, activePane, itemId, swapPanes, chatWidthPct, rows, scale, scalePane } = change;
  const drafts = draftsOf(state.panes);
  let focused = drafts[state.activePane - 1];
  if (swapPanes !== undefined) {
    const [first, second] = [drafts[swapPanes[0] - 1], drafts[swapPanes[1] - 1]];
    if (first !== undefined && second !== undefined) {
      drafts[swapPanes[0] - 1] = second;
      drafts[swapPanes[1] - 1] = first;
    }
  }
  if (scale !== undefined)
    for (const [position, draft] of drafts.entries()) {
      if (scalePane === undefined) draft.scale = undefined;
      else if (position === scalePane - 1) draft.scale = clampStageScale(scale);
    }
  if (activePane !== undefined) focused = drafts[activePane - 1] ?? focused;
  const openIn = drafts.find(({ items }) => items.some(({ id }) => id === itemId));
  if (openIn !== undefined && itemId !== undefined) {
    openIn.activeItemId = itemId;
    focused = openIn;
  }
  const focuses = activePane !== undefined || openIn !== undefined;
  return settle(
    {
      ...state,
      ...sizing(state, change),
      layout: layout ?? (focuses && state.layout === "chat" ? "split" : state.layout),
      chatWidthPct: chatWidthPct ?? state.chatWidthPct,
      rows: rows ?? state.rows,
    },
    drafts,
    focused,
  );
};

const StageItemHighlight = Schema.Struct({
  highlight: StageFileItem.fields.highlight,
  highlights: StageFileItem.fields.highlights,
  dimOthers: StageFileItem.fields.dimOthers,
  highlightNodes: StageDiagramItem.fields.highlightNodes,
});
/** All that leads the eye somewhere within an item. Empty when nothing does. */
export type StageItemHighlight = typeof StageItemHighlight.Type;
const isSameHighlight = Schema.toEquivalence(StageItemHighlight);

/** A diff has the same id for every turn. */
const shownBy = (item: StageItem) =>
  item.kind === "diff" ? `${item.id} ${item.turnId ?? ""}` : item.id;

/** Whether each pane has the same tabs with the same one in front, however focused, sized or folded. */
export const showsSame = (
  left: Pick<StageState, "layout" | "panes">,
  right: Pick<StageState, "layout" | "panes">,
): boolean =>
  left.layout === right.layout &&
  left.panes.length === right.panes.length &&
  left.panes.every(({ activeItemId, items }, index) => {
    const other = right.panes[index]!;
    return (
      activeItemId === other.activeItemId &&
      items.length === other.items.length &&
      items.every((item, tab) => shownBy(item) === shownBy(other.items[tab]!))
    );
  });

/** What a snapshot does not tell of an open item, as revisions of the Stage. */
export interface StageItemHistory {
  /** When it was opened, or drawn from another source. */
  readonly openedAt: number;
  /** When its highlight was last chosen, also if that was the one it had. */
  readonly highlightedAt: number;
}

/** Follows open items through a change. `chosen` is the item whose highlight the change named. */
export const followItems = (
  known: ReadonlyMap<string, StageItemHistory>,
  before: Pick<StageState, "panes">,
  after: Pick<StageState, "panes">,
  revision: number,
  chosen: string | undefined,
): ReadonlyMap<string, StageItemHistory> => {
  const earlier = new Map(
    before.panes.flatMap(({ items }) => items.map((item) => [item.id, item])),
  );
  const [was, is] = [highlightsOf(before), highlightsOf(after)];
  return new Map(
    after.panes.flatMap(({ items }) =>
      items.map((item) => {
        const previous = earlier.get(item.id);
        const history = known.get(item.id);
        if (previous === undefined || history === undefined)
          return [item.id, { openedAt: revision, highlightedAt: revision }] as const;
        const isRedrawn =
          (item.kind === "diagram" &&
            previous.kind === "diagram" &&
            item.source !== previous.source) ||
          (item.kind === "file" &&
            previous.kind === "file" &&
            item.snippet?.source !== previous.snippet?.source);
        const isChosen =
          item.id === chosen || !isSameHighlight(was.get(item.id)!, is.get(item.id)!);
        return [
          item.id,
          {
            openedAt: isRedrawn ? revision : history.openedAt,
            highlightedAt: isChosen ? revision : history.highlightedAt,
          },
        ] as const;
      }),
    ),
  );
};

/** The highlight of each open item, by its id. */
export const highlightsOf = ({
  panes,
}: Pick<StageState, "panes">): ReadonlyMap<string, StageItemHighlight> =>
  new Map(
    panes.flatMap(({ items }) =>
      items.map((item) => {
        const { highlight, highlights, dimOthers } = item.kind === "file" ? item : {};
        const { highlightNodes } = item.kind === "diagram" ? item : {};
        return [
          item.id,
          {
            ...(highlight === undefined ? {} : { highlight }),
            ...(highlights === undefined ? {} : { highlights }),
            ...(dimOthers === undefined ? {} : { dimOthers }),
            ...(highlightNodes === undefined ? {} : { highlightNodes }),
          },
        ] as const;
      }),
    ),
  );

const highlightItem = (item: StageItem, to: StageItemHighlight): StageItem => {
  if (item.kind === "file") {
    const { highlight: _highlight, highlights: _highlights, dimOthers: _dimOthers, ...rest } = item;
    return { ...rest, ...to };
  }
  if (item.kind === "diagram") {
    const { highlightNodes: _highlightNodes, ...rest } = item;
    return { ...rest, ...to };
  }
  return item;
};

/** Gives open items other highlights where they are. Nothing opens, moves or takes the focus. */
export const highlightItems = (
  state: StageState,
  highlights: ReadonlyMap<string, StageItemHighlight>,
): StageState => ({
  ...state,
  panes: state.panes.map((pane) => ({
    ...pane,
    items: pane.items.map((item) => {
      const to = highlights.get(item.id);
      return to === undefined ? item : highlightItem(item, to);
    }),
  })),
});

/** What is beside the Stage outlives what was open on it. */
export const closeAll = ({
  chatWidthPct,
  sidebarRequest,
  sidebarControls,
  scale,
}: StageState): StageState => ({
  ...EMPTY_STAGE,
  columnRatios: undefined,
  rowRatios: undefined,
  scale,
  chatWidthPct,
  sidebarRequest,
  sidebarControls,
});

const afterClosing = (state: StageState): StageState =>
  state.panes.length === 0 ? closeAll(state) : state;

export const closePane = (state: StageState, paneIndex: StagePaneIndex): StageState => {
  const drafts = draftsOf(state.panes);
  const focused = drafts[state.activePane - 1];
  const closing = drafts[paneIndex - 1];
  if (closing !== undefined) closing.items = [];
  return afterClosing(settle(state, drafts, focused));
};

/** Closes a file and its own diff. The whole diff stays. */
export const closePath = (state: StageState, path: string): StageState => {
  const drafts = draftsOf(state.panes);
  const focused = drafts[state.activePane - 1];
  for (const draft of drafts) withoutItems(draft, (item) => "path" in item && item.path === path);
  return afterClosing(settle(state, drafts, focused));
};

type StageClientChange = Omit<
  StageSyncInput,
  "threadId" | "baseRevision" | "viewport" | "sidebarVisible" | "sidebar"
>;

/**
 * Applies what a client changed. One that did not make its change on the current revision keeps only
 * its selection, and only while that file is open, so it never undoes what the agent has shown.
 */
export const syncState = (
  state: StageState,
  input: StageClientChange,
  behind: boolean,
): StageState => {
  const next = behind ? state : withClientPanes(state, input);
  return input.selection === undefined ||
    (input.selection !== null && !isFileOpen(next.panes, input.selection.path))
    ? next
    : { ...next, selection: input.selection };
};

const withClientPanes = (state: StageState, input: StageClientChange): StageState => {
  const wanted = input.activePane ?? state.activePane;
  const panes = (input.panes ?? state.panes).toSorted(
    (left, right) => left.paneIndex - right.paneIndex,
  );
  const seen = new Set<string>();
  // A client from before panes had a scale of their own says only that the Stage's has changed.
  const keepsScales = input.scale === undefined || input.panes !== undefined;
  const drafts = panes.map(({ items, activeItemId, scale }): DraftPane => {
    const kept = items.filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    return {
      items: kept,
      activeItemId: kept.some(({ id }) => id === activeItemId)
        ? activeItemId
        : (kept[0]?.id ?? null),
      scale: keepsScales ? scale : undefined,
    };
  });
  const focused =
    drafts[
      Math.max(
        0,
        panes.findLastIndex(({ paneIndex }) => paneIndex <= wanted),
      )
    ];
  const next = settle(
    {
      ...state,
      ...sizing({ ...state, panes }, input),
      layout: input.layout ?? state.layout,
      chatWidthPct: input.chatWidthPct === undefined ? state.chatWidthPct : input.chatWidthPct,
      rows: input.rows ?? state.rows,
    },
    drafts,
    focused,
  );
  return input.layout === undefined || state.panes.length > 0 ? afterClosing(next) : next;
};

const CONTEXT_TABS = 5;
const CONTEXT_TEXT_MAX_CHARS = 160;

/** Names come from repositories and agents, so none can end the tag an adapter wraps them in. */
const inline = (text: string, keep: "start" | "end" = "start"): string => {
  const clean = text
    .replace(/[\s\p{Cc}]+/gu, " ")
    .replace(/</g, "‹")
    .replace(/>/g, "›");
  if (clean.length <= CONTEXT_TEXT_MAX_CHARS) return clean;
  return keep === "start"
    ? `${clean.slice(0, CONTEXT_TEXT_MAX_CHARS).toWellFormed()}…`
    : `…${clean.slice(-CONTEXT_TEXT_MAX_CHARS).toWellFormed()}`;
};

const describeLines = ({
  startLine,
  endLine,
}: {
  readonly startLine: number;
  readonly endLine: number;
}) => (startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`);

/** One item in a few words, for a model. */
export const describeStageItem = (item: StageItem): string => {
  switch (item.kind) {
    case "file": {
      const { highlight, highlights } = item;
      const marks = highlights ?? (highlight === undefined ? [] : [highlight]);
      const lines = [...new Set(marks.map(describeLines))];
      const label = highlight?.label === undefined ? "" : ` "${inline(highlight.label)}"`;
      const name = item.snippet
        ? `the ${inline(item.snippet.language)} snippet "${inline(item.title ?? item.path)}"`
        : inline(item.path, "end");
      return `${name}${lines.length === 0 ? "" : ` ${lines.join(", ")}${label}`}`;
    }
    case "diff":
      return item.path === undefined ? "the diff" : `the diff of ${inline(item.path, "end")}`;
    case "html":
      return `HTML page "${inline(item.title ?? item.artifactId)}"`;
    case "diagram": {
      const { title, highlightNodes = [] } = item;
      const name = title === undefined ? "a diagram" : `the diagram "${inline(title)}"`;
      return highlightNodes.length === 0
        ? name
        : `${name} with ${inline(highlightNodes.join(", "))} highlighted`;
    }
  }
};

const measuredPane = (pane: StagePane, viewport?: StageViewport | null) =>
  viewport?.panes.find(
    ({ paneIndex, itemId }) => paneIndex === pane.paneIndex && itemId === pane.activeItemId,
  );

export function showFeedback(stage: StageState, viewport: StageViewport | null) {
  const pane = stage.panes[stage.activePane - 1];
  const measured = pane && measuredPane(pane, viewport);
  if (!measured || stageViewportPending(stage, viewport)) return { viewportPending: true };
  const { visibleLines, visibleRows, visibleHighlights } = measured;
  const item = pane.items.find(({ id }) => id === measured.itemId);
  const feedback = { viewportPending: false, visibleLines, visibleRows };
  if (item?.kind !== "file" || !visibleHighlights) return feedback;
  const marks = item.highlights ?? (item.highlight ? [item.highlight] : []);
  const missingHighlights: StageLineRange[] = [];
  const partiallyVisibleHighlights: StageLineRange[] = [];
  for (const { startLine, endLine } of marks) {
    if (visibleHighlights.some((range) => range.startLine <= startLine && range.endLine >= endLine))
      continue;
    const partial = visibleHighlights.some(
      (range) => range.startLine <= endLine && range.endLine >= startLine,
    );
    (partial ? partiallyVisibleHighlights : missingHighlights).push({ startLine, endLine });
  }
  return { ...feedback, missingHighlights, partiallyVisibleHighlights };
}

/** What is open and selected, one line each, whether or not the Stage is in view. */
export const describeStage = (
  { activePane, panes, selection }: StageState,
  viewport?: StageViewport,
): ReadonlyArray<string> => [
  ...panes.map((pane) => {
    const { paneIndex, activeItemId, items } = pane;
    const lines = measuredPane(pane, viewport)?.visibleLines;
    const focused = panes.length > 1 && paneIndex === activePane ? " (focused)" : "";
    const active = items.find(({ id }) => id === activeItemId);
    const tabs = items.filter((item) => item !== active);
    const more = tabs.length > CONTEXT_TABS ? ` and ${tabs.length - CONTEXT_TABS} more` : "";
    return [
      `Pane ${paneIndex}${focused}: ${active === undefined ? "nothing" : describeStageItem(active)}`,
      ...(lines ? [`visible ${describeLines(lines)}`] : []),
      ...(tabs.length === 0
        ? []
        : [`other tabs: ${tabs.slice(0, CONTEXT_TABS).map(describeStageItem).join(", ")}${more}`]),
    ].join("; ");
  }),
  ...(selection === null
    ? []
    : [`The user selected ${inline(selection.path, "end")} ${describeLines(selection)}.`]),
];
