import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceThread } from "@t3tools/contracts/liveVoice";
import {
  STAGE_MAX_PANES,
  stageRatios,
  stageScale,
  stageTracks,
  stepStageScale,
  type StageItem,
  type StageLineRange,
  type StagePane,
  type StagePaneIndex,
  type StageSnapshot,
} from "@t3tools/contracts/stage";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import type { StageActionError } from "../stage/StageActions.ts";
import * as StageService from "../stage/StageService.ts";
import { describeStage, describeStageItem } from "../stage/stageState.ts";

const DECISIONS_URL = "https://api.openai.com/v1/decisions";
const DECISIONS_MODEL = "gpt-6-luna";
/** The user is waiting on a call, and the agent can do all of this too. */
const DECISION_TIMEOUT_MS = 1_500;
/** For a client to scroll. It takes a few milliseconds, or the client is gone. */
const CLIENT_TIMEOUT_MS = 1_000;
const MIN_ACTION_CONFIDENCE = 0.7;
/** For what the user takes back with a word or a tap, so doing it wrongly costs less than waiting. */
const UNDOABLE_CONFIDENCE = 0.5;
/** Well below even odds: an agent that was not needed costs less than work that never ran. */
const AGENT_PROBABILITY = 0.25;
/** All answers take a few kilobytes. */
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_ITEM_CHOICES = 8;

/** Logs name only its reason and status: a cause can hold the request, its key and its answer. */
class LiveVoiceDecisionError extends Schema.TaggedError<LiveVoiceDecisionError>()(
  "LiveVoiceDecisionError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["settings", "key", "timeout", "request", "status", "answer"]),
    status: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "OpenAI did not decide on a spoken request.";
  }
}

export interface VoiceSwitch {
  readonly kind: "switch";
  /** The thread the call moves to, before anything else happens. */
  readonly toThreadId: ThreadId;
  /** Whether anything is left for the agent of the thread the call is on by then. */
  readonly needsAgent: boolean;
}

type StageChoiceError = StageService.StageError | StageActionError | Cause.TimeoutError;

export interface StageDecision {
  readonly kind: "stage";
  /** Which change it is. It can hold the path of a file, so it is not for logs. */
  readonly action: string;
  /** Whether it is made before the final text. */
  readonly isEarly: boolean;
  readonly apply: Effect.Effect<number | undefined, StageChoiceError>;
  readonly confirmation: string;
  readonly summary: string;
  readonly needsAgent: boolean;
}

export type LiveVoiceDecision =
  | VoiceSwitch
  | StageDecision
  | { readonly kind: "resume"; readonly apply: Effect.Effect<boolean>; readonly needsAgent: false };

export interface ThreadChoice extends LiveVoiceThread {
  /** Whether it is the most recent one of its project. */
  readonly isLatest: boolean;
  /** Whether the call was on it before. */
  readonly isPrevious: boolean;
}

interface SwitchChoices {
  /** The thread the call is on, which is none of `threads`. */
  readonly current: ThreadChoice | undefined;
  readonly threads: ReadonlyArray<ThreadChoice>;
  readonly resume?: Effect.Effect<boolean> | undefined;
}

export interface DecisionDetails {
  readonly decisionsEnabled: boolean;
  readonly decisionsStatus: "ok" | "timeout" | "error" | "skipped" | "disabled";
  readonly decisionsLatencyMs: number | null;
  readonly selectedAction: string | null;
  readonly actionConfidence: number | null;
  readonly needsAgentProbability: number | null;
  readonly skipReason: string | null;
}

export interface DecisionResult {
  readonly details: DecisionDetails;
  readonly decision: LiveVoiceDecision | null;
}

export class LiveVoiceDecisions extends Context.Service<
  LiveVoiceDecisions,
  {
    readonly decide: (input: {
      readonly threadId: ThreadId;
      readonly request: string;
      /** What the call can switch to. Read only if OpenAI is asked. */
      readonly choices: Effect.Effect<SwitchChoices>;
      readonly timeoutMs?: number | undefined;
    }) => Effect.Effect<DecisionResult>;
  }
>()("t3/voice/LiveVoiceDecisions") {}

function fallback(
  status: Exclude<DecisionDetails["decisionsStatus"], "ok">,
  skipReason: string,
  latency: number | null = null,
): DecisionResult {
  return {
    decision: null,
    details: {
      decisionsEnabled: status !== "disabled",
      decisionsStatus: status,
      decisionsLatencyMs: latency,
      selectedAction: null,
      actionConfidence: null,
      needsAgentProbability: null,
      skipReason,
    },
  };
}

interface Choice {
  readonly value: string;
  readonly description: string;
  /** How sure Decisions has to be of it. `MIN_ACTION_CONFIDENCE` without it. */
  readonly minConfidence?: number;
}

interface StageChoice extends Choice {
  readonly confirmation: string;
  readonly summary?: string;
  readonly apply: Effect.Effect<StageSnapshot, StageChoiceError>;
  /** Even an undoable change must sometimes wait for the final words. */
  readonly waits?: boolean;
}

