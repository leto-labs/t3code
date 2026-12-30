import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { liveVoiceHandoffMessageId } from "@t3tools/contracts/liveVoice";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { layerNoStreamingCalls } from "../../../testkit/StreamingVoiceTestkit.ts";
import {
  makeRun,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorThreadMovedError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as LiveVoiceDecisions from "../../voice/LiveVoiceDecisions.ts";
import * as LiveVoiceService from "../../voice/LiveVoiceService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as ToolFailures from "../ToolFailures.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { McpAttachmentInput } from "./attachment/input.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";

const environmentId = EnvironmentId.make("mcp-core-environment");
const threadId = ThreadId.make("mcp-core-thread");
const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  sessionId = "session-1",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

interface CoreSupportOptions {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly wrapProviderRegistry?: (
    real: ProviderRegistry.ProviderRegistry["Service"],
  ) => ProviderRegistry.ProviderRegistry["Service"];
  readonly adapterRegistry?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly prefix?: string;
  readonly seedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => Partial<ScheduledTaskService.ScheduledTaskService["Service"]>;
}

const seedThreadsLayer = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (shells.length === 0) return;
      const eventSink = yield* EventSink.EventSinkV2;
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = shells.flatMap((shell, index) => {
        const threadEvent = threadCreatedEvent(
          `seed:core:thread:${index}`,
          McpToolAccessTestkit.idleThreadProjection(shell).thread,
        );
        if (shell.activeRunId === null) return [threadEvent];
        const run = makeRun(shell.id, shell.activeRunId, shell.createdAt, {
          providerInstanceId: shell.providerInstanceId,
          modelSelection: shell.modelSelection,
          userMessageId: MessageId.make(`msg:core:${index}`),
          status: "running",
          startedAt: null,
        });
        return [threadEvent, runEvent(`seed:core:run:${index}`, "run.created", run)];
      });
      yield* eventSink.write({ events });
    }),
  );

const layerCoreSupport = (options: CoreSupportOptions = {}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.adapterRegistry ? { adapterRegistry: options.adapterRegistry } : {}),
    ...(options.providers
      ? {
          providerRegistry: Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(ProviderRegistry.ProviderRegistry, (real) => ({
              ...real,
              getProviders: Effect.succeed(options.providers ?? []),
            })),
          ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
        }
      : {}),
    prefix: options.prefix ?? "t3-mcp-core-",
    name: "mcp-core",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSupport = seedThreadsLayer(options.seedThreads ?? []).pipe(
    Layer.provideMerge(layerBase),
  );
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              ...options.wrapThreads!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));
  const layerScheduledTasks =
    options.wrapScheduledTasks === undefined
      ? Layer.empty
      : Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, (real) =>
            ScheduledTaskService.ScheduledTaskService.of({
              ...real,
              ...options.wrapScheduledTasks!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  return Layer.mergeAll(
    layerSupport,
    layerThreads,
    layerScheduledTasks,
    DocumentText.layer.pipe(Layer.provide(layerSupport)),
    FetchHttpClient.layer,
  );
};

const layerThreadServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

const layerOrchestratorServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      options.wrapProviderRegistry === undefined
        ? ProviderRegistry.layerEmpty
        : Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(ProviderRegistry.ProviderRegistry, options.wrapProviderRegistry),
          ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    ),
    Layer.provide(layerCoreSupport(options)),
  );

it.effect("checks organize capability and requires a verified seal caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const outsideSeal = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "seal", threadId } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(outsideSeal)).toMatchObject({ code: "capability_denied" });
  }).pipe(
    Effect.provide(
      layerThreadServer({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
    ),
  ),
);

const approvalTarget = (runtimeMode: OrchestrationV2ThreadShell["runtimeMode"]) => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId, { runtimeMode });
  const requestId = RuntimeRequestId.make(`approval:${runtimeMode}`);
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const layer = layerThreadServer({
    seedThreads: [shell],
    wrapThreads: () => ({
      // Honors the card filter, as the projection store does.
      getProjectThreadRecords: (_input, _fields, filter) =>
        Effect.succeed({
          ...projection,
          runtimeRequests: [
            {
              id: requestId,
              nodeId: NodeId.make("root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: shell.createdAt,
              resolvedAt: null,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make(`approval-item:${runtimeMode}`),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "running",
              title: null,
              startedAt: shell.createdAt,
              completedAt: null,
              updatedAt: shell.updatedAt,
              type: "approval_request",
              requestId,
              requestKind: "command",
              prompt: "Run rm -rf build?",
            } as const,
          ].filter(
            (item) =>
              filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(item.type),
          ),
        }),
      dispatch: (command) => {
        dispatched.push(command);
        return Effect.succeed({ sequence: 3, storedEvents: [] });
      },
    }),
  });
  const call = (args: Record<string, unknown>) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      return yield* server
        .callTool({ name: "t3_pending_request", arguments: { requestId, ...args } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    });
  return { requestId, dispatched, layer, call };
};

