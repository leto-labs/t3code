import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WorktreeMcpHandoffInput } from "@t3tools/contracts/worktreeMcp";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";

const environmentId = EnvironmentId.make("environment-worktree-test");
const threadId = ThreadId.make("thread-worktree-test");
const projectId = ProjectId.make("project-worktree-test");
const workspaceRoot = "/repo/project";
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: claudeInstanceId,
  driver: claudeDriver,
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed"),
};

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider-session-worktree-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-worktree-test",
    providerInstanceId: claudeInstanceId,
  },
  client: undefined,
  capabilities: new Set(["preview", "worktree"]),
  issuedAt: 1,
};

interface ThreadFixture {
  readonly linkOrigin?: OrchestrationV2ThreadProjection["thread"]["linkOrigin"];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
}

interface HarnessOptions {
  readonly realRefs?: boolean;
  readonly git?: Partial<GitWorkflowService.GitWorkflowService["Service"]>;
  readonly thread?: ThreadFixture;
  readonly currentBranch?: string | null;
  readonly projectNewWorktreesStartFromOrigin?: boolean;
  readonly dispatchDies?: boolean;
  readonly dispatchCause?: unknown;
  readonly dispatchInterrupts?: boolean;
  readonly dispatchGate?: Effect.Effect<void>;
  readonly existingBranchWorktreePath?: string | null;
  readonly worktreeBaseMissing?: boolean;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const thread = options.thread ?? {};
  const dispatch = vi.fn(
    (
      command: Parameters<
        ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
      >[0],
    ) => command,
  );
  const listLocalBranchNames = vi.fn((_: string) =>
    Effect.succeed(
      options.existingBranchWorktreePath === undefined ? ["dev"] : ["dev", "feature/taken"],
    ),
  );
  const removeWorktree = vi.fn((_: unknown) => Effect.void);
  const deleteLocalBranch = vi.fn((_: unknown) => Effect.void);
  const fetchWorktreeBaseCommit = vi.fn((_: unknown) =>
    options.worktreeBaseMissing
      ? Effect.succeed(null)
      : Effect.succeed({ commitSha: "abc123", remoteRefName: "origin/dev" }),
  );
  const createWorktree = vi.fn(
    (input: { readonly newRefName?: string | undefined; readonly path: string | null }) =>
      Effect.succeed({
        worktree: {
          path: input.path ?? `/worktrees/project/${input.newRefName}`,
          refName: input.newRefName ?? "detached",
        },
      }),
  );
  const listRefs = vi.fn((input: { readonly cwd: string; readonly query?: string | undefined }) =>
    Effect.succeed({
      refs:
        options.existingBranchWorktreePath === undefined
          ? []
          : [
              {
                name: input.query ?? "",
                current: false,
                isDefault: false,
                worktreePath: options.existingBranchWorktreePath,
              },
            ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: options.existingBranchWorktreePath === undefined ? 0 : 1,
    }),
  );
  const refreshAfterCheckout = vi.fn((_: string) => Effect.void);
  const runForThread = vi.fn((input: { readonly worktreePath: string }) =>
    Effect.succeed({
      status: "started",
      async: false,
      scriptId: "setup",
      scriptName: "Setup",
      scriptCommand: "vp install",
      terminalId: "setup-terminal",
      cwd: input.worktreePath,
    } as const),
  );

  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-worktree-mcp-test-",
  }).pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest({
    newWorktreesStartFromOrigin: false,
    ...(options.projectNewWorktreesStartFromOrigin === undefined
      ? {}
      : {
          projectSettingsOverrides: {
            [projectId]: {
              newWorktreesStartFromOrigin: options.projectNewWorktreesStartFromOrigin,
            },
          },
        }),
  });
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.succeed(descriptorOf(environmentId, "Worktree Test")),
    }),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "worktree-mcp-service" },
    ProviderAdapterRegistry.layerFromAdapters([claudeAdapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerBaseThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const layerPeers = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeers),
    Layer.provideMerge(layerBaseThreads),
    Layer.provideMerge(layerSecrets),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:worktree"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Worktree test project",
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("seed:thread:worktree"),
        threadId,
        projectId,
        title: "Worktree test thread",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: thread.branch ?? null,
        worktreePath: thread.worktreePath ?? null,
        ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("seed:run:worktree"),
        threadId,
        messageId: MessageId.make("seed:msg:worktree"),
        text: "Move to a worktree.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
    }),
  );
  const layerWrappedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        dispatch: (command) =>
          Effect.sync(() => dispatch(command)).pipe(
            Effect.andThen(options.dispatchGate ?? Effect.void),
            Effect.andThen(
              options.dispatchInterrupts
                ? Effect.interrupt
                : options.dispatchDies
                  ? Effect.die(new Error("dispatch defect"))
                  : options.dispatchCause !== undefined
                    ? Effect.fail(
                        new Orchestrator.OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: options.dispatchCause,
                        }),
                      )
                    : real.dispatch(command),
            ),
          ),
      }),
    ),
  );
  const layerWrappedGit = Layer.effect(
    GitWorkflowService.GitWorkflowService,
    Effect.map(GitWorkflowService.GitWorkflowService, (real) =>
      GitWorkflowService.GitWorkflowService.of({
        ...real,
        listRefs: options.realRefs ? real.listRefs : listRefs,
        listLocalBranchNames,
        repositoryRoot: (cwd) => Effect.succeed(cwd),
        currentBranch: () =>
          Effect.succeed(options.currentBranch === undefined ? "dev" : options.currentBranch),
        prepareWorktreeCheckout: () => Effect.succeed(Effect.succeed(null)),
        fetchWorktreeBaseCommit,
        createWorktree,
        removeWorktree,
        deleteLocalBranch,
        ...options.git,
      }),
    ),
  );
  const layerWrappedSetupRunner = Layer.effect(
    ProjectSetupScriptRunner.ProjectSetupScriptRunner,
    Effect.map(ProjectSetupScriptRunner.ProjectSetupScriptRunner, (real) =>
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        ...real,
        runForThread,
      }),
    ),
  );
  const layerVcsBroadcaster = Layer.effect(
    VcsStatusBroadcaster.VcsStatusBroadcaster,
    Effect.map(VcsStatusBroadcaster.VcsStatusBroadcaster, (real) =>
      VcsStatusBroadcaster.VcsStatusBroadcaster.of({
        ...real,
        refreshAfterCheckout,
      }),
    ),
  ).pipe(
    Layer.provide(
      VcsStatusBroadcaster.layer.pipe(
        Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
        Layer.provide(
          BackgroundPolicy.layer.pipe(
            Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
          ),
        ),
      ),
    ),
  );

  const layer = WorktreeMcpService.layer.pipe(
    Layer.provide(layerSeed),
    Layer.provide(layerWrappedThreads),
    Layer.provide(layerWrappedGit),
    Layer.provide(layerWrappedSetupRunner),
    Layer.provide(layerVcsBroadcaster),
    Layer.provideMerge(layerSupport),
  );

  return {
    layer,
    scope,
    dispatch,
    refreshAfterCheckout,
    fetchWorktreeBaseCommit,
    createWorktree,
    removeWorktree,
    runForThread,
  };
};