const ROW_LAYOUTS = [
  { rows: 1, value: "layout_one_row", label: "one row", how: "side by side in one row" },
  {
    rows: 2,
    value: "layout_two_rows",
    label: "two rows",
    how: "in two rows (a grid / 2x2 layout)",
  },
  { rows: 3, value: "layout_three_rows", label: "three rows", how: "in three rows" },
  { rows: 4, value: "layout_four_rows", label: "four rows", how: "in four rows" },
] as const;

const itemName = (item: StageItem): string => {
  switch (item.kind) {
    case "file":
      return item.title ?? item.path.split("/").at(-1) ?? item.path;
    case "diff":
      return item.path === undefined
        ? "the diff"
        : `the diff of ${item.path.split("/").at(-1) ?? item.path}`;
    case "html":
      return item.title ?? "the page";
    case "diagram":
      return item.title ?? "the diagram";
  }
};

/** At the start of what the call says and the thread shows. A file name stays as it is. */
const asStart = (name: string): string => name.replace(/^the /u, "The ");

/** One arrangement of the panes for another, decided on what the Stage shows now. */
const rearrange = (
  stage: StageService.StageService["Service"],
  { threadId, revision, layout }: StageSnapshot,
  activePane: StagePaneIndex,
  panes: ReadonlyArray<StagePane>,
  isTaken: (next: StageSnapshot) => boolean,
): StageChoice["apply"] =>
  stage
    .syncFromClient(threadId, {
      baseRevision: revision,
      layout: layout === "chat" ? "split" : layout,
      activePane,
      panes,
    })
    .pipe(
      // An arrangement made on an older revision is not taken, and that is no error to a client.
      Effect.filterOrFail(
        isTaken,
        (next) =>
          new StageService.StageChangedError({
            threadId,
            expectedRevision: revision,
            revision: next.revision,
          }),
      ),
    );

/** Moves a tab nobody sees now into a pane of its own, with all it has marked. */
const splitPane = (
  stage: StageService.StageService["Service"],
  shown: StageSnapshot,
): StageChoice | undefined => {
  const { activePane, panes } = shown;
  const hasMore = ({ items }: StagePane) => items.length >= 2;
  const source =
    panes.find((pane) => pane.paneIndex === activePane && hasMore(pane)) ?? panes.find(hasMore);
  const item = source?.items.findLast(({ id }) => id !== source.activeItemId);
  if (source === undefined || item === undefined || panes.length === STAGE_MAX_PANES)
    return undefined;
  const paneIndex = (panes.length + 1) as StagePaneIndex;
  return {
    value: "split_stage_pane",
    description: `Split the Stage itself: open another Stage pane, with ${describeStageItem(item)} from a background tab`,
    confirmation: `${asStart(itemName(item))} is in view too now.`,
    apply: rearrange(
      stage,
      shown,
      paneIndex,
      [
        ...panes.map((pane) =>
          pane === source ? { ...pane, items: pane.items.filter((open) => open !== item) } : pane,
        ),
        { paneIndex, activeItemId: item.id, items: [item] },
      ],
      (next) => next.panes[paneIndex - 1]?.activeItemId === item.id,
    ),
  };
};

/** What the user's screen shows, as far as a client has reported it. */
interface Screen extends StageService.StageShown {
  readonly sidebarVisible: boolean | undefined;
  /** Whether the user would see the sidebar come or go. */
  readonly sidebarMoves: boolean;
  /** The lines of the focused file. */
  readonly visibleLines: StageLineRange | undefined;
  /** Whether a client can scroll whatever a pane shows. */
  readonly scrollsPanes: boolean;
}

const KIND = {
  file: "the file",
  diff: "the diff",
  html: "the page",
  diagram: "the diagram",
} as const;

const SCROLLED = { file: "Stage file", diff: "diff", html: "HTML page", diagram: "diagram" };

const zoomPosition = (row: number, rows: number, column: number, columns: number) => {
  const vertical = row === 0 ? "top" : row === rows - 1 ? "bottom" : undefined;
  const side = column === 0 ? "left" : column === columns - 1 ? "right" : undefined;
  if (rows === 1) return side ? `on the ${side}` : `in column ${column + 1}`;
  if (columns === 1) return vertical ? `at the ${vertical}` : `in row ${row + 1}`;
  return vertical && side
    ? `on the ${vertical} ${side}`
    : `in row ${row + 1}, column ${column + 1}`;
};