it.effect.each(["approval-required", "auto-accept-edits", "auto", "full-access"] as const)(
  "an agent can read and decline a pending approval in a %s thread",
  (runtimeMode) => {
    const target = approvalTarget(runtimeMode);
    return Effect.gen(function* () {
      const listed = yield* target.call({ action: "list" });
      expect(listed.structuredContent).toEqual({ requestIds: [target.requestId] });
      const read = yield* target.call({ action: "read" });
      expect(read.structuredContent).toEqual({
        requestId: target.requestId,
        kind: "command",
        prompt: "Run rm -rf build?",
      });
      const declined = yield* target.call({ action: "respond", decision: "decline" });
      expect(declined.isError).not.toBe(true);
      expect(target.dispatched).toMatchObject([
        {
          type: "runtime-request.respond",
          requestId: target.requestId,
          decision: "decline",
          createdBy: "agent",
          creationSource: "mcp",
        },
      ]);
    }).pipe(Effect.provide(target.layer));
  },
);

it.effect("an agent cannot accept a pending approval, even in a full-access thread", () => {
  const target = approvalTarget("full-access");
  return Effect.gen(function* () {
    const refused = yield* Effect.flip(target.call({ action: "respond", decision: "accept" }));
    expect(refused).toMatchObject({
      _tag: "InvalidParams",
      message: expect.stringContaining('Expected "decline"'),
    });
    expect(target.dispatched).toEqual([]);
  }).pipe(Effect.provide(target.layer));
});

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const state of ["departed", "departing"] as const) {
    const moved = new OrchestratorThreadMovedError({
      commandId: command.commandId,
      threadId,
      label: "MacBook Pro",
      state,
    });
    expect(dispatchFailure(moved)).toMatchObject({
      code: "thread_not_sendable",
      message: moved.message,
    });
  }
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope, html?: string) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(html === undefined ? {} : { html }),
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("does not exist");
      // A blank html beside a path is not a second page.
      expect(yield* byPath(name, fullAccess, " "), name).toContain("does not exist");
      expect(yield* byPath(name, fullAccess, "<p>Hi</p>"), name).toContain("exactly one of");
    }
    // Inlining a local image is a read the server does for the caller as well, however the
    // reference is spelled.
    const withLocalImage = (
      name: string,
      caller: McpInvocationContext.McpInvocationScope,
      html: string,
    ) =>
      server
        .callTool({
          name,
          arguments: {
            html,
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const localImagePages = [
      '<img src="/t3-missing-dir/private.png">',
      '<p title="<head>">"/t3-missing-dir/private.png"</p>',
    ];
    for (const name of ["html_preview", "html_render"]) {
      for (const html of localImagePages) {
        expect(yield* withLocalImage(name, scope, html), `${name}: ${html}`).toContain(
          "Only full-access threads may pass a local image path",
        );
      }
    }
    expect(yield* withLocalImage("html_render", fullAccess, localImagePages[0]!)).toContain(
      "could not be read: /t3-missing-dir/private.png",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-html-render-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                activeRunId: RunId.make("mcp-core-run"),
              }),
              McpToolAccessTestkit.liveThreadShell(fullAccessThreadId, {
                runtimeMode: "full-access",
                activeRunId: RunId.make("mcp-core-full-run"),
              }),
            ],
          }),
        ),
      ),
    ),
  ),
);

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(
          layerCoreSupport({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
        ),
      ),
    ),
  ),
);

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("snoozes a thread indefinitely when an agent gives no wake time", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "snooze" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.content).toEqual([
      { type: "text", text: expect.not.stringContaining("snooze requires snoozedUntil") },
    ]);
    expect(dispatched).toMatchObject([
      { type: "thread.snooze", snoozedUntil: "9999-12-31T23:59:59.000Z" },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        wrapThreads: () => ({
          getThreadShell: () => Effect.die(new Error("private-storage-path")),
        }),
      }),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

