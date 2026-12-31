import type { StageCueShow } from "@t3tools/contracts/liveVoice";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  STAGE_CHAT_WIDTH_PCT,
  stageRatios,
  stageScale,
  stageTracks,
  stageViewportPending,
  type StageSnapshot,
} from "@t3tools/contracts/stage";
import { DEFAULT_CODE_FONT_SIZE } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { showFeedback, type StageArrangement } from "../../../stage/stageState.ts";
import { splitStageLayout, stageShowInput } from "../../../stage/stageCue.ts";
import * as StageService from "../../../stage/StageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { stageScreenshotNote, StageScreenshotToolkit, StageToolkit } from "./tools.ts";

const summarize = ({ layout, activePane, rows, panes }: StageSnapshot) => ({
  layout,
  activePane,
  rows,
  panes: panes.map(({ paneIndex, activeItemId, items, scale }) => ({
    pane: paneIndex,
    active: activeItemId,
    items: items.map(({ id }) => id),
    ...(scale === undefined ? {} : { scale }),
  })),
});

const sidebarFeedback = Effect.fnUntraced(function* (
  stage: StageService.StageService["Service"],
  snapshot: StageSnapshot,
) {
  const sidebarVisible = yield* stage.sidebarVisible(snapshot.threadId);
  const sidebar = yield* stage.sidebar(snapshot.threadId);
  return {
    ...(sidebarVisible === undefined ? {} : { sidebarVisible }),
    ...(sidebar ? { sidebar } : {}),
  };
});

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const checkGroup = Effect.fnUntraced(function* (groupId: string) {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(() => invalid("Could not read thread group settings.")),
  );
  if (!settings.threadGroupsEnabled) return yield* invalid("Thread groups are disabled in Labs.");
  const { threads } = yield* (yield* ProjectionStore.ProjectionStoreV2)
    .getShellSnapshot({ location: "active", groupId })
    .pipe(Effect.mapError(() => invalid("Could not read thread groups.")));
  if (!threads.length) return yield* invalid("Unknown thread group. Give an active group ID.");
});

function layoutFeedback(snapshot: StageSnapshot, input: StageArrangement, notes: string[]) {
  const { columns, rows } = stageTracks(snapshot.panes.length, snapshot.rows);
  const ratios = (key: "columnRatios" | "rowRatios", count: number) => {
    const requested = input[key];
    const effective = stageRatios(count, snapshot[key]);
    if (requested) {
      if (input.equalize) notes.push(`${key} ignored because equalize is set.`);
      else if (requested.length !== count) notes.push(`${key} ignored. Expected ${count} weights.`);
      else {
        const sum = requested.reduce((total, weight) => total + weight, 0);
        if (requested.some((weight, i) => Math.abs(weight / sum - effective[i]!) > 1e-8))
          notes.push(`${key} clamped to the minimum track size.`);
      }
    }
    return effective;
  };
  const scaled = input.scalePane === undefined ? snapshot : snapshot.panes[input.scalePane - 1];
  if (input.scale !== undefined && input.scale !== scaled?.scale) notes.push("scale clamped.");
  if (input.chatWidthPct !== undefined && input.chatWidthPct !== snapshot.chatWidthPct)
    notes.push("chatWidthPct clamped.");
  return {
    columnRatios: ratios("columnRatios", columns),
    rowRatios: ratios("rowRatios", rows),
    scale: snapshot.scale ?? 1,
    ...(snapshot.chatWidthPct == null ? {} : { chatWidthPct: snapshot.chatWidthPct }),
    ...(notes.length ? { notes } : {}),
  };
}

/** What the user sees of it. On a call, the phone they are on can have the Stage closed. */
const summarizeShown = Effect.fnUntraced(function* (
  stage: StageService.StageService["Service"],
  snapshot: StageSnapshot,
) {
  const { isHiddenOnCall } = yield* stage.shown(snapshot.threadId);
  return summarize(isHiddenOnCall ? { ...snapshot, layout: "chat" } : snapshot);
});