const zoomPanes = (shown: StageSnapshot, { layout, sheet, viewport }: Screen) => {
  if (layout === "chat" || sheet || shown.panes.length < 2) return [];
  const visible: Array<StagePane | undefined> = viewport
    ? viewport.panes.map(({ paneIndex, itemId }) => {
        const pane = shown.panes[paneIndex - 1];
        return pane?.activeItemId === itemId ? pane : undefined;
      })
    : [...shown.panes];
  // A browser or terminal can occupy the first cell without reporting a Stage item.
  if (
    viewport &&
    ((viewport.rowRatios?.length ?? 1) > 1 || (viewport.columnRatios?.length ?? 1) > 1) &&
    !viewport.panes.some(({ paneIndex }) => paneIndex === 1)
  )
    visible.unshift(undefined);
  const rows = viewport?.rowRatios?.length ?? stageTracks(visible.length, shown.rows).rows;
  const targets: Array<{ pane: StagePane; kind: string; place: string; name: string }> = [];
  // The longer rows come first. The last pane in a row fills the remaining width.
  for (let row = 0, start = 0; row < rows; row++) {
    const count = Math.ceil((visible.length - start) / (rows - row));
    for (let column = 0; column < count; column++) {
      const pane = visible[start++];
      const item = pane?.items.find(({ id }) => id === pane.activeItemId);
      if (!pane || !item) continue;
      const kind = item.kind === "file" ? "the code" : KIND[item.kind];
      targets.push({
        pane,
        kind,
        place: zoomPosition(row, rows, column, count),
        name: itemName(item),
      });
    }
  }
  return targets.length < 2 ? [] : targets;
};

/**
 * What the request may choose. Each changes what the user sees on this screen, because a model that
 * is offered what is already so picks it, and the call then says that it happened. And no two of
 * them end in the same: the model would divide its confidence between them, and neither gets enough.
 */