it.effect(
  "a client caller targets any thread within its ceiling and cannot act as a thread",
  () => {
    const otherThreadId = ThreadId.make("other-project-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
      expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

      const pinned = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("auto"),
      );
      expect(pinned.isError).toBe(false);
      expect(pinned.structuredContent).toMatchObject({ sequence: expect.any(Number) });

      const aboveCeiling = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("approval-required"),
      );
      expect(declaredFailure(aboveCeiling)).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });

      const forked = yield* call(
        "t3_thread_transfer",
        { action: "fork", sourcePoint: { type: "latest_stable" } },
        clientScope("auto"),
      );
      expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
    }).pipe(
      Effect.provide(
        layerThreadServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
              projectId: ProjectId.make("other-project"),
            },
          ],
        }),
      ),
    );
  },
);

it.effect("a read-only client reads threads and is refused every write before it runs", () => {
  const otherThreadId = ThreadId.make("other-project-thread");
  const dispatched: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({ runtimeMode: "auto" });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: otherThreadId,
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
            projectId: ProjectId.make("other-project"),
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

const configurableProvider = (instance: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instance),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    {
      slug: "gpt-5",
      name: "GPT-5",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [{ id: "low", label: "Low" }],
          },
          {
            id: "serviceTier",
            label: "Speed",
            type: "select",
            options: [{ id: "priority", label: "Fast" }],
          },
          {
            id: "_t3/session-mode",
            label: "Mode",
            type: "select",
            role: "mode",
            options: [
              { id: "ask", label: "Ask" },
              { id: "yolo", label: "Always" },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
});

const configuredAdapter = (provider: ServerProvider) => {
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId: provider.instanceId,
    driver: provider.driver,
    model: provider.models[0]!.slug,
    cwd: "/tmp",
    capabilities: CodexProviderCapabilities,
    turns: [],
  });

  return {
    ...adapter,
    openSession: (input: Parameters<typeof adapter.openSession>[0]) =>
      adapter.openSession(input).pipe(
        Effect.map((session) => ({
          ...session,
          realtime: {
            subscribe: Effect.succeed(
              Stream.make({
                type: "sdp" as const,
                threadId: `native:${threadId}`,
                answerSdp: "answer",
              }),
            ),
            start: () => Effect.void,
            stop: () => Effect.void,
          },
        })),
      ),
  };
};