const expectTypedFailure = (exit: Exit.Exit<unknown, unknown>, expected: object): void => {
  if (!Exit.isFailure(exit)) {
    expect.fail(`Expected a failure exit, got: ${JSON.stringify(exit)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail") {
    expect.fail(`Expected a typed Fail cause, got: ${reason?._tag ?? "no reason"}`);
  }
  expect(reason.error).toMatchObject(expected);
};

const runHandoff = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
  activeRunId: RunId | null = null,
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.handoff(harness.scope, input, activeRunId);
  }).pipe(Effect.provide(harness.layer));

const decodeHandoffInput = Schema.decodeUnknownEffect(WorktreeMcpHandoffInput);

const rebindInstanceId = ProviderInstanceId.make("codex");
const rebindRuntime = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "existing-worktree-handoff",
  adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
    {
      instanceId: rebindInstanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("provider execution is disabled in handoff tests"),
    },
  ]),
});
const rebindService = WorktreeMcpService.layer.pipe(
  Layer.provide(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy),
      Layer.provide(
        BackgroundPolicy.layer.pipe(
          Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
        ),
      ),
    ),
  ),
  Layer.provideMerge(rebindRuntime),
);

const makeRebindFixture = Effect.fn("makeRebindFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const repo = yield* checkpointWorkspace("handoff-project");
  const worktrees = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "handoff-worktrees-" }),
  );
  const source = path.join(worktrees, "source worktree");
  const destination = path.join(worktrees, "destination worktree");
  const gitAt = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({ operation: "handoff-rebind-test", cwd, args });
  yield* gitAt(repo, "worktree", "add", "-b", "source", source);
  yield* gitAt(repo, "worktree", "add", "-b", "destination", destination);

  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  yield* projectStore.apply({
    sequence: 1,
    eventId: EventId.make("seed:project:rebind"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: createdAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Worktree handoff",
      workspaceRoot: repo,
      defaultModelSelection: null,
      scripts: [],
      createdAt,
      updatedAt: createdAt,
    },
  });
  const createThread = (id: ThreadId, branch: string, worktreePath: string) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId: id,
      projectId,
      title: "Worktree handoff",
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId: rebindInstanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch,
      worktreePath,
    });
  yield* createThread(threadId, "source", source);
  const createChild = Effect.fn("makeRebindFixture.createChild")(function* (parentId: ThreadId) {
    const sink = yield* EventSink.EventSinkV2;
    const { thread } = yield* orchestrator.getThreadRecords(parentId, []);
    const now = yield* DateTime.now;
    const child = makeSubagentChildThread({
      parentThread: { ...thread, worktreePath: destination, branch: "destination" },
      childThreadId: ThreadId.make(`child:${parentId}`),
      parentNodeId: NodeId.make(`task:${parentId}`),
      activeProviderThreadId: null,
      providerInstanceId: rebindInstanceId,
      modelSelection: thread.modelSelection,
      title: "Finished task",
      now,
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`create:${child.id}`),
          type: "thread.created",
          threadId: child.id,
          occurredAt: now,
          payload: { ...child, settledAt: now },
        },
      ],
    });
  });
  const service = yield* WorktreeMcpService.WorktreeMcpService;
  return {
    source,
    destination,
    repo,
    fs,
    path,
    gitAt,
    createThread,
    createChild,
    handoff: (existingWorktreePath = destination, callerId = threadId) =>
      service.handoff(
        {
          ...scope,
          thread: {
            threadId: callerId,
            providerSessionId: "worktree-rebind",
            providerInstanceId: rebindInstanceId,
          },
        },
        { existingWorktreePath },
        null,
      ),
    readThread: () =>
      orchestrator.getThreadRecords(threadId, []).pipe(Effect.map(({ thread }) => thread)),
  };
});

const withRebindRuntime = Effect.provide(rebindService);

describe("rebinding to an existing worktree", () => {
  it.live.each(["archived", "calling"] as const)(
    "rebinds without changing Git when the %s thread has a settled child at the destination",
    (owner) =>
      Effect.gen(function* () {
        const fixture = yield* makeRebindFixture();
        if (owner === "archived") {
          const archivedId = ThreadId.make("thread-archived-worktree");
          yield* fixture.createThread(archivedId, "destination", fixture.destination);
          yield* fixture.createChild(archivedId);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive-occupant"),
            threadId: archivedId,
          });
        } else {
          yield* fixture.createChild(threadId);
        }
        const before = yield* fixture.gitAt(fixture.repo, "worktree", "list", "--porcelain");
        const result = yield* fixture.handoff(`${fixture.destination}${fixture.path.sep}.`);
        expect(result).toMatchObject({
          worktreePath: fixture.destination,
          branch: "destination",
          baseRef: null,
          startedFromOrigin: false,
          setupScript: { status: "skipped" },
        });
        expect(yield* fixture.readThread()).toMatchObject({
          worktreePath: fixture.destination,
          branch: "destination",
        });
        expect((yield* fixture.gitAt(fixture.repo, "worktree", "list", "--porcelain")).stdout).toBe(
          before.stdout,
        );
      }).pipe(withRebindRuntime),
  );

  it.live("refuses the worktree already bound to the caller", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      expectTypedFailure(yield* Effect.exit(fixture.handoff(fixture.source)), {
        code: "invalid_request",
        message: expect.stringContaining("This thread is already bound"),
      });
    }).pipe(withRebindRuntime),
  );

  it.live("resolves a relative path from the calling worktree", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      const relative = fixture.path.relative(fixture.source, fixture.destination);
      yield* fixture.handoff(relative);
      expect(yield* fixture.readThread()).toMatchObject({
        worktreePath: fixture.destination,
        branch: "destination",
      });
    }).pipe(withRebindRuntime),
  );

  it.live("refuses the project checkout", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      expectTypedFailure(yield* Effect.exit(fixture.handoff(fixture.repo)), {
        code: "invalid_request",
        message: expect.stringContaining("outside the project checkout"),
      });
    }).pipe(withRebindRuntime),
  );

  it.live("refuses a worktree of another repository", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      const other = yield* checkpointWorkspace("another-project");
      const foreignWorktree = fixture.path.join(
        fixture.path.dirname(fixture.destination),
        "foreign",
      );
      yield* fixture.gitAt(other, "worktree", "add", "-b", "foreign", foreignWorktree);
      expectTypedFailure(yield* Effect.exit(fixture.handoff(foreignWorktree)), {
        code: "invalid_request",
        message: expect.stringContaining("thread's project repository"),
      });
    }).pipe(withRebindRuntime),
  );

  it.live("refuses a dirty worktree even if Git hides untracked files by default", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      yield* fixture.gitAt(fixture.destination, "config", "status.showUntrackedFiles", "no");
      yield* fixture.fs.writeFileString(
        fixture.path.join(fixture.destination, "untracked"),
        "local work",
      );
      expectTypedFailure(yield* Effect.exit(fixture.handoff()), {
        code: "invalid_request",
        message: expect.stringContaining("uncommitted changes"),
      });
    }).pipe(withRebindRuntime),
  );

  it.live("refuses a worktree with a detached HEAD", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      yield* fixture.gitAt(fixture.destination, "switch", "--detach");
      expectTypedFailure(yield* Effect.exit(fixture.handoff()), {
        code: "invalid_request",
        message: expect.stringContaining("must have a local branch checked out"),
      });
    }).pipe(withRebindRuntime),
  );

  it.live("refuses a worktree bound to another non-archived thread", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      yield* fixture.createThread(
        ThreadId.make("thread-destination-owner"),
        "destination",
        fixture.destination,
      );
      expectTypedFailure(yield* Effect.exit(fixture.handoff()), {
        code: "invalid_request",
        message: expect.stringContaining("already bound to thread 'thread-destination-owner'"),
      });
      expect(yield* fixture.readThread()).toMatchObject({
        worktreePath: fixture.source,
        branch: "source",
      });
    }).pipe(withRebindRuntime),
  );

  it.live("lets only one thread claim a worktree when handoffs race", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRebindFixture();
      const otherId = ThreadId.make("competing-thread");
      yield* fixture.createThread(otherId, "source", fixture.source);
      const results = yield* Effect.all(
        [
          Effect.exit(fixture.handoff()),
          Effect.exit(fixture.handoff(fixture.destination, otherId)),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.filter(Exit.isSuccess)).toHaveLength(1);
      const rejected = results.find(Exit.isFailure);
      if (rejected === undefined) return expect.fail("Both handoffs succeeded");
      expectTypedFailure(rejected, {
        code: "invalid_request",
        message: expect.stringContaining("already bound to thread"),
      });
    }).pipe(withRebindRuntime),
  );

  it.live.each([
    { origin: "app_owned", status: "waiting", hasLiveItem: false, blocks: true },
    { origin: "provider_native", status: "running", hasLiveItem: true, blocks: true },
    { origin: "provider_native", status: "running", hasLiveItem: false, blocks: false },
  ] as const)(
    "handles a $status $origin child with live item $hasLiveItem",
    ({ origin, status, hasLiveItem, blocks }) =>
      Effect.gen(function* () {
        const fixture = yield* makeRebindFixture();
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const task = NodeId.make("active-child");
        yield* sink.write({
          events: [
            {
              id: EventId.make("event-active-child"),
              type: "subagent.updated",
              threadId,
              nodeId: task,
              occurredAt: now,
              payload: {
                id: task,
                threadId,
                runId: null,
                parentNodeId: NodeId.make("parent"),
                origin,
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: null,
                childThreadId: origin === "app_owned" ? ThreadId.make("delegated-child") : null,
                nativeTaskRef: null,
                prompt: "Do work",
                title: null,
                model: null,
                status,
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });
        if (hasLiveItem) {
          yield* sink.write({
            events: [
              {
                id: EventId.make("event-active-child-item"),
                type: "turn-item.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("active-child-item"),
                  type: "subagent",
                  threadId,
                  runId: null,
                  nodeId: task,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status,
                  title: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  subagentId: task,
                  origin,
                  driver: ProviderDriverKind.make("codex"),
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  childThreadId: null,
                  prompt: "Do work",
                  result: null,
                },
              },
            ],
          });
        }
        const exit = yield* Effect.exit(fixture.handoff());
        if (blocks) {
          expectTypedFailure(exit, {
            code: "invalid_request",
            message: expect.stringContaining("active delegated tasks or subagents"),
          });
        } else {
          expect(Exit.isSuccess(exit)).toBe(true);
        }
        expect(yield* fixture.readThread()).toMatchObject({
          worktreePath: blocks ? fixture.source : fixture.destination,
          branch: blocks ? "source" : "destination",
        });
      }).pipe(withRebindRuntime),
  );
});

describe("t3_worktree_handoff", () => {
  it.effect("rolls back a late handoff when another run has taken over the thread", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        runHandoff(harness, { branch: "feature/late" }, RunId.make("run:previous")),
      );
      expectTypedFailure(exit, { code: "operation_failed" });
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/late",
        force: true,
      });
      expect(harness.runForThread).not.toHaveBeenCalled();
    });
  });

  // regression: #22971 a separate send let the detach settle the run before its follow-up existed
  it.effect("commits the continuation with the thread binding", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const caller = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* service.handoff(harness.scope, { branch: "feature/continue" }, caller.id);
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.metadata.update",
          worktreePath: "/worktrees/project/feature/continue",
          continuation: expect.objectContaining({ resumeRunId: caller.id }),
        }),
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("fails when the thread is already attached to a worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/existing", worktreePath: "/worktrees/project/existing" },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/second" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "already_in_worktree",
      });
      expect(harness.createWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("rejects an existing branch with an actionable error naming its checkout", () => {
    const harness = makeHarness({ existingBranchWorktreePath: "/elsewhere/checkout" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/taken" }));
      expectTypedFailure(exit, {
        code: "invalid_request",
        message: expect.stringMatching(/feature\/taken.*already exists.*\/elsewhere\/checkout/s),
      });
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.fetchWorktreeBaseCommit).not.toHaveBeenCalled();
    });
  });

  it.effect("propagates an interrupted dispatch without rolling back the worktree", () => {
    const harness = makeHarness({ dispatchInterrupts: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-int" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(harness.removeWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("falls back to the local base when no remote holds it", () => {
    const harness = makeHarness({ worktreeBaseMissing: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/local-fallback",
        baseRef: "dev",
        startFromOrigin: true,
      });
      expect(harness.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ refName: "dev", baseRefName: "dev" }),
        expect.anything(),
      );
      expect(result.startedFromOrigin).toBe(false);
    });
  });

  it.effect("defaults startFromOrigin to the project's override", () => {
    const harness = makeHarness({ projectNewWorktreesStartFromOrigin: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/project-origin" });
      expect(harness.fetchWorktreeBaseCommit).toHaveBeenCalled();
      expect(result.startedFromOrigin).toBe(true);
    });
  });

  it.effect("removes the created worktree when the thread update dies with a defect", () => {
    const harness = makeHarness({ dispatchDies: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-defect" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "operation_failed",
        message:
          "Unable to re-point the thread at the worktree: The operation could not be completed.",
      });
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/dispatch-defect",
        force: true,
      });
    });
  });

  it.effect.each([
    {
      cause: "The current session is still running background agents or commands.",
      reason: "The current session is still running background agents or commands.",
    },
    {
      cause: new Error("internal diagnostics /secret/path"),
      reason: "The operation could not be completed.",
    },
  ])("reports only the orchestrator's own rejection text (%#)", ({ cause, reason }) => {
    const harness = makeHarness({ dispatchCause: cause });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-rejected" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "operation_failed",
        message: `Unable to re-point the thread at the worktree: ${reason}`,
      });
    });
  });

  it.effect("skips the setup script when the handoff lacks project command permission", () => {
    const harness = makeHarness({
      thread: {
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      },
    });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/linked" });
      expect(result.setupScript).toEqual({ status: "skipped" });
      expect(harness.runForThread).not.toHaveBeenCalled();
    });
  });

  it.effect("runs the setup script even when interrupted during the binding dispatch", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const harness = makeHarness({
        dispatchGate: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
        ),
      });

      const fiber = yield* Effect.forkChild(runHandoff(harness, { branch: "feature/interrupted" }));
      yield* Deferred.await(reached);
      const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.await(fiber);
      yield* Fiber.join(interruption);

      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.runForThread).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("creates the worktree in the managed directory even when a call names a path", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const input = yield* decodeHandoffInput({
        branch: "feature/elsewhere",
        path: "/home/user/.ssh/checkout",
      });
      const result = yield* runHandoff(harness, input);
      expect(harness.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ path: null }),
        expect.anything(),
      );
      expect(result.worktreePath).toBe("/worktrees/project/feature/elsewhere");
    });
  });
});

describe("t3_worktree_status", () => {
  // regression: #51676 status returned the recorded branch after the agent switched it in the shell
  it.effect("reports the branch Git has checked out in the thread's worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/start", worktreePath: "/worktrees/project/feature/start" },
      currentBranch: "feature/switched",
      git: { currentBranch: () => Effect.succeed("feature/switched") },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const result = yield* service.status(harness.scope);
      expect(result.branch).toBe("feature/switched");
      expect(harness.refreshAfterCheckout).toHaveBeenCalledWith("/worktrees/project/feature/start");
    }).pipe(Effect.provide(harness.layer));
  });
});

it.live("lists project branches when a removed worktree folder keeps leftovers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "mcp-list-" });
    const repo = `${tmp}/repo`;
    const worktreePath = `${tmp}/feature`;
    yield* fs.makeDirectory(repo);
    for (const args of [
      ["init", "-b", "main"],
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      ],
      ["worktree", "add", "-b", "feature", worktreePath],
      ["worktree", "remove", worktreePath],
    ])
      yield* git.execute({ operation: "list-test", cwd: repo, args });
    yield* fs.makeDirectory(`${worktreePath}/node_modules`, { recursive: true });

    const result = yield* service.listRefs({ workspaceRoot: repo, worktreePath });
    expect(result.refs.map((ref) => ref.name).sort()).toEqual(["feature", "main"]);
  }).pipe(Effect.provide(makeHarness({ realRefs: true }).layer), Effect.scoped),
);