const viewportChoices = (
  stage: StageService.StageService["Service"],
  shown: StageSnapshot,
  screen: Screen,
): ReadonlyArray<StageChoice> => {
  const { threadId, activePane, panes, revision, layout, chatWidthPct } = shown;
  // "The focused pane" means the one the user saw when they spoke.
  const seen = { expectedRevision: revision };
  // Without anything open there is nothing to arrange. The agent can find something to show.
  const isOpen = panes.length > 0;
  const inView = isOpen && screen.layout !== "chat";
  const focusedPane = panes.find(({ paneIndex }) => paneIndex === activePane);
  const focused = focusedPane?.items.find(({ id }) => id === focusedPane.activeItemId);
  const it = focused === undefined ? "the Stage" : KIND[focused.kind];
  // The user never hears of a Stage or its panes: those are words of ours.
  const only = panes.length === 1 && focused !== undefined ? KIND[focused.kind] : undefined;
  const file = inView && focused?.kind === "file" ? focused : undefined;

  const tabs = focusedPane?.items.length ?? 0;
  const openItems = panes.reduce((count, { items }) => count + items.length, 0);
  const all = openItems >= 2 ? `the Stage with ${it}` : it;
  const kept = `Keeps ${openItems >= 2 ? "everything on it" : "it"} open, out of view`;
  const layouts: ReadonlyArray<StageChoice | false> = [
    !inView && {
      value: "stage_show",
      description: `Show ${all}: open the hidden Stage panel again`,
      confirmation: only === undefined ? "It's all back." : `${asStart(only)} is back.`,
      minConfidence: UNDOABLE_CONFIDENCE,
      // A phone that closed its sheet alone opens it for a change, and shows both layouts the same.
      apply: stage.setLayout(threadId, { layout: layout === "split" ? "stage" : "split", ...seen }),
    },
    !screen.sheet &&
      screen.layout !== "stage" && {
        value: "layout_stage",
        description: `Full screen: make ${all} fill the window, and hide the chat`,
        confirmation:
          only === undefined ? "The chat is hidden." : `${asStart(only)} fills the screen now.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: stage.setLayout(threadId, { layout: "stage", ...seen }),
      },
    !screen.sheet &&
      screen.layout === "stage" && {
        value: "layout_split",
        description: `Show the chat pane again, beside ${all}`,
        confirmation:
          only === undefined ? "The chat is back." : `The chat is back, beside ${only}.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: stage.setLayout(threadId, { layout: "split", ...seen }),
      },
    !screen.sheet &&
      inView &&
      chatWidthPct !== 50 &&
      // Without a width that someone has set, the client picks one.
      !(screen.layout === "split" && screen.viewport?.chatWidthPct === 50) && {
        value: "layout_split_half",
        description: "Half and half: the chat and the Stage each get half of the screen, 50/50",
        confirmation:
          only === undefined
            ? "The chat has half of the screen now."
            : `The chat and ${only} have half of the screen each now.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: stage.setLayout(threadId, { layout: "split", chatWidthPct: 50, ...seen }),
      },
    inView && {
      value: "layout_chat",
      description: screen.sheet
        ? `Hide ${all} and show the chat pane behind it. ${kept}`
        : `Hide ${all} and leave only the chat. ${kept}`,
      confirmation: screen.sheet
        ? "Here's the chat."
        : only === undefined
          ? "Only the chat is in view now."
          : `${asStart(only)} is hidden.`,
      minConfidence: UNDOABLE_CONFIDENCE,
      apply: stage.setLayout(threadId, { layout: "chat", ...seen }),
    },
  ];

  const closing: ReadonlyArray<StageChoice | false> = [
    focusedPane !== undefined &&
      focused !== undefined &&
      tabs >= 2 && {
        value: "close_tab",
        description:
          panes.length === 1
            ? `Close only ${it} in view: remove it from the Stage, and leave the other tabs`
            : `Close only the tab in view in the focused pane (${itemName(focused)}, pane ${activePane}): remove it from the Stage, not another tab or pane`,
        confirmation: `Closed ${itemName(focused)}.`,
        apply: rearrange(
          stage,
          shown,
          activePane,
          panes.map((pane) =>
            pane === focusedPane
              ? { ...pane, items: pane.items.filter((item) => item !== focused) }
              : pane,
          ),
          (next) => !next.panes.some(({ items }) => items.some(({ id }) => id === focused.id)),
        ),
      },
    focused !== undefined &&
      tabs === 1 && {
        value: "close_active_pane",
        // By name, or "Close the diff" closes whatever is focused while the diff is in another pane.
        description:
          panes.length === 1
            ? `Close ${it}: remove it from the Stage`
            : `Close only the focused pane (${itemName(focused)}, pane ${activePane}): remove it from the Stage, not another pane`,
        confirmation: `Closed ${itemName(focused)}.`,
        apply: stage.close(threadId, { paneIndex: activePane, ...seen }),
      },
    !screen.sheet &&
      panes.length >= 2 &&
      tabs >= 2 && {
        value: "close_active_pane",
        description: `Close the whole focused pane: remove all ${tabs} of its tabs from the Stage`,
        confirmation: `${tabs === 2 ? "Both" : `Those ${tabs}`} tabs are closed.`,
        apply: stage.close(threadId, { paneIndex: activePane, ...seen }),
      },
    openItems >= 2 && {
      value: "close_all_panes",
      description: `Close everything: remove all ${openItems} items from the Stage`,
      confirmation: openItems === 2 ? "Both are closed." : `All ${openItems} are closed.`,
      apply: stage.close(threadId, { all: true, ...seen }),
    },
  ];

  const page = inView && focused?.kind === "html";
  const code = file !== undefined || (inView && focused?.kind === "diff");
  const zooms = code || page ? screen.scalesCode : inView && focused?.kind === "diagram";
  const [size, sized] = code
    ? ["the code text", "The text"]
    : page
      ? ["the page", "The page"]
      : ["the diagram", "The diagram"];
  const zoomed =
    panes.length < 2 || screen.sheet
      ? `${sized} is`
      : `${panes.length === 2 ? "Both" : "All"} panes are`;
  const targets = zoomPanes(shown, screen);
  // At normal Stage size, clearing the sole override and resetting that pane have one result.
  const onlyReset =
    stageScale(shown) === 1 && panes.filter((pane) => pane.scale !== undefined).length === 1
      ? targets.find(({ pane }) => pane.scale !== undefined)
      : undefined;
  const zoom = (direction: "in" | "out" | "reset", global: string, change: string) => {
    const reset = direction === "reset";
    const combined = reset && onlyReset;
    const options = combined ? [combined] : [undefined, ...targets];
    return options.map((target): StageChoice | false => {
      // An unqualified step starts from the focused pane and gives every pane the new size.
      if (!target && !zooms) return false;
      const current = stageScale(shown, target?.pane ?? focusedPane);
      const scale = reset ? 1 : stepStageScale(current, direction);
      const changes =
        reset && !target ? panes.some((pane) => stageScale(shown, pane) !== 1) : scale !== current;
      if (!changes) return false;
      const scalePane = combined ? undefined : target?.pane.paneIndex;
      const name = target ? `${target.pane.paneIndex} (${target.name})` : undefined;
      let value = `zoom_${direction}`;
      let description = global;
      if (target) {
        const sizeChange = direction === "in" ? "bigger" : "smaller";
        const { kind, place } = target;
        // The place before the kind: the other way round, the model also zoomed what nobody had named.
        const request = combined
          ? `Reset the zoom. Only the pane ${place} showing ${kind} is zoomed`
          : reset
            ? `Reset only the pane ${place} to normal size. Reset the zoom of ${kind}`
            : `Make the pane ${place} ${sizeChange}. Zoom ${direction === "in" ? "in on" : "out of"} ${kind} only`;
        description = `${request} (pane ${target.pane.paneIndex}, ${target.name})`;
        if (scalePane) value = `${reset ? "zoom_reset" : `make_${sizeChange}`}_pane_${scalePane}`;
      }
      return {
        value,
        description,
        confirmation: `${name ? `Pane ${name} is` : zoomed} ${change}.`,
        summary: reset
          ? `Reset zoom${name ? ` in pane ${name}` : ""} to 100%.`
          : `Zoomed${name ? ` pane ${name}` : ""} to ${Math.round(scale * 100)}%.`,
        minConfidence: UNDOABLE_CONFIDENCE,
        // A pause after "zoom in" can come before the name of the pane.
        waits: targets.length > 0,
        apply: stage.setLayout(threadId, { scale, scalePane, ...seen }),
      };
    });
  };
  const zooming = [
    ...zoom(
      "in",
      targets.length
        ? "Zoom in to make it bigger: all panes together"
        : `Zoom in on ${size} to make it bigger`,
      "larger",
    ),
    ...zoom(
      "out",
      targets.length
        ? "Zoom out to make it smaller: all panes together"
        : `Zoom out of ${size} to make it smaller`,
      "smaller",
    ),
    // Also one step away from it, where the model did not take "reset" for a step.
    ...zoom(
      "reset",
      targets.length
        ? "Reset zoom to 100 percent: all panes together"
        : "Back to normal size: reset the zoom to 100 percent",
      "at its normal size",
    ),
  ];

  const tracks = stageTracks(panes.length, shown.rows);
  const isEven = (count: number, ratios: readonly number[] | undefined) =>
    stageRatios(count, ratios).every((ratio) => Math.abs(ratio * count - 1) < 0.01);
  const grid: ReadonlyArray<StageChoice | false> =
    screen.sheet || !inView
      ? []
      : [
          ...ROW_LAYOUTS.filter(
            ({ rows }) =>
              rows !== tracks.rows &&
              rows <= panes.length &&
              stageTracks(panes.length, rows).rows === rows,
          ).map(({ rows, value, label, how }) => ({
            value,
            description: `Arrange the Stage panes ${how}`,
            confirmation: `They're in ${label} now.`,
            minConfidence: UNDOABLE_CONFIDENCE,
            apply: stage.setLayout(threadId, { rows, ...seen }),
          })),
          splitPane(stage, shown) ?? false,
          !(isEven(tracks.columns, shown.columnRatios) && isEven(tracks.rows, shown.rowRatios)) && {
            value: "equalize_panes",
            description: "Balance the open Stage panes so they have equal widths and heights",
            confirmation: "They're all the same size now.",
            apply: stage.setLayout(threadId, { equalize: true, ...seen }),
          },
        ];

  const { visibleLines } = screen;
  const scrollTo = (
    value: string,
    description: string,
    path: string,
    target: { readonly scrollToLine: number; readonly revealAlignment: "top" | "bottom" },
  ) => ({
    value,
    description,
    confirmation: "Scrolled.",
    summary: `Scrolled to line ${target.scrollToLine}.`,
    minConfidence: UNDOABLE_CONFIDENCE,
    apply: stage.show(threadId, { kind: "file", path, ...target, ...seen }),
  });
  const reading: ReadonlyArray<StageChoice | false> =
    file === undefined
      ? []
      : [
          file.foldedRanges !== undefined &&
            file.foldedRanges.length > 0 && {
              value: "clear_folds",
              description: "Unfold all lines in the focused Stage file",
              confirmation: "All the lines are showing now.",
              apply: stage.show(threadId, {
                kind: "file",
                path: file.path,
                pane: activePane,
                foldedRanges: [],
                ...seen,
              }),
            },
          // One screen at a time, with the last line in view as the first of the next.
          visibleLines !== undefined &&
            scrollTo(
              "stage_scroll_down",
              "Scroll the focused Stage file down by one page (only a simple scroll, not to the top, bottom, end, or a specific place, section, line, or symbol)",
              file.path,
              {
                scrollToLine: visibleLines.endLine,
                revealAlignment: "top",
              },
            ),
          visibleLines !== undefined &&
            visibleLines.startLine > 1 &&
            scrollTo(
              "stage_scroll_up",
              "Scroll the focused Stage file up by one page (only a simple scroll, not to the top, bottom, end, or a specific place, section, line, or symbol)",
              file.path,
              {
                scrollToLine: visibleLines.startLine,
                revealAlignment: "bottom",
              },
            ),
        ];

  const scrollPane = (direction: "down" | "up"): StageChoice | false =>
    screen.scrollsPanes &&
    inView &&
    focused !== undefined &&
    (file === undefined || visibleLines === undefined) && {
      value: `stage_scroll_${direction}`,
      description: `Scroll the focused ${SCROLLED[focused.kind]} ${direction} by one page (only a simple scroll, not to the top, bottom, end, or a specific place, section, line, or symbol)`,
      confirmation: "Scrolled.",
      summary: `Scrolled ${direction} one page.`,
      minConfidence: UNDOABLE_CONFIDENCE,
      waits: true,
      // The layout stays, and is asked for to check that nothing has changed.
      apply: stage
        .setLayout(threadId, seen)
        .pipe(
          Effect.tap(() =>
            stage.actions
              .navigate(threadId, { direction, pages: 1, pane: activePane })
              .pipe(Effect.timeout(CLIENT_TIMEOUT_MS)),
          ),
        ),
    };

  const showItem = (value: string, item: StageItem, where: string) => ({
    value,
    description: `Switch to ${describeStageItem(item)}${where}`,
    confirmation: `Showing ${itemName(item)}.`,
    minConfidence: UNDOABLE_CONFIDENCE,
    apply: stage.setLayout(threadId, { itemId: item.id, ...seen }),
  });
  const others = panes.flatMap(({ paneIndex, activeItemId, items }) =>
    items
      .filter((item) => item !== focused)
      .map((item) => ({ item, paneIndex, isPane: item.id === activeItemId && !screen.sheet })),
  );
  const choices: ReadonlyArray<StageChoice | false> = [
    ...(isOpen ? layouts : []),
    ...(inView ? closing : []),
    ...zooming,
    ...([true, false] as const).map(
      (visible) =>
        screen.sidebarMoves &&
        visible !== screen.sidebarVisible && {
          value: visible ? "sidebar_show" : "sidebar_hide",
          description: visible ? "Show the thread-list sidebar" : "Hide the thread-list sidebar",
          confirmation: visible ? "The sidebar is open." : "The sidebar is hidden.",
          minConfidence: UNDOABLE_CONFIDENCE,
          apply: stage.setLayout(threadId, { sidebarRequest: { visible }, ...seen }),
        },
    ),
    screen.detailsVisible !== undefined &&
      screen.layout !== "stage" && {
        value: screen.detailsVisible ? "details_hide" : "details_show",
        description: screen.detailsVisible
          ? "Hide the thread details panel"
          : "Show the thread details panel",
        confirmation: screen.detailsVisible
          ? "Thread details are hidden."
          : "Thread details are open.",
        minConfidence: UNDOABLE_CONFIDENCE,
        apply: stage.setLayout(threadId, { detailsVisible: !screen.detailsVisible, ...seen }),
      },
    ...grid,
    ...reading,
    scrollPane("down"),
    scrollPane("up"),
    !panes.some(({ items }) => items.some(({ id }) => id === "diff")) && {
      value: "open_diff",
      description: "Open the git diff view",
      confirmation: "The diff is open.",
      minConfidence: UNDOABLE_CONFIDENCE,
      apply: stage.show(threadId, { kind: "diff", ...seen }),
    },
    ...others
      .filter(({ isPane }) => isPane)
      .map(({ item, paneIndex }) =>
        showItem(`focus_pane_${paneIndex}`, item, `, in pane ${paneIndex}`),
      ),
    ...others
      .filter(({ isPane }) => !isPane)
      .slice(0, MAX_ITEM_CHOICES)
      .map(({ item }) => showItem(`focus_item:${item.id}`, item, ", another open tab")),
  ];
  return choices.filter((choice) => choice !== false);
};