/** Runs on the caller's own Stage, which has pushed the change to clients once this returns. */
const change = Effect.fn("StageToolkit.change")(
  function* <R>(
    tool: string,
    run: (
      stage: StageService.StageService["Service"],
      threadId: StageSnapshot["threadId"],
      notes: string[],
    ) => Effect.Effect<StageSnapshot, StageService.StageError | OrchestratorMcpFailure, R>,
    options?: { requested?: StageArrangement; observe?: boolean; show?: StageCueShow },
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const { thread } = yield* McpInvocationContext.requireThreadScope(scope, tool);
    const stage = yield* StageService.StageService;
    const notes: string[] = [];
    const snapshot = yield* run(stage, thread.threadId, notes);
    const { requested, observe } = options ?? {};
    const viewport =
      observe === undefined
        ? null
        : yield* stage.viewport(thread.threadId, {
            revision: snapshot.revision,
            wait: observe,
          });
    return {
      ...(yield* summarizeShown(stage, snapshot)),
      ...(options?.show && (yield* stage.previewHighlights(thread.threadId, options.show))),
      ...((observe || viewport) && showFeedback(snapshot, viewport)),
      ...(yield* sidebarFeedback(stage, snapshot)),
      ...(requested && {
        ...layoutFeedback(snapshot, requested, notes),
        ...(yield* stage.windowControls(thread.threadId)),
      }),
    };
  },
  Effect.mapError((error) =>
    error._tag === "OrchestratorMcpFailure"
      ? error
      : new OrchestratorMcpFailure({
          code:
            error._tag === "StageThreadNotFoundError"
              ? "thread_not_found"
              : error._tag === "StageThreadReadError"
                ? "orchestration_error"
                : "invalid_request",
          message: error.message,
        }),
  ),
);

export const layerScreenshot = McpToolAccess.toLayer(StageScreenshotToolkit, {
  t3_stage_screenshot: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "t3_stage_screenshot",
      );
      // A window can include unrelated workspaces, and even a pane can show a local file.
      yield* assertFullAccess(
        yield* loadCaller(),
        "Capturing the user's screen requires full access.",
      );
      if ((input.scope === "pane") !== (input.pane !== undefined))
        return yield* invalid("Give a pane number only for pane scope.");
      const stage = yield* StageService.StageService;
      const result = yield* stage.actions
        .screenshot(thread.threadId, input)
        .pipe(Effect.mapError((error) => invalid(error.message)));
      if (!result.omittedFrames) return result;
      const panes = input.pane === undefined ? (result.omittedFramePanes ?? []) : [input.pane];
      return { ...result, note: stageScreenshotNote(panes) };
    }),
  ),
});