it.effect.each(["options", "failed", "interrupted", "cancelled", "completed", "hangup"] as const)(
  "a thread agent changes its configuration during a turn (%s)",
  (change) => {
    const initial = McpToolAccessTestkit.liveThreadShell(threadId);
    const shell = {
      ...initial,
      modelSelection: {
        ...initial.modelSelection,
        options: [{ id: "removedOption", value: true }],
      },
    };
    const providers = [configurableProvider("codex"), configurableProvider("other")];
    const instanceId = change === "options" ? "codex" : "other";
    let nextId: RunId | undefined;
    const dropped = Deferred.makeUnsafe<void>();
    const logging = Logger.layer([
      Logger.make(({ message }) => {
        if (
          Array.isArray(message) &&
          message[0] === "thread.configuration.dropped" &&
          message[1]?.reason === "selection_changed"
        )
          Deferred.doneUnsafe(dropped, Effect.void);
      }),
    ]);
    const waitingForNext = Deferred.makeUnsafe<void>();
    const resumeNext = Deferred.makeUnsafe<void>();
    const adapters = providers.map((provider) => {
      const adapter = configuredAdapter(provider);
      return {
        ...adapter,
        // Pause queue delivery in the gap between turns until the deferred switch sees it.
        getCapabilities: () =>
          (nextId ? Deferred.await(resumeNext) : Effect.void).pipe(
            Effect.andThen(adapter.getCapabilities()),
          ),
      };
    });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const send = (id: string) =>
        threads.sendToThread({
          threadId,
          projectId: shell.projectId,
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
      const activeRunId =
        change === "completed" ? (yield* send("first")).run.id : shell.activeRunId;
      const configure = (args: Record<string, unknown>, invocation = scope) =>
        server
          .callTool({ name: "t3_thread_configure", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const voice = yield* LiveVoiceService.LiveVoiceService;
      const attempt = { threadId, attemptId: "92df7d1b-606b-4495-8cee-01a98ed8bee5" };
      const handoffConfig = {
        modelSelection: initial.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
      };
      const options = { reasoningEffort: "low", serviceTier: "priority" };
      expect(
        declaredFailure(yield* configure({ threadId, options }, clientScope("read-only"))),
      ).toMatchObject({ code: "capability_denied" });
      for (const invalid of [
        { options: { reasoningEffort: "invented" } },
        { options: { unknown: true } },
        { modelSelection: { instanceId: "missing", model: "gpt-5" } },
      ])
        expect(declaredFailure(yield* configure(invalid))).toMatchObject({
          code: "invalid_request",
        });
      expect(
        declaredFailure(
          yield* configure({ modelSelection: { instanceId: "codex", model: "missing" } }),
        ),
      ).toMatchObject({ code: "model_unavailable" });
      if (change !== "options") {
        const first = yield* configure({
          modelSelection: { instanceId, model: "gpt-5", options: { reasoningEffort: "low" } },
        });
        expect(first.structuredContent).toMatchObject({ appliesAfterRunId: activeRunId });
      }
      const result = yield* configure({
        options: change === "options" ? options : { serviceTier: "priority" },
      });
      const expected = {
        instanceId,
        model: "gpt-5",
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "serviceTier", value: "priority" },
        ],
      };
      expect((yield* configure({})).structuredContent).toMatchObject({ modelSelection: expected });
      expect(result.structuredContent).toMatchObject({
        threadId,
        ...(change === "options"
          ? { sequence: expect.any(Number) }
          : { appliesAfterRunId: activeRunId }),
        modelSelection: expected,
      });
      const before = yield* threads.getThreadRecords(threadId, ["runs"]);
      const run = before.runs[0]!;
      expect(ThreadManagement.isActiveRun(run)).toBe(true);
      expect(run.modelSelection).toEqual(shell.modelSelection);
      if (change === "options") {
        expect(before.thread.modelSelection).toEqual(expected);
        return;
      }
      expect(before.thread.modelSelection).toEqual(shell.modelSelection);
      if (change === "cancelled") {
        // Persisting the call's previous selection must not supersede the requested switch.
        yield* threads.dispatch({
          type: "thread.model-selection.set",
          threadId,
          commandId: CommandId.make(liveVoiceHandoffMessageId(threadId, "prior")),
          modelSelection: initial.modelSelection,
        });
      }
      if (change === "hangup") {
        yield* voice.start({ ...attempt, offerSdp: "v=0\r\n", handoffConfig });
        // Only the user picks the model of a thread that is on a call.
        for (const refused of [
          { options: { reasoningEffort: "low" } },
          { modelSelection: { instanceId: "codex", model: "gpt-5" } },
        ])
          expect(declaredFailure(yield* configure({ threadId, ...refused }))).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("voice call"),
          });
        expect((yield* configure({})).structuredContent).toMatchObject({
          modelSelection: expected,
        });
        yield* voice.configure({
          threadId,
          handoffConfig: {
            ...handoffConfig,
            modelSelection: {
              ...initial.modelSelection,
              options: [{ id: "reasoningEffort", value: "low" }],
            },
          },
        });
        yield* voice.stop(attempt);
      }
      if (change === "completed") {
        const next = yield* send("next");
        expect(next.run.status).toBe("queued");
        nextId = next.run.id;
      }
      yield* sink.write({
        events: [
          runEvent("config-done", "run.updated", {
            ...run,
            status: change === "hangup" ? "completed" : change,
            completedAt: shell.updatedAt,
          }),
        ],
      });
      if (change === "hangup") {
        yield* Deferred.await(dropped);
        expect((yield* threads.getThreadShell(threadId))?.modelSelection).toEqual(
          shell.modelSelection,
        );
        return;
      }
      if (nextId) {
        yield* Deferred.await(waitingForNext);
        expect(yield* threads.getThreadShell(threadId)).toMatchObject({
          providerInstanceId: "codex",
          activeRunId: null,
        });
        yield* Deferred.succeed(resumeNext, undefined);
        const next = yield* sink.stream({ threadId, eventType: "run.updated" }).pipe(
          Stream.map(({ event }) => (event.type === "run.updated" ? event.payload : undefined)),
          Stream.filter((run) => run !== undefined),
          Stream.filter((run) => run.id === nextId && ThreadManagement.isActiveRun(run)),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* sink.write({
          events: [
            runEvent("next-ended", "run.updated", {
              ...next,
              status: "completed",
              completedAt: shell.updatedAt,
            }),
          ],
        });
      }
      yield* sink
        .stream({
          threadId,
          eventType: "thread.provider-switched",
        })
        .pipe(Stream.runHead);
      const updated = yield* threads.getThreadShell(threadId);
      expect(updated?.providerInstanceId).toBe(instanceId);
      expect(updated?.modelSelection.options).toEqual([
        { id: "reasoningEffort", value: "low" },
        { id: "serviceTier", value: "priority" },
      ]);
    }).pipe(
      Effect.provide([
        logging,
        McpHttpServer.layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(
            LiveVoiceService.layer.pipe(
              Layer.provide(layerNoStreamingCalls),
              Layer.provide(
                Layer.succeed(LiveVoiceDecisions.LiveVoiceDecisions, {
                  decide: () => Effect.die("unused"),
                }),
              ),
            ),
          ),
          Layer.provideMerge(
            layerCoreSupport({
              seedThreads: [change === "completed" ? { ...shell, activeRunId: null } : shell],
              wrapThreads: (real) => ({
                waitForThread: (input) =>
                  (nextId && input.runId === nextId
                    ? Deferred.succeed(waitingForNext, undefined)
                    : Effect.void
                  ).pipe(Effect.andThen(real.waitForThread(input))),
              }),
              providers,
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("other")]: {
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    config: {},
                  },
                },
              },
              adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(adapters),
            }),
          ),
        ),
      ]),
    );
  },
);