/** What is in view, in words for a model. */
const describeScreen = ({ panes }: StageSnapshot, { layout, sheet }: Screen) =>
  layout === "chat"
    ? `only the chat is in view${panes.length > 0 ? "; the Stage is minimized (the open items below are ready to show again)" : ""}`
    : sheet
      ? "the Stage covers the chat, on a screen too narrow for both"
      : layout === "split"
        ? "chat and stage side by side"
        : "only the stage is in view, and the chat is hidden";

const nameThread = ({ isLatest, project, title }: ThreadChoice) =>
  `${JSON.stringify(title)}${project === null ? "" : ` (${isLatest ? "most recent " : ""}in ${project})`}`;

/** Short values of our own, so that no title or id has to come back, or gets into a log. */
const threadChoices = (threads: SwitchChoices["threads"]) =>
  threads.map((thread, index) => {
    const { isPrevious, threadId } = thread;
    const name = nameThread(thread);
    return {
      value: isPrevious ? "previous" : `t${index + 1}`,
      description: isPrevious
        ? `Go back to the thread this call was on before: ${name}, e.g. 'switch back', 'switchback', 'go back', 'previous thread'`
        : name,
      threadId,
    };
  });

const NONE = "none";

type ChoiceName = "viewport_action" | "thread";

const decisionRequest = (
  stage: StageSnapshot,
  screen: Screen,
  offered: Readonly<Record<ChoiceName, ReadonlyArray<Choice>>>,
  { current, resume }: SwitchChoices,
  request: string,
) => {
  const choose = (name: ChoiceName, nothing: Choice, instructions: string) =>
    offered[name].length === 0
      ? []
      : [
          {
            type: "choice",
            name,
            instructions,
            choices: [nothing, ...offered[name]].map(({ value, description }) => ({
              value,
              description,
            })),
          },
        ];
  return {
    model: DECISIONS_MODEL,
    input: [
      `Layout: ${describeScreen(stage, screen)}.`,
      ...(stage.panes.length === 0 ? ["Nothing is open on the stage."] : describeStage(stage)),
      `The user said (from speech recognition): ${JSON.stringify(request)}`,
    ].join("\n"),
    questions: [
      ...choose(
        "viewport_action",
        { value: NONE, description: "No listed action" },
        "What single change should happen immediately? Choose none unless the user has finished asking for a specific available action. A pause can come in the middle of a sentence. Questions about how something works require no action.",
      ),
      ...choose(
        "thread",
        {
          value: NONE,
          // Not in the input, where it made the other questions worse.
          description: `Stay on this thread${current === undefined ? "" : `: ${nameThread(current)}`}`,
        },
        "Which thread does the user ask to move this live call to? They name it by its title or its project, as speech recognition heard it. A project alone means its most recent thread. Choose none unless they ask to switch, move or go to a thread or project, or back to one. Never about the AI model, or about showing the chat or something on the Stage.",
      ),
      {
        type: "predicate",
        name: "needs_coding_agent",
        // Names the actions: each question is answered without the others.
        instructions: resume
          ? "Does the request need an agent to answer or do work? A simple command to resume the paused presentation, adjust the view, open the diff or switch threads needs no agent. Any additional work needs one."
          : "Does the user ask for any work beyond just zooming (making text or diagrams bigger or smaller), scrolling, unfolding, hiding, showing, closing, resizing, or switching open panes, opening the diff or details, or moving to another thread, such as opening a file, config, or anything not already open, changing the AI model or its reasoning, editing, adding/renaming/highlighting nodes, explaining, summarizing, running commands, or answering a question?",
      },
    ],
  };
};

