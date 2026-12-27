import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { StageSnapshot } from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";

import * as StageService from "../../../stage/StageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { StageScreenshotToolkit, StageToolkit } from "./tools.ts";

const summarize = ({ layout, activePane, rows, panes }: StageSnapshot) => ({
  layout,
  activePane,
  rows,
  panes: panes.map(({ paneIndex, activeItemId, items }) => ({
    pane: paneIndex,
    active: activeItemId,
    items: items.map(({ id }) => id),
  })),
});

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Runs on the caller's own Stage, which has pushed the change to clients once this returns. */
const change = Effect.fn("StageToolkit.change")(
  function* (
    tool: string,
    run: (
      stage: StageService.StageService["Service"],
      threadId: StageSnapshot["threadId"],
    ) => Effect.Effect<StageSnapshot, StageService.StageError | OrchestratorMcpFailure>,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const { thread } = yield* McpInvocationContext.requireThreadScope(scope, tool);
    const stage = yield* StageService.StageService;
    return summarize(yield* run(stage, thread.threadId));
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
      return yield* stage.actions
        .screenshot(thread.threadId, input)
        .pipe(Effect.mapError((error) => invalid(error.message)));
    }),
  ),
});

export const layer = McpToolAccess.toLayer(StageToolkit, {
  t3_chat_navigate: McpToolAccess.actsAsCaller(({ direction, messageId, query, match, pages }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "t3_chat_navigate");
      if (
        [direction, messageId, query].filter((value) => value !== undefined).length !== 1 ||
        query?.trim() === "" ||
        (match && !query) ||
        (pages !== undefined && direction !== "up" && direction !== "down")
      )
        return yield* invalid(
          "Give exactly one of direction, messageId or query. Use pages with up/down and match with query.",
        );
      const stage = yield* StageService.StageService;
      return yield* stage.actions
        .navigate(
          thread.threadId,
          direction
            ? { direction, pages: pages ?? 1 }
            : messageId
              ? { messageId }
              : { query: query!, match },
        )
        .pipe(Effect.mapError((error) => invalid(error.message)));
    }),
  ),
  t3_stage_show: McpToolAccess.actsAsCaller(
    ({ kind, path, turnId, artifactId, title, pane, layout, rows, ...lines }) =>
      change("t3_stage_show", (stage, threadId) => {
        const where = { pane, layout, rows };
        switch (kind) {
          case "file":
            return path === undefined
              ? Effect.fail(invalid("A file needs a `path`."))
              : stage.show(threadId, { kind, path, title, ...lines, ...where });
          case "diff":
            return stage.show(threadId, { kind, path, turnId, ...where });
          case "html":
            return artifactId === undefined
              ? Effect.fail(invalid("An html page needs the `artifactId` html_render returned."))
              : stage.show(threadId, { kind, artifactId, title, ...where });
        }
      }),
  ),
  t3_stage_layout: McpToolAccess.actsAsCaller(({ pane, swapPanes, ...arrangement }) =>
    change("t3_stage_layout", (stage, threadId) => {
      const [first, second] = swapPanes ?? [];
      return pane === undefined &&
        first === undefined &&
        Object.values(arrangement).every((value) => value === undefined)
        ? Effect.fail(
            invalid(
              "Give `layout`, `pane`, `swapPanes`, `chatWidthPct`, `rows`, or `sidebarVisible`.",
            ),
          )
        : stage.setLayout(threadId, {
            ...arrangement,
            activePane: pane,
            ...(first === undefined || second === undefined ? {} : { swapPanes: [first, second] }),
          });
    }),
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
      const { layout, activePane, panes, selection, chatWidthPct, rows } = yield* stage.get(
        thread.threadId,
      );
      const viewport = yield* stage.viewport(thread.threadId);
      const sidebarVisible = yield* stage.sidebarVisible(thread.threadId);
      return {
        layout,
        activePane,
        panes,
        selection,
        rows,
        ...(chatWidthPct == null ? {} : { chatWidthPct }),
        ...(sidebarVisible === undefined ? {} : { sidebarVisible }),
        ...(viewport === null ? {} : { viewport }),
      };
    }),
  ),
});
