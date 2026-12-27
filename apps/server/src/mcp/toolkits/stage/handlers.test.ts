import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { StageSnapshot } from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { makeRun, runEvent, threadCreatedEvent } from "../../../../testkit/PersistenceFixtures.ts";
import * as HtmlRenderOwners from "../../../htmlRender/HtmlRenderOwners.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as StageService from "../../../stage/StageService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("mcp-stage-thread");

const agent: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "mcp-stage-session",
  thread: {
    threadId,
    providerSessionId: "mcp-stage-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const outsideClient: McpInvocationContext.McpInvocationScope = {
  ...agent,
  thread: undefined,
  client: { sessionId: "outside", label: "Claude Code", access: "full-access" },
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-stage", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-stage", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const layerSeed = (runtimeMode: "full-access" | "approval-required") =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const shell = McpToolAccessTestkit.liveThreadShell(threadId, {
        runtimeMode,
        interactionMode: runtimeMode === "full-access" ? "default" : "plan",
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent("seed:stage:thread", {
            ...McpToolAccessTestkit.idleThreadProjection(shell).thread,
            worktreePath: "/work/tree",
          }),
          runEvent(
            "seed:stage:run",
            "run.created",
            makeRun(threadId, shell.activeRunId!, shell.createdAt, {
              status: "running",
              startedAt: null,
            }),
          ),
        ],
      });
    }),
  );

const makeLayer = (runtimeMode: "full-access" | "approval-required") =>
  McpHttpServer.layerStageToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.merge(StageService.layer, HtmlRenderOwners.layer)),
    Layer.provide(
      layerSeed(runtimeMode).pipe(
        Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "mcp-stage" })),
      ),
    ),
  );

const layer = makeLayer("approval-required");
const capture = Effect.fnUntraced(function* () {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name: "t3_stage_screenshot", arguments: { scope: "pane", pane: 8 } })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, agent),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
});

it.effect("restricts screenshots to full-access threads", () =>
  Effect.gen(function* () {
    const result = yield* capture();
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("full access"),
    });
  }).pipe(Effect.provide(layer)),
);
it.effect("delivers the pane image once, outside the JSON metadata", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const jpeg = Buffer.from([255, 216, 255, 192, 0, 9, 8, 0, 1, 0, 2, 255, 217]);
    yield* stage.actions.subscribe(threadId).pipe(
      Stream.runForEach(({ requestId }) =>
        stage.actions.reply({
          threadId,
          requestId,
          result: {
            kind: "screenshot",
            itemId: "file:a.ts",
            screenshot: {
              width: 2,
              height: 1,
              mimeType: "image/jpeg",
              data: jpeg.toString("base64"),
            },
          },
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const result = yield* capture();
    expect(result.structuredContent).toEqual({
      scope: "pane",
      pane: 8,
      itemId: "file:a.ts",
      screenshot: { mimeType: "image/jpeg", width: 2, height: 1 },
    });
    expect(result.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
      data: new Uint8Array(jpeg),
    });
  }).pipe(Effect.scoped, Effect.provide(makeLayer("full-access"))),
);

const call = Effect.fnUntraced(function* (
  name: string,
  args: Record<string, unknown> = {},
  scope: McpInvocationContext.McpInvocationScope = agent,
) {
  const server = yield* McpServer.McpServer;
  const result = yield* server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, client),
    );
  const [text] = result.content;
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as unknown)
    : result.structuredContent;
});

