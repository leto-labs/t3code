import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { StageSnapshot } from "@t3tools/contracts/stage";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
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
            group: { id: "team", name: "Team" },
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

const makeLayer = (runtimeMode: "full-access" | "approval-required", threadGroupsEnabled = false) =>
  McpHttpServer.layerStageToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(Layer.merge(StageService.layer, HtmlRenderOwners.layer)),
    Layer.provide(
      layerSeed(runtimeMode).pipe(
        Layer.provideMerge(
          McpToolkitSupport.makeMcpTestBaseLayer({
            name: "mcp-stage",
            settings: { threadGroupsEnabled },
          }),
        ),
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
            itemId: "file:report.html",
            omittedFrames: 1,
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
      itemId: "file:report.html",
      omittedFrames: 1,
      note: expect.stringContaining("pane 8"),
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

it.effect("shows the boundaries of each new highlight even without a viewport", () =>
  Effect.gen(function* () {
    const snippet = {
      kind: "snippet",
      title: "Record",
      language: "rust",
      source: "struct Row {\r\n    id: u64,\r\n}\r\n\r\nfn save() {}",
    };
    expect(
      yield* call("t3_stage_show", {
        ...snippet,
        startLine: 1,
        endLine: 2,
        highlights: [{ startLine: 5 }],
      }),
    ).toMatchObject({
      highlightPreview: ["1 struct Row { … 2 id: u64, | next 3 }", "5 fn save() {}"],
    });
    expect(yield* call("t3_stage_show", { ...snippet, scrollToLine: 2 })).not.toHaveProperty(
      "highlightPreview",
    );
    expect(
      yield* call("t3_stage_show", {
        ...snippet,
        source: "x".repeat(1_000),
        startLine: 1,
      }),
    ).toMatchObject({ highlightPreview: [`1 ${"x".repeat(60)}…`] });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "observes only the requested arrangement and bounds the wait for a workspace viewer",
  () =>
    Effect.gen(function* () {
      const stage = yield* StageService.StageService;
      const show = { kind: "file", path: "a.ts", observe: true };
      // A phone can navigate the chat but cannot measure a workspace.
      yield* stage.actions
        .subscribe(threadId, "navigation")
        .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
      expect(yield* call("t3_stage_show", show)).toMatchObject({ viewportPending: true });
      yield* stage.actions
        .subscribe(threadId)
        .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
      const changes = yield* Queue.unbounded<StageSnapshot>();
      yield* stage.subscribe(threadId).pipe(
        Stream.runForEach((snapshot) => Queue.offer(changes, snapshot)),
        Effect.forkScoped,
      );
      const previous = yield* Queue.take(changes);
      const partial = { startLine: 10, endLine: 20 };
      const missing = { startLine: 50, endLine: 51 };
      const visibleLines = { startLine: 14, endLine: 40 };
      const showing = yield* call("t3_stage_show", {
        ...show,
        highlights: [partial, { startLine: 30 }, missing],
      }).pipe(Effect.forkScoped);
      const next = yield* Queue.take(changes);
      const reading = yield* call("t3_stage_read").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const viewport = {
        viewportWidth: 1200,
        chatWidthPct: 40,
        panes: [
          {
            paneIndex: 1 as const,
            itemId: "file:a.ts",
            widthPx: 700,
            visibleLines,
            visibleRows: 27,
            visibleHighlights: [
              { startLine: 14, endLine: 20 },
              { startLine: 30, endLine: 30 },
            ],
          },
        ],
      };
      yield* stage.syncFromClient(threadId, { baseRevision: previous.revision, viewport });
      yield* TestClock.adjust("500 millis");
      const loading = {
        ...viewport,
        panes: [{ paneIndex: 1 as const, itemId: "file:a.ts", widthPx: 700, visibleRows: 0 }],
      };
      yield* stage.syncFromClient(threadId, { baseRevision: next.revision, viewport: loading });
      yield* TestClock.adjust("500 millis");
      expect(showing.pollUnsafe()).toBeUndefined();
      expect(reading.pollUnsafe()).toBeUndefined();
      yield* stage.syncFromClient(threadId, { baseRevision: next.revision, viewport });
      expect(yield* Fiber.join(showing)).toMatchObject({
        viewportPending: false,
        visibleLines,
        visibleRows: 27,
        missingHighlights: [missing],
        partiallyVisibleHighlights: [partial],
      });
      expect(yield* Fiber.join(reading)).toMatchObject({ viewport });
      const pending = yield* call("t3_stage_show", { ...show, startLine: 42 }).pipe(
        Effect.forkScoped,
      );
      const { revision } = yield* Queue.take(changes);
      yield* stage.syncFromClient(threadId, { baseRevision: revision, viewport: loading });
      const waiting = yield* call("t3_stage_read").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1500 millis");
      expect(yield* Fiber.join(waiting)).toMatchObject({ viewportPending: true });
      expect(yield* Fiber.join(pending)).toMatchObject({ viewportPending: true });

      const diff = yield* call("t3_stage_show", { kind: "diff", observe: true }).pipe(
        Effect.forkScoped,
      );
      const shownDiff = yield* Queue.take(changes);
      const reportDiff = (visibleRows: number) =>
        stage.syncFromClient(threadId, {
          baseRevision: shownDiff.revision,
          viewport: {
            ...viewport,
            panes: [{ paneIndex: 1, itemId: "diff", widthPx: 700, visibleRows }],
          },
        });
      yield* reportDiff(0);
      yield* TestClock.adjust("500 millis");
      expect(diff.pollUnsafe()).toBeUndefined();
      // A multi-file diff has rows but no single source range.
      yield* reportDiff(12);
      expect(yield* Fiber.join(diff)).toMatchObject({ viewportPending: false, visibleRows: 12 });
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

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
      expect(result, name).toMatchObject(yield* shown);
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
    expect(
      yield* renders("t3_stage_layout", {
        layout: "split",
        swapPanes: [1, 2],
        pane: 2,
        chatWidthPct: 33,
        rows: 2,
        sidebarVisible: false,
      }),
    ).toMatchObject({ sidebarVisible: false });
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
      columnRatios: [1],
      rowRatios: [0.5, 0.5],
      scale: 1,
      charsPerPane: [],
      viewportPending: true,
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
      sidebarVisible: true,
    });
    yield* renders("t3_stage_show", { kind: "diagram", source: "flowchart LR\n A --> B" });
    expect(yield* renders("t3_stage_show", { kind: "diagram", highlightNodes: ["B"] })).toEqual({
      layout: "split",
      activePane: 1,
      rows: 1,
      panes: [{ pane: 1, active: "diagram", items: ["diagram"] }],
      sidebarVisible: true,
    });
    yield* renders("t3_stage_close", { all: true });
    const source = "  const x = 1;\n  return x;";
    const snippet = { kind: "snippet", title: "Example", language: "typescript" };
    yield* renders("t3_stage_show", {
      ...snippet,
      source,
      text: "return x;",
      foldedRanges: [{ startLine: 1, endLine: 1 }],
    });
    const snapshot = yield* stage.get(threadId);
    const item = snapshot.panes[0]!.items[0]!;
    if (item.kind !== "file") throw new Error("Expected a file viewer.");
    expect(item.highlight).toMatchObject({ startLine: 2, startColumn: 3 });
    expect(item.foldedRanges).toEqual([{ startLine: 1, endLine: 1 }]);
    // An older client can move the tab without knowing its inline source.
    const { snippet: _source, ...legacy } = item;
    const moved = yield* stage.syncFromClient(threadId, {
      baseRevision: snapshot.revision,
      panes: [{ paneIndex: 1, activeItemId: item.id, items: [legacy] }],
      layout: "stage",
    });
    expect(moved.panes[0]!.items[0]).toMatchObject({ snippet: { source, language: "typescript" } });
    yield* shown;
    yield* renders("t3_stage_show", {
      ...snippet,
      source: "const y = 2;\nreturn y;",
      scrollToLine: 2,
    });
    const replaced = (yield* stage.get(threadId)).panes[0]!.items[0]!;
    expect(replaced.id).toBe(item.id);
    expect(replaced).not.toHaveProperty("highlight");
    expect(replaced).not.toHaveProperty("foldedRanges");
    yield* renders("t3_stage_close", { all: true });
    // Nothing is on the Stage, and the sidebar is as open as it was.
    expect(yield* call("t3_stage_read")).toMatchObject({ panes: [], sidebarVisible: true });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("changes only the calling window or the sole viewer and keeps pending changes", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const follow = (client: symbol) =>
      stage
        .subscribe(threadId, client)
        .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
    const desktop = Symbol();
    const desktopStream = yield* follow(desktop);
    const window = {
      windowId: "desktop",
      sheet: "none",
      scalesCode: true,
      detailsVisible: true,
      composerVisible: true,
      captions: "off",
    } as const;
    yield* stage.syncFromClient(threadId, { baseRevision: 0, onCall: false, window }, desktop);
    const hide = { detailsVisible: false, composerVisible: false };
    expect(yield* call("t3_stage_layout", { ...hide, sidebarVisible: false })).toMatchObject({
      ...hide,
      sidebarVisible: false,
    });
    yield* call("t3_stage_layout", { captions: "very-large" });
    expect(yield* call("t3_stage_read")).toMatchObject({ ...hide, captions: "very-large" });
    const { revision } = yield* stage.get(threadId);
    yield* stage.syncFromClient(
      threadId,
      { baseRevision: revision, onCall: false, window },
      desktop,
    );
    expect(yield* call("t3_stage_read")).toMatchObject({ detailsVisible: true, captions: "off" });
    const phone = Symbol();
    const phoneStream = yield* follow(phone);
    const mobile = {
      baseRevision: revision,
      window: { sheet: "open", scalesCode: false },
    } as const;
    yield* stage.syncFromClient(threadId, { ...mobile, onCall: false }, phone);
    expect(yield* call("t3_stage_layout", hide)).toMatchObject({ code: "invalid_request" });
    yield* stage.syncFromClient(threadId, { ...mobile, onCall: true }, phone);
    expect(yield* call("t3_stage_layout", hide)).toMatchObject({ code: "invalid_request" });
    expect(yield* call("t3_stage_read")).not.toHaveProperty("detailsVisible");
    expect(yield* call("t3_stage_layout", { scale: 1.5, composerVisible: false })).toMatchObject({
      scale: 1.5,
      notes: [expect.stringContaining("composerVisible")],
    });
    yield* Fiber.interrupt(phoneStream);
    expect(yield* call("t3_stage_layout", { detailsVisible: true })).not.toHaveProperty("code");
    yield* stage.syncFromClient(
      threadId,
      {
        baseRevision: (yield* stage.get(threadId)).revision,
        onCall: true,
        window: { ...window, captions: undefined },
      },
      desktop,
    );
    expect(yield* call("t3_stage_layout", { ...hide, captions: "large" })).toMatchObject({
      ...hide,
      notes: [expect.stringContaining("captions")],
    });
    yield* Fiber.interrupt(desktopStream);
    expect(yield* call("t3_stage_layout", hide)).toMatchObject({ code: "invalid_request" });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("says that a phone on the call has the Stage closed, and brings it back", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    const phone = Symbol();
    yield* stage
      .subscribe(threadId, phone)
      .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
    const show = { kind: "diagram", title: "Flow", source: "graph TD; A-->B" };
    yield* call("t3_stage_show", show);
    const { layout, revision } = yield* stage.get(threadId);
    const window = { sheet: "closed", scalesCode: false } as const;
    yield* stage.syncFromClient(threadId, { baseRevision: revision, onCall: true, window }, phone);
    expect(yield* call("t3_stage_read")).toMatchObject({ layout: "chat" });
    // It is there already, so this opens nothing.
    expect(yield* call("t3_stage_show", show)).toMatchObject({ layout: "chat" });
    expect(yield* call("t3_stage_layout", { layout })).not.toMatchObject({ layout: "chat" });
    expect(yield* stage.shown(threadId)).toMatchObject({ layout: "stage", isHiddenOnCall: false });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reports measured sizing, text capacity and unavailable Labs filters", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    yield* call("t3_stage_show", { kind: "file", path: "a.ts" });
    yield* call("t3_stage_show", { kind: "file", path: "b.ts", pane: "new" });
    const sidebarRequest = {
      visible: true,
      widthScale: 0.5,
      filterQuery: "review",
    };
    expect(
      yield* call("t3_stage_layout", {
        sidebarRequest,
        columnRatios: [3, 2],
        scale: 4,
        chatWidthPct: 10,
      }),
    ).toMatchObject({
      sidebarVisible: true,
      columnRatios: [0.6, 0.4],
      rowRatios: [1],
      scale: 2.25,
      chatWidthPct: 20,
      notes: expect.arrayContaining([
        expect.stringContaining("scale clamped"),
        expect.stringContaining("chatWidthPct clamped"),
      ]),
    });
    expect(
      yield* call("t3_stage_layout", { columnRatios: [1, 2, 3], rowRatios: [1, 2] }),
    ).toMatchObject({
      columnRatios: [0.6, 0.4],
      rowRatios: [1],
      notes: [
        expect.stringContaining("columnRatios ignored"),
        expect.stringContaining("rowRatios ignored"),
      ],
    });
    const snapshot = yield* stage.get(threadId);
    expect(snapshot.sidebarRequest).toMatchObject(sidebarRequest);
    expect(yield* call("t3_stage_read")).toMatchObject({
      scale: 2.25,
      columnRatios: [0.6, 0.4],
      chatWidthPct: 20,
    });
    const sidebar = {
      widthPx: 208,
      widthRatio: 0.13,
      clamped: true,
      filterQuery: "review",
      groupId: null,
      threadGroupsEnabled: false,
    };
    yield* stage.syncFromClient(threadId, {
      baseRevision: snapshot.revision,
      sidebarVisible: true,
      sidebar,
      viewport: {
        viewportWidth: 1600,
        chatWidthPct: 24,
        codeFontPx: 30,
        panes: [{ paneIndex: 1, itemId: "file:a.ts", widthPx: 930, codeWidthPx: 630 }],
      },
    });
    expect(yield* call("t3_stage_read")).toMatchObject({
      sidebar,
      charsPerPane: [35],
      chatWidthPct: 24,
    });
    const zoomed = yield* call("t3_stage_layout", { pane: 1, scale: 0.5 });
    expect(zoomed).toMatchObject({
      activePane: 1,
      scale: 2.25,
      notes: ["scale clamped."],
    });
    expect(zoomed).toHaveProperty("panes.0.scale", 0.75);
    expect(zoomed).not.toHaveProperty("panes.1.scale");
    expect(yield* call("t3_stage_layout", { columnRatios: [99, 1] })).toMatchObject({
      columnRatios: [0.84, 0.16],
      notes: [expect.stringContaining("columnRatios clamped")],
    });
    expect(yield* call("t3_stage_layout", { equalize: true })).toMatchObject({
      sidebar,
      columnRatios: [0.5, 0.5],
    });
    expect(yield* call("t3_stage_read")).toMatchObject({ columnRatios: [0.5, 0.5] });
  }).pipe(Effect.provide(layer)),
);

it.effect("tells the agent what each part of t3_stage_show is for", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(
      server.tools.find(({ tool }) => tool.name === "t3_stage_layout")?.tool.description,
    ).toContain("show or hide or resize/filter the left thread sidebar (chat navigation list)");
    expect(
      server.tools.find(({ tool }) => tool.name === "t3_chat_navigate")?.tool.description,
    ).toContain("t3_stage_layout");
    const show = server.tools.find(({ tool }) => tool.name === "t3_stage_show")!;
    const { properties } = show.tool.inputSchema as {
      readonly properties: Record<string, { readonly description?: string }>;
    };
    expect(properties["artifactId"]?.description).toContain("attachmentId from html_render");
    for (const name of [
      "path",
      "startLine",
      "text",
      "dimOthers",
      "label",
      "turnId",
      "source",
      "highlightNodes",
      "sketch",
      "observe",
      "title",
      "pane",
      "rows",
      "layout",
    ])
      expect(properties[name]?.description, name).toBeDefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("says what was wrong with a call and leaves the Stage alone", () =>
  Effect.gen(function* () {
    const stage = yield* StageService.StageService;
    for (const [name, args, message] of [
      ["t3_chat_navigate", { query: "checklist", direction: "up" }, "exactly one"],
      ["t3_chat_navigate", { direction: "up" }, "No active client"],
      ["t3_chat_navigate", { query: "checklist", pane: 1 }, "pane with direction"],
      ["t3_stage_show", { kind: "file" }, "needs a `path`"],
      ["t3_stage_show", { kind: "html" }, "needs the `artifactId`"],
      ["t3_stage_show", { kind: "diagram", highlightNodes: ["A"] }, "needs `source`"],
      ["t3_stage_show", { kind: "file", path: "a.ts", text: "x" }, "not a readable file"],
      ["t3_stage_show", { kind: "file", path: "a.ts", highlights: [{}] }, "`startLine` or `text`"],
      ["t3_stage_show", { kind: "html", artifactId: "another-page" }, "made in this thread"],
      ["t3_stage_layout", { layout: "stage" }, "with something open"],
      [
        "t3_stage_show",
        { kind: "file", path: "../../etc/passwd" },
        "inside the thread's workspace",
      ],
      ["t3_stage_show", { kind: "file", path: "a.ts", startLine: 5, endLine: 2 }, "at or after"],
      ["t3_stage_layout", {}, "Give `layout`"],
      ["t3_stage_layout", { detailsVisible: false }, "detailsVisible"],
      ["t3_stage_layout", { sidebarRequest: { groupId: "team" } }, "disabled"],
      ["t3_stage_layout", { sidebarVisible: false, sidebarRequest: { visible: true } }, "not both"],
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

it.effect("rejects unknown sidebar groups and allows clearing the filter", () =>
  Effect.gen(function* () {
    expect(
      yield* call("t3_stage_layout", { sidebarRequest: { groupId: "missing" } }),
    ).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("Unknown thread group"),
    });
    const stage = yield* StageService.StageService;
    for (const groupId of ["team", null]) {
      expect(yield* call("t3_stage_layout", { sidebarRequest: { groupId } })).toMatchObject({
        layout: "chat",
      });
      expect((yield* stage.get(threadId)).sidebarControls?.groupId).toBe(groupId);
    }
  }).pipe(Effect.provide(makeLayer("full-access", true))),
);