export const layer = McpToolAccess.toLayer(StageToolkit, {
  t3_chat_navigate: McpToolAccess.actsAsCaller(({ direction, messageId, query, match, ...by }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "t3_chat_navigate");
      if (
        [direction, messageId, query].filter((value) => value !== undefined).length !== 1 ||
        query?.trim() === "" ||
        (match && !query) ||
        (by.pages !== undefined && direction !== "up" && direction !== "down") ||
        (by.pane !== undefined && !direction)
      )
        return yield* invalid(
          "Give exactly one of direction, messageId or query. Use pages with up/down, pane with direction and match with query.",
        );
      const stage = yield* StageService.StageService;
      return yield* stage.actions
        .navigate(
          thread.threadId,
          direction
            ? { ...by, direction, pages: by.pages ?? 1 }
            : messageId
              ? { messageId }
              : { query: query!, match },
        )
        .pipe(Effect.mapError((error) => invalid(error.message)));
    }),
  ),
  t3_stage_show: McpToolAccess.actsAsCaller(({ observe = false, ...request }) =>
    change(
      "t3_stage_show",
      (stage, threadId) => {
        const input = stageShowInput(request);
        return typeof input === "string"
          ? Effect.fail(invalid(input))
          : stage.show(threadId, input);
      },
      { observe, show: request },
    ),
  ),
  t3_stage_layout: McpToolAccess.actsAsCaller(({ pane, swapPanes, ...arrangement }) =>
    change(
      "t3_stage_layout",
      (stage, threadId, notes) =>
        Effect.gen(function* () {
          const [first, second] = swapPanes ?? [];
          const request = arrangement.sidebarRequest;
          if (request && Object.values(request).every((value) => value === undefined))
            return yield* invalid("Give a sidebar setting.");
          if (request?.widthRatio !== undefined && request.widthScale !== undefined)
            return yield* invalid("Give widthRatio or widthScale, not both.");
          if (request?.visible !== undefined && arrangement.sidebarVisible !== undefined)
            return yield* invalid("Give sidebarVisible or sidebarRequest.visible, not both.");
          const { arrangement: shared, controls } = splitStageLayout({
            ...arrangement,
            activePane: pane,
            scalePane: pane,
            ...(first === undefined || second === undefined ? {} : { swapPanes: [first, second] }),
          });
          if (!shared && !controls)
            return yield* invalid("Give `layout`, a pane, sizing or a window setting.");
          if (request?.groupId) yield* checkGroup(request.groupId);
          const arranged = shared && (yield* stage.setLayout(threadId, shared));
          if (!controls) return arranged!;
          const available = yield* stage.windowControls(threadId);
          const missing = (["detailsVisible", "composerVisible", "captions"] as const).filter(
            (key) => controls[key] !== undefined && available[key] === undefined,
          );
          if (missing.length) {
            const message = `No active window can set ${missing.join(", ")}.`;
            for (const key of missing) controls[key] = undefined;
            notes.push(message);
            if (Object.values(controls).every((value) => value === undefined)) {
              if (!arranged) return yield* invalid(message);
              return arranged;
            }
          }
          return yield* stage.setLayout(threadId, controls);
        }),
      { requested: { ...arrangement, scalePane: pane } },
    ),
  ),
  t3_stage_close: McpToolAccess.actsAsCaller(({ pane, path, all }) =>
    change("t3_stage_close", (stage, threadId) => {
      // Some models send `all: false` along with what they mean.
      const targets = [
        ...(pane === undefined ? [] : [{ paneIndex: pane }]),
        ...(path === undefined ? [] : [{ path }]),
        ...(all === true ? [{ all }] : []),
      ];
      const [target] = targets;
      return target === undefined || targets.length > 1
        ? Effect.fail(invalid("Give exactly one of `pane`, `path`, or `all: true`."))
        : stage.close(threadId, target);
    }),
  ),
  t3_stage_read: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "t3_stage_read");
      const stage = yield* StageService.StageService;
      const snapshot = yield* stage.get(thread.threadId);
      const { activePane, panes, selection, rows, scale = 1 } = snapshot;
      const { isHiddenOnCall } = yield* stage.shown(thread.threadId);
      const layout = isHiddenOnCall ? "chat" : snapshot.layout;
      const tracks = stageTracks(panes.length, rows);
      const viewport = yield* stage.viewport(thread.threadId, {
        revision: snapshot.revision,
        wait: true,
      });
      const chatWidthPct =
        viewport?.chatWidthPct ??
        snapshot.chatWidthPct ??
        (layout === "split" && panes.length > 1 ? STAGE_CHAT_WIDTH_PCT.multiplePanes : undefined);
      const fontSize = viewport?.codeFontPx ?? Math.min(40, DEFAULT_CODE_FONT_SIZE * scale);
      return {
        layout,
        activePane,
        panes,
        selection,
        rows,
        ...(chatWidthPct == null ? {} : { chatWidthPct }),
        columnRatios: viewport?.columnRatios ?? stageRatios(tracks.columns, snapshot.columnRatios),
        rowRatios: viewport?.rowRatios ?? stageRatios(tracks.rows, snapshot.rowRatios),
        scale,
        ...(yield* sidebarFeedback(stage, snapshot)),
        ...(yield* stage.windowControls(thread.threadId)),
        ...(stageViewportPending(snapshot, viewport) && { viewportPending: true }),
        ...(viewport && {
          viewport,
          charsPerPane: viewport.panes.map(({ paneIndex, widthPx, codeWidthPx }) => {
            const paneScale = stageScale(snapshot, panes[paneIndex - 1]);
            const paneFontSize = Math.min(40, (fontSize / scale) * paneScale);
            return Math.floor((codeWidthPx ?? widthPx) / (paneFontSize * 0.6));
          }),
        }),
      };
    }),
  ),
});