it.effect("shows a client each change before the call that made it returns", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* (yield* HtmlRenderOwners.HtmlRenderOwners).record(threadId, "page-1");
    const seen = yield* Queue.unbounded<StageSnapshot>();
    yield* stage.subscribe(threadId).pipe(
      Stream.runForEach((snapshot) => Queue.offer(seen, snapshot)),
      Effect.forkScoped,
    );
    const shown = Effect.map(Queue.take(seen), ({ layout, activePane, rows, panes }) => ({
      layout,
      activePane,
      rows,
      panes: panes.map(({ paneIndex, activeItemId, items }) => ({
        pane: paneIndex,
        active: activeItemId,
        items: items.map(({ id }) => id),
      })),
    }));
    expect(yield* shown).toEqual({ layout: "chat", activePane: 1, rows: 1, panes: [] });

    // Clients have the change by the time the call returns, not only once the turn ends.
    const renders = Effect.fnUntraced(function* (name: string, args: Record<string, unknown>) {
      const result = yield* call(name, args);
      expect(yield* Queue.size(seen), name).toBe(1);
      expect(yield* shown, name).toEqual(result);
      return result;
    });
    yield* renders("t3_stage_show", {
      kind: "file",
      path: "/work/tree/src/a.ts",
      startLine: 3,
      endLine: 8,
      label: "retries",
    });
    yield* renders("t3_stage_show", { kind: "diff", pane: "new" });
    expect(
      yield* renders("t3_stage_show", {
        kind: "html",
        artifactId: "page-1",
        title: "Plan",
        pane: 2,
        layout: "stage",
      }),
    ).toEqual({
      layout: "stage",
      activePane: 2,
      rows: 1,
      panes: [
        { pane: 1, active: "file:src/a.ts", items: ["file:src/a.ts"] },
        { pane: 2, active: "html:page-1", items: ["diff", "html:page-1"] },
      ],
    });
    yield* renders("t3_stage_layout", {
      layout: "split",
      swapPanes: [1, 2],
      pane: 2,
      chatWidthPct: 33,
      rows: 2,
      sidebarVisible: false,
    });
    const viewport = { viewportWidth: 1700, chatWidthPct: 33, panes: [] };
    yield* stage.syncFromClient(threadId, {
      selection: { path: "src/a.ts", startLine: 4, endLine: 5 },
      viewport,
      sidebarVisible: true,
      baseRevision: (yield* stage.get(threadId)).revision,
    });
    yield* shown;
    expect(yield* call("t3_stage_read")).toEqual({
      layout: "split",
      activePane: 2,
      rows: 2,
      // As the user's screen shows it, whatever was asked for last.
      sidebarVisible: true,
      panes: [
        {
          paneIndex: 1,
          activeItemId: "html:page-1",
          items: [
            { id: "diff", kind: "diff" },
            { id: "html:page-1", kind: "html", artifactId: "page-1", title: "Plan" },
          ],
        },
        {
          paneIndex: 2,
          activeItemId: "file:src/a.ts",
          items: [
            {
              id: "file:src/a.ts",
              kind: "file",
              path: "src/a.ts",
              highlight: { startLine: 3, endLine: 8, label: "retries" },
            },
          ],
        },
      ],
      selection: { path: "src/a.ts", startLine: 4, endLine: 5 },
      chatWidthPct: 33,
      viewport,
    });
    yield* renders("t3_stage_close", { pane: 1 });
    expect(yield* renders("t3_stage_close", { path: "src/a.ts", all: false })).toEqual({
      layout: "chat",
      activePane: 1,
      rows: 1,
      panes: [],
    });
    yield* renders("t3_stage_close", { all: true });
    // Nothing is on the Stage, and the sidebar is as open as it was.
    expect(yield* call("t3_stage_read")).toMatchObject({ panes: [], sidebarVisible: true });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("tells the agent what each part of t3_stage_show is for", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const show = server.tools.find(({ tool }) => tool.name === "t3_stage_show")!;
    const { properties } = show.tool.inputSchema as {
      readonly properties: Record<string, { readonly description?: string }>;
    };
    expect(properties["artifactId"]?.description).toContain("attachmentId from html_render");
    for (const name of ["path", "startLine", "label", "turnId", "pane", "rows", "layout"])
      expect(properties[name]?.description, name).toBeDefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("says what was wrong with a call and leaves the Stage alone", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    for (const [name, args, message] of [
      ["t3_chat_navigate", { query: "checklist", direction: "up" }, "exactly one"],
      ["t3_chat_navigate", { direction: "up" }, "No active client"],
      ["t3_stage_show", { kind: "file" }, "needs a `path`"],
      ["t3_stage_show", { kind: "html" }, "needs the `artifactId`"],
      ["t3_stage_show", { kind: "html", artifactId: "another-page" }, "made in this thread"],
      ["t3_stage_layout", { layout: "stage" }, "with something open"],
      [
        "t3_stage_show",
        { kind: "file", path: "../../etc/passwd" },
        "inside the thread's workspace",
      ],
      ["t3_stage_show", { kind: "file", path: "a.ts", startLine: 5, endLine: 2 }, "at or after"],
      ["t3_stage_layout", {}, "Give `layout`"],
      ["t3_stage_layout", { pane: 2 }, "not open. The Stage has 0 open"],
      ["t3_stage_close", {}, "exactly one"],
      ["t3_stage_close", { pane: 1, all: true }, "exactly one"],
    ] as const)
      expect(yield* call(name, args), message).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(message),
      });
    // It is the calling thread's Stage, and an outside client has no thread.
    expect(
      yield* Effect.result(call("t3_stage_show", { kind: "diff" }, outsideClient)),
    ).toMatchObject({ _tag: "Failure", failure: { _tag: "InvalidParams" } });
    expect((yield* stage.get(threadId)).revision).toBe(0);
  }).pipe(Effect.provide(layer)),
);