it.effect("a provider with no static model list accepts a named model", () => {
  const provider = configurableProvider("codex");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const modelSelection = { instanceId: "codex", model: "account-specific" };
    const result = yield* server
      .callTool({ name: "t3_thread_configure", arguments: { modelSelection } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.structuredContent).toMatchObject({
      modelSelection,
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        providers: [{ ...provider, models: [] }],
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([configuredAdapter(provider)]),
      }),
    ),
  );
});

it.effect("only a full-access client may change a thread's own agent mode", () => {
  const agentThreadId = ThreadId.make("agent-thread");
  const picks: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const configure = (access: "approval-required" | "full-access", mode: string) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: agentThreadId,
            modelSelection: {
              instanceId: "acp-agent",
              model: "gpt-5",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect(declaredFailure(yield* configure("approval-required", "yolo"))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    expect((yield* configure("full-access", "yolo")).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        providers: [configurableProvider("acp-agent")],
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
          configuredAdapter(configurableProvider("acp-agent")),
        ]),
        settings: {
          providerInstances: {
            [ProviderInstanceId.make("acp-agent")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
        },
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(agentThreadId, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              activeRunId: null,
            }),
            projectId: ProjectId.make("project"),
            providerInstanceId: ProviderInstanceId.make("acp-agent"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("acp-agent"),
              model: "gpt-5",
              options: [{ id: "_t3/session-mode", value: "ask" }],
            },
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            "modelSelection" in command
              ? Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7, storedEvents: [] };
                })
              : real.dispatch(command),
        }),
      }),
    ),
  );
});