const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const DecisionResponse = Schema.Struct({ answers: Schema.Array(Schema.Unknown) });
const decodeResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(DecisionResponse));
const isNamed = Schema.is(Schema.Struct({ name: Schema.String }));
const ChoiceAnswer = Schema.Struct({
  type: Schema.Literal("choice"),
  name: Schema.String,
  choice: Schema.String,
  confidence: Probability,
});
const isChoiceAnswer = Schema.is(ChoiceAnswer);
const isAgentAnswer = Schema.is(
  Schema.Struct({
    type: Schema.Literal("predicate"),
    name: Schema.Literal("needs_coding_agent"),
    probability: Probability,
  }),
);

/** What a question came to, and why nothing is to be done about it. */
const readChoice = <A extends Choice>(
  answer: typeof ChoiceAnswer.Type | undefined,
  offered: ReadonlyArray<A>,
) => {
  const { choice = NONE, confidence = 0 } = answer ?? {};
  const named = offered.find(({ value }) => value === choice);
  const skipReason =
    named !== undefined
      ? confidence < (named.minConfidence ?? MIN_ACTION_CONFIDENCE)
        ? "below_threshold"
        : null
      : choice === NONE
        ? "no_action"
        : "unknown_action";
  return {
    named,
    picked: skipReason === null ? named : undefined,
    confidence: answer === undefined ? null : confidence,
    skipReason,
    /** Whether the agent has to look at it. Below that, the answer is noise. */
    isUnclear:
      confidence >= AGENT_PROBABILITY &&
      (skipReason === "below_threshold" || skipReason === "unknown_action"),
  };
};

