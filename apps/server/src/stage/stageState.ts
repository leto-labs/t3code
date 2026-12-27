import {
  STAGE_MAX_COLUMNS,
  STAGE_MAX_PANE_ITEMS,
  STAGE_MAX_PANES,
  type StageItem,
  type StageLayout,
  type StageLineRange,
  type StagePane,
  type StagePaneIndex,
  type StageRows,
  type StageSnapshot,
  type StageSyncInput,
} from "@t3tools/contracts/stage";

export type StageState = Pick<
  StageSnapshot,
  "layout" | "activePane" | "panes" | "selection" | "chatWidthPct" | "rows" | "sidebarVisible"
>;

export const EMPTY_STAGE: StageState = {
  layout: "chat",
  activePane: 1,
  panes: [],
  selection: null,
  chatWidthPct: null,
  rows: 1,
  sidebarVisible: null,
};

interface DraftPane {
  items: ReadonlyArray<StageItem>;
  activeItemId: string | null;
}

const draftsOf = (panes: ReadonlyArray<StagePane>): Array<DraftPane> =>
  panes.map(({ items, activeItemId }) => ({ items, activeItemId }));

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
  const panes = open.map(({ items, activeItemId }, position) => ({
    paneIndex: paneIndexOf(position),
    activeItemId,
    items,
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
    rows: panes.length > STAGE_MAX_COLUMNS ? 2 : state.rows,
    sidebarVisible: state.sidebarVisible,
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
  readonly rows?: StageRows | undefined;
  readonly sidebarVisible?: boolean | undefined;
}

/** Focus stays on what was focused when panes swap. Focusing something shows a hidden Stage. */
export const arrange = (
  state: StageState,
  { layout, activePane, itemId, swapPanes, chatWidthPct, rows, sidebarVisible }: StageArrangement,
): StageState => {
  const drafts = draftsOf(state.panes);
  let focused = drafts[state.activePane - 1];
  if (swapPanes !== undefined) {
    const [first, second] = [drafts[swapPanes[0] - 1], drafts[swapPanes[1] - 1]];
    if (first !== undefined && second !== undefined) {
      drafts[swapPanes[0] - 1] = second;
      drafts[swapPanes[1] - 1] = first;
    }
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
      layout: layout ?? (focuses && state.layout === "chat" ? "split" : state.layout),
      chatWidthPct: chatWidthPct ?? state.chatWidthPct,
      rows: rows ?? state.rows,
      sidebarVisible: sidebarVisible ?? state.sidebarVisible,
    },
    drafts,
    focused,
  );
};

/** What is beside the Stage outlives what was open on it. */
export const closeAll = ({ chatWidthPct, sidebarVisible }: StageState): StageState => ({
  ...EMPTY_STAGE,
  chatWidthPct,
  sidebarVisible,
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
  for (const draft of drafts)
    withoutItems(draft, (item) => item.kind !== "html" && item.path === path);
  return afterClosing(settle(state, drafts, focused));
};

type StageClientChange = Omit<StageSyncInput, "threadId" | "baseRevision" | "viewport">;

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
  const drafts = panes.map(({ items, activeItemId }): DraftPane => {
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
      layout: input.layout ?? state.layout,
      chatWidthPct: input.chatWidthPct === undefined ? state.chatWidthPct : input.chatWidthPct,
      rows: input.rows ?? state.rows,
      sidebarVisible:
        input.sidebarVisible === undefined ? state.sidebarVisible : input.sidebarVisible,
    },
    drafts,
    focused,
  );
  return input.layout === undefined ? afterClosing(next) : next;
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
const describeStageItem = (item: StageItem): string => {
  switch (item.kind) {
    case "file": {
      const { highlight, highlights } = item;
      const lines = (highlights ?? (highlight === undefined ? [] : [highlight])).map(describeLines);
      const label = highlight?.label === undefined ? "" : ` "${inline(highlight.label)}"`;
      return `${inline(item.path, "end")}${lines.length === 0 ? "" : ` ${lines.join(", ")}${label}`}`;
    }
    case "diff":
      return item.path === undefined ? "the diff" : `the diff of ${inline(item.path, "end")}`;
    case "html":
      return `HTML page "${inline(item.title ?? item.artifactId)}"`;
  }
};

/** What is open and selected, one line each, whether or not the Stage is in view. */
export const describeStage = ({
  activePane,
  panes,
  selection,
}: StageState): ReadonlyArray<string> => [
  ...panes.map(({ paneIndex, activeItemId, items }) => {
    const focused = panes.length > 1 && paneIndex === activePane ? " (focused)" : "";
    const active = items.find(({ id }) => id === activeItemId);
    const tabs = items.filter((item) => item !== active);
    const more = tabs.length > CONTEXT_TABS ? ` and ${tabs.length - CONTEXT_TABS} more` : "";
    return [
      `Pane ${paneIndex}${focused}: ${active === undefined ? "nothing" : describeStageItem(active)}`,
      ...(tabs.length === 0
        ? []
        : [`other tabs: ${tabs.slice(0, CONTEXT_TABS).map(describeStageItem).join(", ")}${more}`]),
    ].join("; ");
  }),
  ...(selection === null
    ? []
    : [`The user selected ${inline(selection.path, "end")} ${describeLines(selection)}.`]),
];