it.effect(
  "exposes provider allowance as a read-only tool using the backend snapshot service",
  () => {
    const calls: Array<unknown> = [];
    const report = {
      observedAt: "2026-10-17T12:00:00.000Z",
      instances: [
        {
          instanceId: ProviderInstanceId.make("codex_personal"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Personal",
          checkedAt: "2026-10-17T12:00:00.000Z",
          lastAttemptAt: "2026-10-17T12:00:00.000Z",
          stale: false,
          status: "available" as const,
          windows: [
            {
              id: "primary",
              kind: "session" as const,
              label: "Session",
              usedPercent: 25,
              remainingPercent: 75,
              resetsAt: "2026-10-17T23:00:00.000Z",
            },
          ],
        },
      ],
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: "provider_usage_limits",
          arguments: { instanceIds: ["codex_personal", "codex_pool"], refresh: true },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(report);
      // Members stay requestable; the report folds them into their Auto entry.
      expect(calls).toEqual([
        {
          input: { instanceIds: ["codex_personal", "codex_pool"], refresh: true },
          pools: [{ instanceId: "codex_auto", memberIds: ["codex_pool"], maxRunningTurns: 3 }],
        },
      ]);
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("codex_auto")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { autoPoolMemberIds: ["codex_pool"] },
              },
            },
          },
          wrapProviderRegistry: (real) => ({
            ...real,
            usageReport: (input, pools) =>
              Effect.sync(() => {
                calls.push({ input, pools });
                return report;
              }),
          }),
        }),
      ),
    );
  },
);

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(Effect.provide(layerOrchestratorServer())),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: ProjectId.make("project-a"),
    threadId: null,
    sendMode: "queue",
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: {
      type: "worktree",
      baseRef: GitRefName.make("main"),
      startFromOrigin: true,
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () => {
  const upserts: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const steering = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      sendMode: "auto",
    });
    // Stored for when the task binds a thread; a new thread per run has no turn to steer.
    expect(upserts.at(-1)).toMatchObject({ sendMode: "auto" });
    expect(steering.structuredContent).toMatchObject({ sendMode: "queue" });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        wrapScheduledTasks: () => ({
          list: () =>
            Effect.succeed({
              tasks: [
                scheduledTask("task-full-access", "full-access"),
                scheduledTask("task-auto", "auto"),
              ],
            }),
          upsert: (input) =>
            Effect.sync(() => {
              upserts.push(input);
              const base = scheduledTask(input.id ?? "task-auto", "auto");
              return {
                task: {
                  ...base,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
                  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                  ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
                  ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
                  ...(input.workspaceStrategy === undefined
                    ? {}
                    : { workspaceStrategy: input.workspaceStrategy }),
                  ...(input.modelSelection === undefined
                    ? {}
                    : { modelSelection: input.modelSelection }),
                  ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                },
              };
            }),
        }),
      }),
    ),
  );
});

it.effect.each([
  { toolName: "t3_thread_interrupt", args: {} },
  { toolName: "t3_thread_force_stop", args: { runId: "run:active" } },
  { toolName: "t3_workflow_stop", args: { subagentId: "workflow-coordinator" } },
])(
  "a caller cannot use $toolName on a thread that runs above its own modes",
  ({ toolName, args }) => {
    const targetThreadId = ThreadId.make("full-access-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: targetThreadId,
            ...args,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(targetThreadId, {
                runtimeMode: "full-access",
                interactionMode: "default",
                activeRunId: null,
              }),
              projectId: ProjectId.make("project-a"),
            },
          ],
          wrapThreads: () => ({
            stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
            interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            forceStopThread: () => Effect.die("force stop must not dispatch above the ceiling"),
          }),
        }),
      ),
    );
  },
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run and reports unmatched tasks as task_not_found",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const callWait = (taskIds: ReadonlyArray<string>) =>
        server.callTool({ name: "t3_background_wait", arguments: { taskIds } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const result = yield* callWait(["checks"]);
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
      const alreadyDone = yield* callWait(["done-task"]);
      expect(alreadyDone.structuredContent).toEqual({
        matched: [],
        unmatched: [],
        completed: [{ taskId: "done-task", status: "completed", summary: "Finished early" }],
      });
      const analytics: { code?: string } = {};
      const missing = yield* callWait(["missing"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      expect(declaredFailure(missing)).toMatchObject({ code: "task_not_found" });
      expect(analytics.code).toBe("task_not_found");
      const finished = yield* callWait(["finished"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      // The agent reads the same failure either way; only analytics tells the two apart.
      expect(declaredFailure(finished)).toEqual(declaredFailure(missing));
      expect(analytics.code).toBe("task_not_found_finished");
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
          wrapThreads: () => ({
            awaitBackgroundTasks: ({ threadId, taskIds }) =>
              taskIds.includes("checks")
                ? Effect.succeed({ matched: taskIds, unmatched: [] })
                : taskIds.includes("done-task")
                  ? Effect.succeed({
                      matched: [],
                      unmatched: [],
                      completed: [
                        { taskId: "done-task", status: "completed", summary: "Finished early" },
                      ],
                    })
                  : Effect.fail(
                      new ThreadManagement.ThreadManagementBackgroundWaitError({
                        threadId,
                        reason: "unmatched",
                        ...(taskIds.includes("finished")
                          ? { unmatchedKind: "finished" as const }
                          : {}),
                      }),
                    ),
          }),
        }),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const workflowThreadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(workflowThreadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: workflowThreadId,
    sourceItemId: itemId,
    item: makeTurnItem(workflowThreadId, itemId, shell.updatedAt, {
      type: "subagent",
      runId: shell.activeRunId,
      nodeId: subagentId,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    }),
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const callerScope = clientScope("full-access");
    const read = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId: workflowThreadId, view: "activity" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId: workflowThreadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...callerScope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(callerScope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        seedThreads: [shell],
        wrapThreads: () => ({
          getRunCount: () => Effect.succeed(1),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          stopWorkflow: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      }),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () => {
  const otherThreadId = ThreadId.make("other-thread");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: otherThreadId },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-attachment-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-1"),
              }),
              McpToolAccessTestkit.liveThreadShell(otherThreadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-2"),
              }),
            ],
          }),
        ),
      ),
    ),
  );
});