/** Two answers to one question say nothing. */
const hasRepeatedName = (answers: ReadonlyArray<unknown>) => {
  const names = answers.flatMap((answer) => (isNamed(answer) ? [answer.name] : []));
  return new Set(names).size < names.length;
};

class AnswerTooLongError extends Schema.TaggedError<AnswerTooLongError>()("AnswerTooLongError", {
  limit: Schema.Int,
}) {
  override get message(): string {
    return `The answer is over ${this.limit} bytes.`;
  }
}

/** The body, read only as far as an answer can be long, whatever length the response gives. */
const readAnswer = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > MAX_ANSWER_BYTES)
        return Effect.fail(new AnswerTooLongError({ limit: MAX_ANSWER_BYTES }));
      chunks.push(chunk);
      return Effect.void;
    }),
  );
  return new TextDecoder().decode(Buffer.concat(chunks, size));
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const speech = yield* CloudSpeech.CloudSpeech;
  const http = yield* HttpClient.HttpClient;
  const stage = yield* StageService.StageService;

  const ask = Effect.fn("LiveVoiceDecisions.ask")(function* (
    threadId: ThreadId,
    body: ReturnType<typeof decisionRequest>,
  ) {
    const key = yield* speech
      .apiKey("openai")
      .pipe(
        Effect.mapError((cause) => new LiveVoiceDecisionError({ threadId, reason: "key", cause })),
      );
    const response = yield* http
      .execute(
        HttpClientRequest.post(DECISIONS_URL).pipe(
          HttpClientRequest.bearerToken(key),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(
          (cause) => new LiveVoiceDecisionError({ threadId, reason: "request", cause }),
        ),
      );
    if (response.status < 200 || response.status >= 300)
      return yield* new LiveVoiceDecisionError({
        threadId,
        reason: "status",
        status: response.status,
      });
    const { answers } = yield* readAnswer(response).pipe(
      Effect.flatMap(decodeResponse),
      Effect.mapError((cause) => new LiveVoiceDecisionError({ threadId, reason: "answer", cause })),
    );
    if (hasRepeatedName(answers))
      return yield* new LiveVoiceDecisionError({ threadId, reason: "answer" });
    const choices = new Map(answers.filter(isChoiceAnswer).map((answer) => [answer.name, answer]));
    const agent = answers.find(isAgentAnswer);
    // Any question can be refused on its own.
    if (
      agent === undefined ||
      body.questions.some(({ name, type }) => type === "choice" && !choices.has(name))
    )
      return yield* new LiveVoiceDecisionError({ threadId, reason: "answer" });
    return { choices, probability: agent.probability };
  });

  const decide: LiveVoiceDecisions["Service"]["decide"] = Effect.fn("LiveVoiceDecisions.decide")(
    function* ({ choices, request, threadId, timeoutMs = DECISION_TIMEOUT_MS }) {
      const { cloudSpeechCredentials, liveVoiceDecisionsEnabled } =
        yield* settings.getSettings.pipe(
          Effect.mapError(
            (cause) => new LiveVoiceDecisionError({ threadId, reason: "settings", cause }),
          ),
        );
      if (!liveVoiceDecisionsEnabled) return fallback("disabled", "disabled");
      if (!cloudSpeechCredentials.openai) return fallback("skipped", "no_api_key");
      const shown = yield* stage.get(threadId);
      const focused = shown.panes.find(({ paneIndex }) => paneIndex === shown.activePane);
      const window = yield* stage.shown(threadId);
      const screen: Screen = {
        ...window,
        sidebarVisible: yield* stage.sidebarVisible(threadId),
        // A sheet covers it, and a window too narrow for one beside the chat does not say its width.
        sidebarMoves:
          !window.sheet ||
          (window.layout === "chat" && (yield* stage.sidebar(threadId)) !== undefined),
        visibleLines: window.viewport?.panes.find(
          ({ paneIndex, itemId }) =>
            paneIndex === shown.activePane && itemId === focused?.activeItemId,
        )?.visibleLines,
        // The Android app cannot, and it alone draws code at a size of its own.
        scrollsPanes: window.scalesCode && stage.actions.hasWorkspaceViewer(threadId),
      };
      const started = yield* Clock.currentTimeMillis;
      const response = yield* Effect.gen(function* () {
        const available = yield* choices;
        const { threads, resume } = available;
        const offered = {
          viewport_action: [
            ...viewportChoices(stage, shown, screen),
            ...(resume
              ? [
                  {
                    value: "resume_presentation",
                    description:
                      "Play the remaining steps now. Use for a standalone request to continue the paused walkthrough, such as 'continue', 'go on' or 'keep going'. Never for coding or an explanation.",
                    minConfidence: UNDOABLE_CONFIDENCE,
                    resume,
                  },
                ]
              : []),
          ],
          thread: threadChoices(threads),
        };
        const body = decisionRequest(shown, screen, offered, available, request);
        const answers = yield* ask(threadId, body);
        return { answers, offered };
      }).pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new LiveVoiceDecisionError({ threadId, reason: "timeout" })),
        }),
        Effect.result,
      );
      const latency = (yield* Clock.currentTimeMillis) - started;
      if (response._tag === "Failure") {
        const { reason } = response.failure;
        return fallback(reason === "timeout" ? "timeout" : "error", reason, latency);
      }
      const { answers, offered } = response.success;
      const { probability } = answers;
      const action = readChoice(answers.choices.get("viewport_action"), offered.viewport_action);
      const thread = readChoice(answers.choices.get("thread"), offered.thread);
      const needsAgent = probability >= AGENT_PROBABILITY;
      const decision: LiveVoiceDecision | null = thread.picked
        ? {
            kind: "switch",
            toThreadId: thread.picked.threadId,
            // The agent there also gets what was understood and is not done here.
            needsAgent: needsAgent || action.picked !== undefined,
          }
        : action.picked && "resume" in action.picked
          ? needsAgent
            ? null
            : { kind: "resume", apply: action.picked.resume, needsAgent: false }
          : action.picked
            ? {
                kind: "stage",
                action: action.picked.value,
                isEarly:
                  action.picked.minConfidence === UNDOABLE_CONFIDENCE && !action.picked.waits,
                confirmation: action.picked.confirmation,
                summary: action.picked.summary ?? action.picked.confirmation,
                needsAgent,
                apply: Effect.map(action.picked.apply, (applied) =>
                  applied.revision === shown.revision ? undefined : applied.revision,
                ),
              }
            : null;
      const read = thread.picked || (!action.picked && thread.isUnclear) ? thread : action;
      // Item ids contain paths, and an unrecognized answer can hold anything. Neither is logged.
      const kind =
        read === thread
          ? "switch_thread"
          : action.named?.value.replace(/^focus_item:.*$/su, "focus_item");
      return {
        decision,
        details: {
          decisionsEnabled: true,
          decisionsStatus: "ok" as const,
          decisionsLatencyMs: latency,
          selectedAction: read.skipReason === "no_action" ? NONE : ((read.named && kind) ?? null),
          actionConfidence: read.confidence,
          needsAgentProbability: probability,
          skipReason: read.skipReason,
        },
      };
    },
    (effect) =>
      effect.pipe(
        Effect.catchTags({
          LiveVoiceDecisionError: ({ reason }) => Effect.succeed(fallback("error", reason)),
        }),
        Effect.catchDefect(() => Effect.succeed(fallback("error", "error"))),
      ),
  );

  return LiveVoiceDecisions.of({ decide });
});

export const layer = Layer.effect(LiveVoiceDecisions, make);