it.effect("replays an attachment send after the client loses the reply", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation = clientScope("full-access"),
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const upload = { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 4 };
    const prepared = yield* call("t3_attachment_prepare_upload", { upload });
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}.png`), new Uint8Array(4));
    const input = {
      threadId,
      clientRequestId: "lost-reply",
      message: "Check this",
      attachments: [{ ...upload, id: attachmentId }],
    };
    const send = (args: Record<string, unknown>, caller = clientScope("full-access")) =>
      call("t3_thread_send_attachments", args, caller);
    const [original, concurrent] = yield* Effect.all([send(input), send(input)], {
      concurrency: 2,
    });
    expect(original.isError).toBe(false);
    expect(concurrent.structuredContent).toEqual(original.structuredContent);
    expect((yield* call("t3_attachment_discard", { attachmentId })).isError).toBe(false);

    const retry = yield* send(input);
    expect(retry.structuredContent).toEqual(original.structuredContent);
    expect(declaredFailure(yield* send(input, clientScope("approval-required")))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(declaredFailure(yield* send({ ...input, message: "Different" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(
      declaredFailure(
        yield* send({
          ...input,
          attachments: [{ ...upload, id: attachmentId, name: "other.png" }],
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    const records = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
    expect(records.messages).toHaveLength(1);
    expect(records.runs).toHaveLength(1);
    expect(retry.structuredContent).toMatchObject({
      threadId,
      messageId: records.messages[0]!.id,
      runId: records.runs[0]!.id,
    });
    expect(yield* fs.readDirectory(config.attachmentsDir)).toHaveLength(1);

    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* worker.drain();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.turn).toMatchObject({
      runId: records.runs[0]!.id,
      message: {
        messageId: records.messages[0]!.id,
        attachments: records.messages[0]!.attachments,
      },
    });

    const fresh = {
      threadId,
      message: input.message,
      attachments: records.messages[0]!.attachments,
    };
    const other = clientScope("full-access", "other");
    expect((yield* send({ ...fresh, clientRequestId: input.clientRequestId }, other)).isError).toBe(
      false,
    );
    expect((yield* send({ ...fresh, clientRequestId: "next" })).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    const after = yield* threads.getThreadRecords(threadId, ["messages"]);
    expect(after.messages.filter((message) => message.createdBy === "agent")).toHaveLength(5);

    // A send dispatch rejected replays that rejection on a retry with the same key.
    const quote = `[Assistant quote](${formatAssistantCitationHref({
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make("mcp-core-quoted"),
      text: "quoted",
      start: 0,
      end: 6,
      prefix: "",
      suffix: "",
    })})`;
    const tooLongPrepared = yield* call("t3_attachment_prepare_upload", { upload });
    const tooLongId = (tooLongPrepared.structuredContent as { readonly attachmentId: string })
      .attachmentId;
    yield* fs.writeFile(path.join(config.attachmentsDir, `${tooLongId}.png`), new Uint8Array(4));
    const tooLong = {
      threadId,
      clientRequestId: "too-long",
      message: quote + "x".repeat(120_000 - quote.length),
      attachments: [{ ...upload, id: tooLongId }],
    };
    const rejected = declaredFailure(yield* send(tooLong));
    expect(rejected).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining("after expanding quotes"),
    });
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
    expect((yield* call("t3_attachment_discard", { attachmentId: tooLongId })).isError).toBe(false);
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
        ),
      ),
    ),
  );
});
