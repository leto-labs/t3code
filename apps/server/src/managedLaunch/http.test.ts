// oxlint-disable t3code/no-mock-soup-in-tests -- The existing HTTP fixture controls downstream failures and races while exercising real signing, SQLite receipts, and routing.
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable effecttsgo/node-builtin-import -- The fixture writes temporary signing keys and policy files, and reviews a real Git repository.
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import {
  AuthOrchestrationLaunchScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ManagedLaunchCapabilitiesResponse,
  ManagedLaunchClaimCredentialKind,
  ManagedLaunchIdentityAssertionKind,
  ManagedLaunchReviewStartGrantKind,
  ManagedLaunchReviewVerdictCredentialKind,
  ManagedLaunchReviewVerdictStdinPayload,
  ManagedLaunchStartGrantKind,
  managedLaunchErrorHttpStatus,
  ManagedLaunchFenceResponse,
  ManagedLaunchReadResponse,
  ManagedLaunchResolveResponse,
  type ManagedLaunchReviewDigestRequest,
  type ManagedLaunchManualDigestRequest,
  type ManagedLaunchDaemonDigestRequest,
} from "@t3tools/contracts/managedLaunch";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentAuth, ServerAuthInvalidCredentialError } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment, ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { __testing as mcpRegistryTesting, McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ReviewHandlers from "../mcp/toolkits/review/handlers.ts";
import { ReviewToolkit } from "../mcp/toolkits/review/tools.ts";
import {
  emptyProjection,
  layer as projectionStoreLayer,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  hasDelegationSealBlocker,
  OrchestratorDelegationFenceError,
} from "../orchestration-v2/Orchestrator.ts";
import { ThreadLaunchError, ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import {
  ThreadManagementProviderInstanceDisabledError,
  ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import vectors from "../../../../packages/contracts/src/__fixtures__/managedLaunchV1Vectors.json" with { type: "json" };
import { issueClaimProcessEnvironment } from "./claimProcessEnvironment.ts";
import * as ManagedLaunchHttp from "./http.ts";
import { BaseShaResolver, ManagedLaunchService, layer } from "./ManagedLaunchService.ts";
import { ReviewSandboxProbe } from "./ReviewSandbox.ts";
import * as ReviewVerdictTokens from "./ReviewVerdictTokenStore.ts";
import * as ReviewWorktree from "./ReviewWorktree.ts";
import * as Signing from "./Signing.ts";
import * as StoreEpoch from "./StoreEpoch.ts";
import { ManagedLaunchCreation, managedSessionProfile } from "./threadStamp.ts";

const { ledger, host } = vectors.testKeys;
const projectId = ProjectId.make("example-project");
const environmentId = EnvironmentId.make("example-environment");
const providerInstanceId = ProviderInstanceId.make("example-provider");
const poolId = ProviderInstanceId.make("example-pool");
const accountId = ProviderInstanceId.make("example-account");
const disabledId = ProviderInstanceId.make("example-disabled");
const unsupportedId = ProviderInstanceId.make("example-unsupported");
// Launches implementations but has no read-only review profile.
const implementOnlyId = ProviderInstanceId.make("example-implement-only");
const instanceIds = [
  providerInstanceId,
  poolId,
  accountId,
  disabledId,
  unsupportedId,
  implementOnlyId,
];
const prefix = "/api/managed-launches";
const decodeReadResponse = Schema.decodeUnknownEffect(ManagedLaunchReadResponse);
const decodeFenceResponse = Schema.decodeUnknownEffect(ManagedLaunchFenceResponse);
const decodeResolveResponse = Schema.decodeUnknownEffect(ManagedLaunchResolveResponse);
const decodeCapabilities = Schema.decodeUnknownEffect(ManagedLaunchCapabilitiesResponse);
const parseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const scopes = {
  launch: [AuthOrchestrationLaunchScope],
  read: [AuthOrchestrationReadScope],
  operate: [AuthOrchestrationOperateScope],
} as const;

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Reviewer",
      GIT_AUTHOR_EMAIL: "reviewer@example.com",
      GIT_COMMITTER_NAME: "Reviewer",
      GIT_COMMITTER_EMAIL: "reviewer@example.com",
    },
  }).trim();

/** A project repository whose head commit changes `src/a.ts`. */
const makeRepo = async (root: string) => {
  await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
  git(root, "init", "-q", "-b", "main");
  await NodeFSP.writeFile(NodePath.join(root, "README.md"), "# Review\n");
  await NodeFSP.writeFile(NodePath.join(root, "src", "a.ts"), "export const a = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base commit");
  const base = git(root, "rev-parse", "HEAD");
  await NodeFSP.writeFile(NodePath.join(root, "src", "a.ts"), "export const a = 2;\n");
  git(root, "commit", "-q", "-am", "head commit");
  return { root, base, head: git(root, "rev-parse", "HEAD") };
};

interface FixtureOptions {
  /** Leaves out the verdict token store, as a host without managed review would. */
  readonly withoutVerdictTokens?: boolean;
  /** Makes the project a real Git repository that reviews can pin. */
  readonly repo?: boolean;
}

const fixture = Effect.fn("ManagedLaunchHttpTest.fixture")(function* (
  maxConcurrentLaunches = 1,
  onDisk = false,
  peer?: PeerMcpClient["Service"],
  options: FixtureOptions = {},
) {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "managed-launch-http-"))),
    // Review worktrees are read-only; restore write access so the directory can be removed.
    (path) =>
      ReviewWorktree.makeTreeWritable(path).pipe(
        Effect.ignore,
        Effect.andThen(Effect.promise(() => NodeFSP.rm(path, { force: true, recursive: true }))),
      ),
  );
  const repo = options.repo
    ? yield* Effect.promise(() => makeRepo(NodePath.join(directory, "repo")))
    : undefined;
  const workspaceRoot = repo?.root ?? directory;
  let docsSandbox = false;
  const policyFile = NodePath.join(directory, "policy.json");
  const keyFile = NodePath.join(directory, "key.json");
  const sidecar = NodePath.join(directory, "epoch.json");
  yield* Effect.promise(() =>
    Promise.all([
      NodeFSP.writeFile(
        policyFile,
        JSON.stringify({
          keys: { [ledger.kid]: ledger.publicKeyBase64Url },
          projects: {
            [projectId]: {
              activeKeyIds: [ledger.kid],
              maxConcurrentLaunches,
              requireStartGrantForBeads: true,
            },
          },
        }),
      ),
      NodeFSP.writeFile(
        keyFile,
        JSON.stringify({
          kid: host.kid,
          privateKeySeed: Buffer.from(host.seedHex, "hex").toString("base64url"),
        }),
        { mode: 0o600 },
      ),
    ]),
  );
  const appThreads = new Map<ThreadId, OrchestrationV2AppThread>();
  const nowMs = yield* Clock.currentTimeMillis;
  const now = DateTime.makeUnsafe(nowMs);
  const ledgers = Layer.mergeAll(
    onDisk
      ? Sqlite.layerFromPath(NodePath.join(directory, "statev2.sqlite")).pipe(
          Layer.provide(NodeServices.layer),
        )
      : Sqlite.layerMemory,
    Layer.succeed(ServerEnvironmentIdentity, { getEnvironmentId: Effect.succeed(environmentId) }),
    Layer.effect(
      ServerConfig,
      Effect.map(ServerConfig, (config) => ({
        ...config,
        managedLaunchPolicyFile: policyFile,
        managedLaunchStoreEpochFile: sidecar,
        managedLaunchClaimKeyFile: keyFile,
      })),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(directory, directory)),
      Layer.provide(NodeServices.layer),
    ),
  );
  const ledgerContext = yield* Layer.build(
    projectionStoreLayer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provideMerge(ledgers)),
  );
  const sql = Context.get(ledgerContext, SqlClient.SqlClient);
  const projections = Context.get(ledgerContext, ProjectionStoreV2);
  const busyThreads = new Set<ThreadId>();
  const projectionMock = Layer.mock(ProjectionStoreV2)({
    getThreadTitles: projections.getThreadTitles,
    hasPendingDelegationExitWork: projections.hasPendingDelegationExitWork,
    getThreadRecords: projections.getThreadRecords,
    getThread: (threadId) => {
      const thread = appThreads.get(threadId);
      return thread === undefined
        ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
        : Effect.succeed(thread);
    },
    findThread: (threadId) => Effect.succeed(appThreads.get(threadId) ?? null),
  });
  const boundary = Layer.mergeAll(
    projectionMock,
    Layer.mock(ThreadLaunchService)({
      launch: Effect.fn("ManagedLaunchHttpTest.launch")(function* (input) {
        const bead = (yield* ManagedLaunchCreation)?.stamp.beadId;
        if (bead === "bead-transient") {
          return yield* new ThreadLaunchError({
            operation: "create-thread",
            cause: "private diagnostic",
            commandId: input.commandId,
            projectId,
          });
        }
        if (bead === "bead-provider-disabled") {
          return yield* new ThreadManagementProviderInstanceDisabledError({
            projectId,
            instanceId: providerInstanceId,
          });
        }
        const creation = yield* ManagedLaunchCreation;
        assert.isDefined(creation);
        const thread = {
          id: creation.threadId,
          title: input.title,
          projectId,
          providerInstanceId,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          ...(input.workspaceStrategy.type === "existing_worktree"
            ? { branch: null, worktreePath: input.workspaceStrategy.worktreePath }
            : input.workspaceStrategy.type === "root" || bead === "bead-slow"
              ? { branch: null, worktreePath: null }
              : { branch: "example-branch", worktreePath: directory }),
          lineage: creation.lineage ?? {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: creation.threadId,
          },
          activeProviderThreadId: null,
          archivedAt: null,
          deletedAt: null,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          settledAt: null,
          lastVisitedAt: null,
          settledOverride: null,
          managedLaunch: creation.stamp,
          ...(creation.delegatedFrom === undefined
            ? {}
            : { delegatedFrom: creation.delegatedFrom }),
        } satisfies OrchestrationV2AppThread;
        yield* projections
          .apply({
            id: EventId.make(`created:${thread.id}`),
            type: "thread.created",
            threadId: thread.id,
            occurredAt: now,
            payload: {
              ...thread,
              beadId: creation.stamp.beadId,
              dispatchRequestId: creation.stamp.dispatchRequestId,
            },
          })
          .pipe(Effect.orDie);
        appThreads.set(thread.id, thread);
        return {
          threadId: thread.id,
          projection: emptyProjection({ payload: thread, occurredAt: now }),
          resumed: false,
        };
      }),
    }),
    Layer.mock(ThreadManagementService)({
      sealDelegation: Effect.fn("ManagedLaunchHttpTest.sealDelegation")(function* ({
        threadId,
        onlyIfSettledOrArchived,
      }) {
        if (busyThreads.has(threadId)) {
          return yield* new OrchestratorDelegationFenceError({ threadId, code: "thread_busy" });
        }
        const thread = appThreads.get(threadId);
        assert.isDefined(thread);
        if (thread.pinnedAt != null && thread.delegationSealedAt == null) {
          return yield* new OrchestratorDelegationFenceError({ threadId, code: "pinned" });
        }
        if (
          thread.delegationSealedAt == null &&
          (yield* hasDelegationSealBlocker(projections, threadId).pipe(Effect.orDie))
        ) {
          return yield* new OrchestratorDelegationFenceError({ threadId, code: "thread_busy" });
        }
        if (onlyIfSettledOrArchived === true && thread.delegationSealedAt == null) {
          const [row] = yield* sql<{ readonly reclaimable: number }>`
            SELECT (archived_at IS NOT NULL OR json_extract(payload_json, '$.settledAt') IS NOT NULL) AS reclaimable
            FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
          `.pipe(Effect.orDie);
          if (row?.reclaimable !== 1) {
            return yield* new OrchestratorDelegationFenceError({ threadId, code: "thread_busy" });
          }
        }
        const sealedAt = thread.delegationSealedAt ?? now;
        appThreads.set(threadId, { ...thread, delegationSealedAt: sealedAt });
        const iso = DateTime.formatIso(sealedAt);
        yield* sql`UPDATE orchestration_v2_projection_threads SET delegation_sealed_at = ${iso} WHERE thread_id = ${threadId}`.pipe(
          Effect.orDie,
        );
        return { threadId, sealedAt: iso };
      }),
    }),
    Layer.mock(ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                title: "Example",
                workspaceRoot,
                scripts: [],
                defaultModelSelection: null,
                createdAt: DateTime.formatIso(now),
                updatedAt: DateTime.formatIso(now),
                deletedAt: null,
              })
            : Option.none(),
        ),
    }),
    Layer.mock(ProviderRegistry)({
      getProviders: Effect.succeed(
        instanceIds.map((instanceId) => ({
          instanceId,
          driver: ProviderDriverKind.make(instanceId === unsupportedId ? "cursor" : "claudeAgent"),
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: DateTime.formatIso(now),
          models: [
            {
              slug: "example-model",
              name: "Example",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select",
                    options: [{ id: "high", label: "High" }],
                  },
                  ...(instanceId !== poolId
                    ? []
                    : [
                        {
                          id: "fastMode",
                          label: "Fast",
                          type: "boolean" as const,
                        },
                      ]),
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        })),
      ),
    }),
    Layer.succeed(BaseShaResolver, (_cwd, input) =>
      Effect.succeed(input.baseSha !== "0".repeat(40)),
    ),
    Layer.succeed(ReviewSandboxProbe, () => Effect.sync(() => docsSandbox)),
    Layer.mock(ServerSettingsService)({
      getCachedSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          instanceIds.map((id) => [
            id,
            {
              driver: ProviderDriverKind.make(id === unsupportedId ? "cursor" : "claudeAgent"),
              enabled: true,
              ...(id === poolId ? { config: { autoPoolMemberIds: [accountId] } } : {}),
            },
          ]),
        ),
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [disabledId]: { enabled: false } } },
        },
      }),
    }),
    Layer.mock(ProviderAdapterRegistryV2)({
      get: (instanceId) =>
        Effect.succeed({
          ...(instanceId === unsupportedId ? {} : { supportsClaimProcessEnvironment: true }),
          ...(instanceId === unsupportedId || instanceId === implementOnlyId
            ? {}
            : { supportsReviewReadOnlyProfile: true }),
          ...(instanceId !== poolId
            ? {}
            : {
                previewPoolSelection: (modelSelection: ModelSelection) =>
                  Effect.succeed({ accountRef: accountId, modelSelection }),
              }),
        } as never),
    }),
  );
  const services = layer.pipe(
    Layer.provideMerge(boundary),
    Layer.provideMerge(
      options.withoutVerdictTokens === true
        ? StoreEpoch.layer
        : Layer.merge(StoreEpoch.layer, ReviewVerdictTokens.layer),
    ),
    Layer.provideMerge(Layer.succeedContext(ledgerContext)),
  );
  const auth = Layer.mock(EnvironmentAuth)({
    authenticateHttpRequest: (request) => {
      const token = request.headers.authorization?.slice(7) ?? "";
      const granted =
        token === "launch" || token === "read" || token === "operate" ? scopes[token] : undefined;
      return granted === undefined
        ? Effect.fail(new ServerAuthInvalidCredentialError({}))
        : Effect.succeed({
            sessionId: AuthSessionId.make("test-session"),
            subject: "test",
            method: "bearer-access-token",
            scopes: granted,
          });
    },
  });
  const registry = yield* mcpRegistryTesting.make({ now: () => nowMs }).pipe(
    Effect.provideService(
      ServerEnvironment,
      ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.die("unused"),
      }),
    ),
    Effect.provideService(
      HttpServer.HttpServer,
      HttpServer.HttpServer.of({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
        serve: () => Effect.void,
      }),
    ),
    Effect.provide(NodeCrypto.layer),
  );
  const session = Layer.succeed(McpSessionRegistry, registry);
  const runtime = yield* Layer.build(
    peer === undefined
      ? services
      : services.pipe(Layer.provide(Layer.succeed(PeerMcpClient, peer))),
  );
  const initial = yield* StoreEpoch.StoreEpochService.pipe(
    Effect.flatMap((epochs) => epochs.reconcileOnStartup()),
    Effect.provide(runtime),
  );
  const app = ManagedLaunchHttp.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(Layer.succeedContext(runtime), auth, session)),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeHttpPlatform.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));

  const send = (
    method: string,
    suffix: string,
    token?: string,
    body?: unknown,
    rawBody?: string,
    {
      remoteAddress = "127.0.0.1",
      forwardedFor,
    }: { remoteAddress?: string; forwardedFor?: string } = {},
  ) =>
    Effect.promise(async () => {
      const response = await handler(
        Object.assign(
          new Request(`http://localhost${prefix}${suffix}`, {
            method,
            headers: {
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
              ...(forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor }),
            },
            ...(rawBody !== undefined
              ? { body: rawBody }
              : body === undefined
                ? {}
                : { body: JSON.stringify(body) }),
          }),
          { remoteAddress },
        ),
      );
      return { status: response.status, body: parseJson(await response.text()) };
    });
  const request = (
    id: string,
    changes: Partial<ManagedLaunchDaemonDigestRequest> = {},
    epoch = initial.storeEpoch,
    brief = "Implement the example change.",
  ) => {
    const payload = {
      schemaVersion: 1,
      launchKind: "implement",
      projectId,
      dispatchRequestId: id,
      beadId: `bead-${id}`,
      briefSha256: Signing.sha256Prefixed(brief),
      baseSha: "1".repeat(40),
      routePolicy: { preferred: [{ providerInstanceId, model: "example-model" }] },
      startDeadline: "2099-01-01T00:00:00Z",
      ...changes,
    } satisfies ManagedLaunchDaemonDigestRequest;
    return {
      ...payload,
      brief,
      startGrant: Signing.signManagedLaunchEnvelope({
        kind: ManagedLaunchStartGrantKind,
        kid: ledger.kid,
        privateKeySeed: Buffer.from(ledger.seedHex, "hex"),
        payload: {
          ledgerId: "example-ledger",
          projectId,
          environmentId,
          storeEpoch: epoch,
          launchPath: "daemon",
          beadId: payload.beadId,
          dispatchRequestId: payload.dispatchRequestId,
          startDeadline: payload.startDeadline,
          issuedAt: DateTime.formatIso(now),
          payloadDigest: Signing.computeDaemonPayloadDigest(payload),
        },
      }),
    };
  };
  const reviewRequest = (
    id: string,
    changes: Partial<ManagedLaunchReviewDigestRequest> = {},
    signing: {
      readonly epoch?: string;
      readonly brief?: string;
      readonly verdictToken?: string;
    } = {},
  ) => {
    const brief = signing.brief ?? "Review the example change.";
    const payload = {
      schemaVersion: 1,
      launchKind: "review",
      projectId,
      dispatchRequestId: id,
      beadId: `bead-${id}`,
      executionProfile: "read_only",
      reviewSubject: {
        handoffCommit: repo?.head ?? "1".repeat(40),
        handoffRev: 3,
        reviewDepth: "deep",
        comparisonBaseSha: repo?.base ?? "2".repeat(40),
      },
      packetDigest: Signing.sha256Prefixed("Example review packet."),
      briefSha256: Signing.sha256Prefixed(brief),
      routePolicy: { preferred: [{ providerInstanceId, model: "example-model" }] },
      startDeadline: "2099-01-01T00:00:00Z",
      verdictDeadline: "2099-01-02T00:00:00Z",
      ...changes,
    } satisfies ManagedLaunchReviewDigestRequest;
    const subject = payload.reviewSubject;
    return {
      ...payload,
      brief,
      verdictToken: signing.verdictToken ?? `verdict-token-${id}-secret`,
      startGrant: Signing.signManagedLaunchEnvelope({
        kind: ManagedLaunchReviewStartGrantKind,
        kid: ledger.kid,
        privateKeySeed: Buffer.from(ledger.seedHex, "hex"),
        payload: {
          ledgerId: "example-ledger",
          projectId,
          environmentId,
          storeEpoch: signing.epoch ?? initial.storeEpoch,
          launchPath: "daemon",
          beadId: payload.beadId,
          dispatchRequestId: payload.dispatchRequestId,
          handoffCommit: subject.handoffCommit,
          handoffRev: subject.handoffRev,
          reviewDepth: subject.reviewDepth,
          executionProfile: payload.executionProfile,
          startDeadline: payload.startDeadline,
          verdictDeadline: payload.verdictDeadline,
          issuedAt: DateTime.formatIso(now),
          payloadDigest: Signing.computeReviewPayloadDigest(payload),
        },
      }),
    };
  };
  /** The review MCP toolkit over this fixture's threads and verdict token store. */
  const reviewTools = Effect.fnUntraced(function* () {
    const projection = Context.get(yield* Layer.build(projectionMock), ProjectionStoreV2);
    const toolkit = yield* ReviewToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer).pipe(
          Layer.provide(Layer.succeedContext(Context.add(runtime, ProjectionStoreV2, projection))),
        ),
      ),
    );
    const calls: Array<ReviewHandlers.ReviewVerdictCommand> = [];
    const executor = (command: ReviewHandlers.ReviewVerdictCommand) =>
      Effect.sync(() => {
        calls.push(command);
        return { exitCode: 0, stdout: "accepted", stderr: "" };
      });
    const call = <Name extends keyof typeof ReviewToolkit.tools>(
      threadId: ThreadId,
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      Effect.gen(function* () {
        const reviewProfile = managedSessionProfile(appThreads.get(threadId)?.managedLaunch);
        assert.isDefined(reviewProfile);
        const { config } = yield* registry.issue({ threadId, providerInstanceId, reviewProfile });
        const resolved = yield* registry.resolve(
          config.authorizationHeader.slice("Bearer ".length),
        );
        assert.isDefined(resolved);
        assert.isTrue(resolved.thread.reviewOnly);
        assert.deepEqual(resolved.capabilities, new Set(["review"]));
        return yield* toolkit.handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown>),
          Effect.provideService(McpInvocationContext.McpInvocationContext, resolved),
          Effect.provideService(ReviewHandlers.ReviewVerdictExecutor, executor),
        );
      });
    return { call, calls };
  });
  const watermark = Effect.promise(async () => parseJson(await NodeFSP.readFile(sidecar, "utf8")));
  return {
    send,
    registry,
    request,
    reviewRequest,
    reviewTools,
    repo,
    directory,
    tokens: Context.getOption(runtime, ReviewVerdictTokens.ReviewVerdictTokenStore),
    setDocsSandbox: (available: boolean) => {
      docsSandbox = available;
    },
    initial,
    appThreads,
    projections,
    sql,
    runtime,
    busyThreads,
    watermark,
    reconcileWithPeer: Effect.fnUntraced(function* (peer: PeerMcpClient["Service"]) {
      const afterRestart = yield* Layer.build(
        services.pipe(Layer.provide(Layer.succeed(PeerMcpClient, peer))),
      );
      yield* Context.get(afterRestart, ManagedLaunchService).reconcileRemoteParents();
    }),
  };
});

it.effect(
  "retries an unacknowledged remote parent registration without relaunching the worker",
  () =>
    Effect.gen(function* () {
      const { send, request, sql, reconcileWithPeer, appThreads } = yield* fixture();
      const parentEnvironmentId = EnvironmentId.make("example-parent-environment");
      const parentThreadId = ThreadId.make("example-remote-parent");
      const signed = request("remote-registration", { parentEnvironmentId, parentThreadId });
      const created = yield* send("POST", "", "launch", signed);
      assert.equal(created.status, 201);
      const childThreadId = ThreadId.make(String(created.body.threadId));
      const [persisted] = yield* sql<{ pending: number }>`
      SELECT json_extract(payload_json, '$.remoteParentPending') AS pending
      FROM managed_launch_requests WHERE dispatch_request_id = 'remote-registration'
    `;
      assert.equal(persisted?.pending, 1);

      type OutboundCall = Omit<
        Pick<Parameters<PeerMcpClient["Service"]["call"]>[0], "arguments" | "sender" | "tool">,
        "sender"
      > & { sender: Parameters<PeerMcpClient["Service"]["call"]>[0]["sender"] };
      const first = yield* Deferred.make<OutboundCall>();
      const second = yield* Deferred.make<OutboundCall>();
      const peer: PeerMcpClient["Service"] = {
        call: (input) =>
          Effect.gen(function* () {
            assert.equal(input.environmentId, parentEnvironmentId);
            const { tool, sender, arguments: args } = input;
            if (yield* Deferred.succeed(first, { tool, sender, arguments: args })) {
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "The linked environment is temporarily unavailable.",
              });
            }
            yield* Deferred.succeed(second, { tool, sender, arguments: args });
            return { taskId: "example-registered-task" } as never;
          }),
      };
      yield* reconcileWithPeer(peer);
      const outbound = yield* Deferred.await(first);
      assert.equal(outbound.tool, "t3_managed_subagent_register");
      assert.deepInclude(outbound.sender, { environmentId, threadId: childThreadId });
      assert.include(outbound.arguments, {
        parentThreadId,
        childThreadId,
        dispatchRequestId: "remote-registration",
      });
      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(yield* Deferred.await(second), outbound);

      const replay = yield* send("POST", "", "launch", signed);
      assert.equal(replay.status, 200);
      assert.equal(replay.body.threadId, childThreadId);
      assert.equal(appThreads.size, 1);
    }),
);

it.effect("replays an exhausted remote registration once the parent has a return link", () =>
  Effect.gen(function* () {
    let attempts = 0;
    let returnLink = false;
    const retried = yield* Deferred.make<void>();
    const acknowledge = yield* Deferred.make<void>();
    const { request, sql, appThreads, runtime } = yield* fixture(1, false, {
      call: () =>
        Effect.gen(function* () {
          attempts++;
          if (!returnLink) {
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "Managed subagent registration requires a usable return link to the child environment.",
            });
          }
          yield* Deferred.succeed(retried, undefined);
          yield* Deferred.await(acknowledge);
          return { taskId: "example-registered-task" } as never;
        }),
    });
    const signed = request("exhausted-registration", {
      parentEnvironmentId: EnvironmentId.make("example-parent-environment"),
      parentThreadId: ThreadId.make("example-remote-parent"),
    });
    const launch = Context.get(runtime, ManagedLaunchService).create(signed);
    const pending = sql<{ pending: number | null }>`
      SELECT json_extract(payload_json, '$.remoteParentPending') AS pending
      FROM managed_launch_requests WHERE dispatch_request_id = 'exhausted-registration'
    `;
    const created = yield* launch;
    assert.include(created, { created: true, result: "started" });
    yield* TestClock.adjust("1 hour");
    assert.equal(attempts, 13);
    assert.equal((yield* pending)[0]?.pending, 1);

    returnLink = true;
    const replay = yield* launch;
    assert.include(replay, {
      created: false,
      result: "started",
      threadId: Reflect.get(created, "threadId"),
    });
    yield* Deferred.await(retried);
    assert.include(yield* launch, { created: false });
    assert.equal((yield* pending)[0]?.pending, 1);
    yield* Deferred.succeed(acknowledge, undefined);
    yield* TestClock.adjust(1);
    assert.equal((yield* pending)[0]?.pending, null);
    assert.equal(attempts, 14);
    assert.equal(appThreads.size, 1);
  }),
);

it.effect("chooses the first permitted arm and resolves the pool without a receipt", () =>
  Effect.gen(function* () {
    const { send, request, initial, appThreads } = yield* fixture();
    const arm = (instance: ProviderInstanceId) => ({
      providerInstanceId: instance,
      model: "example-model",
    });
    const preferred = [
      arm(accountId),
      arm(disabledId),
      arm(unsupportedId),
      { ...arm(poolId), serviceTier: "fast" as const },
      arm(providerInstanceId),
    ];
    const resolve = (routePolicy: ManagedLaunchDaemonDigestRequest["routePolicy"]) =>
      send("POST", "/resolve", "read", { projectId, routePolicy, storeEpoch: initial.storeEpoch });
    const fallback = yield* resolve({ preferred, fastMode: true, maxServiceTier: "standard" });
    assert.equal(fallback.status, 200);
    assert.deepInclude(fallback.body.realizedRoute, arm(providerInstanceId));
    const poolPolicy = {
      preferred,
      fastMode: true,
      maxServiceTier: "fast" as const,
      allowedProviders: [poolId],
    };
    const pool = yield* resolve(poolPolicy);
    assert.equal(pool.status, 200);
    const resolved = yield* decodeResolveResponse(pool.body);
    assert.deepInclude(resolved.realizedRoute, {
      ...arm(poolId),
      poolInstanceId: poolId,
      accountRef: accountId,
      serviceTier: "fast",
      autoPoolThreadClass: "ephemeral",
    });
    const refused = yield* resolve({ ...poolPolicy, fastMode: false });
    assert.equal(refused.body.code, "route_unavailable");
    assert.equal((yield* send("GET", "/capabilities", "read")).body.highWaterLaunchSeq, 0);
    assert.equal(appThreads.size, 0);
    const created = yield* send(
      "POST",
      "",
      "launch",
      request("pool-root", { routePolicy: poolPolicy }),
    );
    assert.equal(created.status, 201);
    const read = yield* send("GET", "/pool-root", "read");
    assert.equal(read.status, 200);
    for (const body of [created.body, read.body]) {
      const decoded = yield* decodeReadResponse(body);
      assert.equal(decoded.result, "started");
      if (decoded.result !== "started") return assert.fail("Expected a started launch");
      assert.deepInclude(decoded.realizedRoute, {
        ...arm(poolId),
        poolInstanceId: poolId,
        autoPoolThreadClass: "ephemeral",
      });
    }
    const recorded = yield* send("POST", "/resolve", "read", {
      dispatchRequestId: "pool-root",
      storeEpoch: initial.storeEpoch,
    });
    assert.equal(recorded.status, 200);
    const recordedRoute = yield* decodeResolveResponse(recorded.body);
    assert.deepEqual(recordedRoute.realizedRoute, read.body.realizedRoute);
    const root = appThreads.get(ThreadId.make(String(created.body.threadId)));
    assert.equal(root?.managedLaunch?.autoPoolThreadClass, "ephemeral");
    assert.equal(root?.lineage.parentThreadId, null);
    assert.equal(root?.modelSelection.options?.find(({ id }) => id === "fastMode")?.value, true);
  }),
);

it.effect("authenticates, resolves without writing, creates, replays, and seals", () =>
  Effect.gen(function* () {
    const { send, request, initial, appThreads, busyThreads } = yield* fixture();
    const first = request("first");
    assert.equal((yield* send("POST", "", undefined, first)).status, 401);
    assert.equal((yield* send("POST", "", "operate", first)).status, 403);
    assert.equal((yield* send("GET", "/capabilities", "launch")).status, 403);
    const capabilities = yield* send("GET", "/capabilities", "read");
    assert.equal(capabilities.status, 200);
    assert.equal(capabilities.body.schemaVersion, 1);
    assert.deepEqual(capabilities.body.capabilities, [
      "managed_launch",
      "managed_launch_parent_title",
      "managed_launch_background",
      "managed_launch_review",
      "managed_launch_review_parent",
      "managed_launch_review_readonly_profile",
      "managed_launch_review_worktree_full_access_profile",
    ]);
    assert.deepEqual(capabilities.body.reviewProfiles, ["read_only", "worktree_full_access"]);
    for (const peer of [{ remoteAddress: "192.0.2.1" }, { forwardedFor: "192.0.2.1" }]) {
      const remote = yield* send("GET", "/capabilities", "read", undefined, undefined, peer);
      assert.equal(remote.status, 200);
      assert.deepEqual(remote.body.capabilities, [
        "managed_launch",
        "managed_launch_parent_title",
        "managed_launch_review",
        "managed_launch_review_parent",
        "managed_launch_review_readonly_profile",
        "managed_launch_review_worktree_full_access_profile",
      ]);
    }
    assert.equal(capabilities.body.restartSuppression, "grant_backed");
    const resolution = yield* send("POST", "/resolve", "read", {
      projectId,
      routePolicy: first.routePolicy,
      storeEpoch: initial.storeEpoch,
    });
    assert.equal(resolution.status, 200);
    assert.deepEqual((yield* send("GET", "/first", "read")).body, {
      dispatchRequestId: "first",
      result: "unknown",
      storeEpoch: initial.storeEpoch,
      maxEventSequence: 0,
    });
    assert.equal((yield* send("GET", "/capabilities", "read")).body.highWaterLaunchSeq, 0);
    const launched = yield* send("POST", "", "launch", first);
    assert.equal(launched.status, 201);
    assert.equal(appThreads.size, 1);
    assert.deepEqual(yield* send("POST", "", "launch", first), {
      status: 200,
      body: launched.body,
    });
    assert.equal(
      (yield* send("POST", "", "launch", request("first", {}, initial.storeEpoch, "Changed brief")))
        .body.code,
      "request_mismatch",
    );
    assert.equal((yield* send("POST", "", "launch", request("second"))).body.code, "launch_cap");
    assert.equal((yield* send("GET", "/second", "read")).body.result, "unknown");
    const threadId = ThreadId.make(String(launched.body.threadId));
    busyThreads.add(threadId);
    const busy = yield* send("POST", "/first/fence", "launch");
    assert.equal(busy.status, 409);
    assert.equal(busy.body.code, "thread_busy");
    assert.isUndefined(appThreads.get(threadId)?.delegationSealedAt);
    busyThreads.delete(threadId);
    const conflicting = yield* send(
      "POST",
      "",
      "launch",
      request("conflict", { beadId: first.beadId }),
    );
    assert.equal(conflicting.body.code, "bead_already_active");
    assert.equal(conflicting.body.conflictingDispatchRequestId, "first");
    assert.equal(conflicting.body.conflictingThreadId, threadId);
    assert.equal((yield* send("GET", "/conflict", "read")).body.result, "never_started");
    const thread = appThreads.get(threadId)!;
    appThreads.set(threadId, { ...thread, pinnedAt: yield* DateTime.now });
    const pinned = yield* send("POST", "/first/fence", "launch");
    assert.equal(pinned.status, 409);
    assert.equal(pinned.body.code, "pinned");
    assert.isUndefined(appThreads.get(threadId)?.delegationSealedAt);
    appThreads.set(threadId, thread);
    const sealed = yield* send("POST", "/first/fence", "launch");
    assert.equal(sealed.status, 200);
    assert.equal(sealed.body.threadState, "sealed");
    assert.deepEqual(yield* send("POST", "/first/fence", "launch"), sealed);
  }),
);

it.effect(
  "seals and reclaims settled or archived idle threads when enforcing bead and launch-cap leases",
  () =>
    Effect.gen(function* () {
      const { send, request, sql, appThreads, busyThreads } = yield* fixture(1);
      const first = yield* send("POST", "", "launch", request("settled-1", { beadId: "bead-r1" }));
      assert.equal(first.status, 201);
      const firstThreadId = ThreadId.make(String(first.body.threadId));
      const iso = "2026-12-20T12:56:31.018Z";

      // Settled threads whose seal is refused (busy or pinned) stay unsealed and hold both leases.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id = ${firstThreadId}
      `;
      busyThreads.add(firstThreadId);
      assert.equal(
        (yield* send("POST", "", "launch", request("settled-busy", { beadId: "bead-r1" }))).body
          .code,
        "bead_already_active",
      );
      assert.equal(
        (yield* send("POST", "", "launch", request("settled-busy-cap", { beadId: "bead-other" })))
          .body.code,
        "launch_cap",
      );
      assert.isUndefined(appThreads.get(firstThreadId)?.delegationSealedAt);
      busyThreads.delete(firstThreadId);

      const firstThread = appThreads.get(firstThreadId)!;
      appThreads.set(firstThreadId, { ...firstThread, pinnedAt: yield* DateTime.now });
      assert.equal(
        (yield* send("POST", "", "launch", request("settled-pinned", { beadId: "bead-r1" }))).body
          .code,
        "bead_already_active",
      );
      assert.equal(
        (yield* send("POST", "", "launch", request("settled-pinned-cap", { beadId: "bead-other" })))
          .body.code,
        "launch_cap",
      );
      assert.isUndefined(appThreads.get(firstThreadId)?.delegationSealedAt);
      appThreads.set(firstThreadId, firstThread);

      // Once idle and unpinned, reclamation seals the settled thread before admitting the next launch.
      const second = yield* send("POST", "", "launch", request("settled-2", { beadId: "bead-r1" }));
      assert.equal(second.status, 201);
      const secondThreadId = ThreadId.make(String(second.body.threadId));
      assert.notEqual(secondThreadId, firstThreadId);
      assert.isDefined(appThreads.get(firstThreadId)?.delegationSealedAt);
      assert.equal((yield* send("GET", "/settled-1", "read")).body.threadState, "sealed");

      // Archived idle threads are likewise sealed and reclaimed on both bead and launch-cap checks.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET archived_at = ${iso}
        WHERE thread_id = ${secondThreadId}
      `;
      const third = yield* send("POST", "", "launch", request("archived-3", { beadId: "bead-r1" }));
      assert.equal(third.status, 201);
      const thirdThreadId = ThreadId.make(String(third.body.threadId));
      assert.notEqual(thirdThreadId, secondThreadId);
      assert.isDefined(appThreads.get(secondThreadId)?.delegationSealedAt);

      // Cap reclamation seals a settled thread for another bead when maxConcurrentLaunches is hit.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id = ${thirdThreadId}
      `;
      const capReclaimed = yield* send(
        "POST",
        "",
        "launch",
        request("cap-reclaimed-4", { beadId: "bead-other" }),
      );
      assert.equal(capReclaimed.status, 201);
      assert.isDefined(appThreads.get(thirdThreadId)?.delegationSealedAt);
      assert.equal((yield* send("GET", "/archived-3", "read")).body.threadState, "sealed");
    }),
);

it.effect(
  "does not seal unrelated settled threads while under maxConcurrentLaunches, and revokes review tokens when reclaiming",
  () =>
    Effect.gen(function* () {
      const { send, request, reviewRequest, sql, appThreads, tokens } = yield* fixture(
        2,
        false,
        undefined,
        { repo: true },
      );
      const store = Option.getOrThrow(tokens);
      const iso = "2026-12-20T12:56:31.018Z";

      const signedReview = reviewRequest("review-settled-1", { beadId: "bead-review-reclaim" });
      const review = yield* send("POST", "", "launch", signedReview);
      assert.equal(review.status, 201);
      const reviewThreadId = ThreadId.make(String(review.body.threadId));
      assert.equal(
        (yield* store.getByThread(reviewThreadId))?.verdictToken,
        signedReview.verdictToken,
      );

      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id = ${reviewThreadId}
      `;

      // Under cap (2), a different bead does not touch the settled review thread or its token.
      const unrelated = yield* send(
        "POST",
        "",
        "launch",
        request("under-cap-other", { beadId: "bead-unrelated" }),
      );
      assert.equal(unrelated.status, 201);
      const unrelatedThreadId = ThreadId.make(String(unrelated.body.threadId));
      assert.isUndefined(appThreads.get(reviewThreadId)?.delegationSealedAt);
      assert.equal(
        (yield* store.getByThread(reviewThreadId))?.verdictToken,
        signedReview.verdictToken,
      );

      // At cap (2) with an older settled review and a newer settled implementation, replacing the
      // implementation credits its own reclamation first and leaves the older review unsealed.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id = ${unrelatedThreadId}
      `;
      const replacedUnrelated = yield* send(
        "POST",
        "",
        "launch",
        request("replace-newer-impl", { beadId: "bead-unrelated" }),
      );
      assert.equal(replacedUnrelated.status, 201);
      assert.isDefined(appThreads.get(unrelatedThreadId)?.delegationSealedAt);
      assert.isUndefined(appThreads.get(reviewThreadId)?.delegationSealedAt);
      assert.equal(
        (yield* store.getByThread(reviewThreadId))?.verdictToken,
        signedReview.verdictToken,
      );

      // Re-launching the review bead reclaims, seals, and revokes the old review's verdict token.
      const replacement = yield* send(
        "POST",
        "",
        "launch",
        reviewRequest("review-settled-2", { beadId: "bead-review-reclaim" }),
      );
      assert.equal(replacement.status, 201);
      assert.isDefined(appThreads.get(reviewThreadId)?.delegationSealedAt);
      assert.isUndefined(yield* store.getByThread(reviewThreadId));
    }),
);

/** Records of one managed thread's work, as the projection stores them. */
const threadRecords = (threadId: ThreadId, now: DateTime.Utc, ordinal = 1) => {
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  const rootNodeId = NodeId.make(`node:${threadId}:root`);
  const driver = ProviderDriverKind.make("codex");
  const scope = { threadId, runId, occurredAt: now };
  let sequence = 0;
  const eventId = () => EventId.make(`event:${runId}:${++sequence}`);
  return {
    run: (status: OrchestrationV2Run["status"]): OrchestrationV2DomainEvent => ({
      ...scope,
      id: eventId(),
      type: "run.updated",
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "example-model" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${threadId}`),
        rootNodeId,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        checkpointId: null,
        contextHandoffId: null,
      },
    }),
    node: (
      kind: OrchestrationV2ExecutionNode["kind"],
      status: OrchestrationV2ExecutionNode["status"],
      id: string = kind,
    ): OrchestrationV2DomainEvent => ({
      ...scope,
      id: eventId(),
      type: "node.updated",
      payload: {
        id: NodeId.make(`node:${threadId}:${id}`),
        threadId,
        runId,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind,
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    }),
    request: (status: OrchestrationV2RuntimeRequest["status"]): OrchestrationV2DomainEvent => ({
      ...scope,
      id: eventId(),
      type: "runtime-request.updated",
      payload: {
        id: RuntimeRequestId.make(`request:${threadId}`),
        nodeId: NodeId.make(`node:${threadId}:user_input_request`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status,
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: status === "pending" ? null : now,
      },
    }),
    item: (
      item:
        | { readonly type: "command_execution"; readonly input: string }
        | { readonly type: "dynamic_tool"; readonly toolName: string; readonly input: unknown }
        | { readonly type: "todo_list" }
        | { readonly type: "user_input_request" },
      status: OrchestrationV2TurnItem["status"],
      nodeKind: OrchestrationV2ExecutionNode["kind"],
    ): OrchestrationV2DomainEvent => {
      const base = {
        id: TurnItemId.make(`item:${threadId}:${item.type}`),
        threadId,
        runId,
        nodeId: NodeId.make(`node:${threadId}:${nodeKind}`),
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
      };
      return {
        ...scope,
        id: eventId(),
        type: "turn-item.updated",
        payload:
          item.type === "todo_list"
            ? { ...base, ...item, planId: PlanId.make(`plan:${threadId}`), steps: [] }
            : item.type === "user_input_request"
              ? {
                  ...base,
                  ...item,
                  requestId: RuntimeRequestId.make(`request:${threadId}`),
                  questions: [],
                }
              : { ...base, ...item },
      };
    },
    subagent: (status: OrchestrationV2Subagent["status"]): OrchestrationV2DomainEvent => ({
      ...scope,
      id: eventId(),
      type: "subagent.updated",
      payload: {
        id: NodeId.make(`node:${threadId}:subagent`),
        threadId,
        runId,
        parentNodeId: rootNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Look around",
        title: null,
        model: null,
        status,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    }),
    providerThread: (
      pendingBackgroundTasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
    ): OrchestrationV2DomainEvent => ({
      threadId,
      occurredAt: now,
      id: eventId(),
      type: "provider-thread.updated",
      payload: {
        id: ProviderThreadId.make(`provider-thread:${threadId}`),
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks,
        createdAt: now,
        updatedAt: now,
      },
    }),
  };
};

it.effect("read, fence and reclaim agree on what holds a managed thread", () =>
  Effect.gen(function* () {
    const { send, request, sql, projections, appThreads } = yield* fixture(2);
    const iso = "2026-12-20T12:56:31.018Z";
    const apply = (...events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.forEach(events, projections.apply, { discard: true });
    const launchSettled = Effect.fnUntraced(function* (id: string) {
      const launched = yield* send("POST", "", "launch", request(id, { beadId: `bead-${id}` }));
      assert.equal(launched.status, 201);
      const threadId = ThreadId.make(String(launched.body.threadId));
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id = ${threadId}
      `;
      return threadId;
    });
    let relaunches = 0;
    const relaunch = (id: string) =>
      send("POST", "", "launch", request(`${id}-${++relaunches}`, { beadId: `bead-${id}` }));

    const threadId = yield* launchSettled("held");
    const records = threadRecords(threadId, yield* DateTime.now);
    const handoff = {
      state: "pending",
      handoffId: "example-handoff",
      environmentId: "example-peer",
      label: "Peer",
    };
    const command = { type: "command_execution", input: "sleep 60" } as const;
    const monitor = {
      type: "dynamic_tool",
      toolName: "Monitor",
      input: { persistent: true },
    } as const;
    const task = { taskId: "background-1", kind: "command" } as const;
    const later = threadRecords(threadId, yield* DateTime.now, 2);
    yield* apply(records.run("completed"));
    for (const [name, hold, release] of [
      ["an active run", apply(records.run("running")), apply(records.run("completed"))],
      ["a pending request", apply(records.request("pending")), apply(records.request("cancelled"))],
      ["a subagent", apply(records.subagent("running")), apply(records.subagent("completed"))],
      [
        "a provider background task",
        apply(records.providerThread([task])),
        apply(records.providerThread([])),
      ],
      [
        "a background command",
        apply(records.node("tool_call", "running"), records.item(command, "running", "tool_call")),
        apply(records.item(command, "completed", "tool_call")),
      ],
      [
        // The shell does not list it as pending work, but its process still runs.
        "a persistent monitor",
        apply(records.node("tool_call", "running"), records.item(monitor, "running", "tool_call")),
        apply(records.item(monitor, "completed", "tool_call")),
      ],
      [
        // Neither the latest run nor an open node vouches for it; its own run does.
        "a kept run's command behind a rolled back run",
        apply(records.item(command, "running", "root_turn"), later.run("rolled_back")),
        apply(records.item(command, "completed", "root_turn")),
      ],
      [
        "a pending handoff",
        sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.handoff', json(${JSON.stringify(handoff)}))
          WHERE thread_id = ${threadId}
        `,
        sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_remove(payload_json, '$.handoff')
          WHERE thread_id = ${threadId}
        `,
      ],
      [
        "queued exit work",
        sql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            attempt_count, available_at, created_at, updated_at
          ) VALUES (
            'effect:held', 'command:held', ${threadId}, 'provider-runtime.continue', '{}',
            'pending', 0, ${iso}, ${iso}, ${iso}
          )
        `,
        sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id = 'effect:held'`,
      ],
    ] as const) {
      yield* hold;
      assert.equal((yield* send("GET", "/held", "read")).body.threadState, "busy", name);
      assert.equal((yield* send("POST", "/held/fence", "launch")).body.code, "thread_busy", name);
      assert.equal((yield* relaunch("held")).body.code, "bead_already_active", name);
      yield* release;
      assert.equal((yield* send("GET", "/held", "read")).body.threadState, "quiescent", name);
    }
    assert.isUndefined(appThreads.get(threadId)?.delegationSealedAt);

    // Leaves a finished run or a settled request left open hold nothing, and neither does a
    // command on a run a rewind discarded, even once a later run completes.
    const leaveOpen = Effect.fnUntraced(function* (threadId: ThreadId) {
      const now = yield* DateTime.now;
      const { item, node, request, run } = threadRecords(threadId, now);
      const discarded = threadRecords(threadId, now, 2);
      yield* apply(
        run("completed"),
        request("cancelled"),
        node("user_input_request", "waiting"),
        item({ type: "user_input_request" }, "waiting", "user_input_request"),
        node("approval_request", "waiting"),
        node("todo_list", "running"),
        item({ type: "todo_list" }, "running", "todo_list"),
        node("assistant_message", "running"),
        node("reasoning", "running"),
        discarded.run("rolled_back"),
        discarded.node("tool_call", "running"),
        discarded.item(command, "running", "tool_call"),
        threadRecords(threadId, now, 3).run("completed"),
      );
    });
    yield* leaveOpen(threadId);
    assert.equal((yield* send("GET", "/held", "read")).body.threadState, "quiescent");
    const fenced = yield* send("POST", "/held/fence", "launch");
    assert.equal(fenced.status, 200);
    assert.equal(fenced.body.threadState, "sealed");

    const reclaimed = yield* launchSettled("reclaimed");
    yield* leaveOpen(reclaimed);
    assert.equal((yield* relaunch("reclaimed")).status, 201);
    assert.isDefined(appThreads.get(reclaimed)?.delegationSealedAt);
  }),
);

it.effect("refuses infeasible multi-slot cap reclamation without sealing an idle peer review", () =>
  Effect.gen(function* () {
    const { send, request, reviewRequest, sql, projections, appThreads, tokens, directory } =
      yield* fixture(2, false, undefined, { repo: true });
    const store = Option.getOrThrow(tokens);
    const iso = "2026-12-20T12:56:31.018Z";

    const signedReview = reviewRequest("infeasible-review", { beadId: "bead-infeasible-review" });
    const review = yield* send("POST", "", "launch", signedReview);
    assert.equal(review.status, 201);
    const reviewThreadId = ThreadId.make(String(review.body.threadId));

    const worker = yield* send(
      "POST",
      "",
      "launch",
      request("infeasible-worker", { beadId: "bead-infeasible-worker" }),
    );
    assert.equal(worker.status, 201);
    const workerThreadId = ThreadId.make(String(worker.body.threadId));

    // Settle both, keep a live running run on the worker, and tighten maxConcurrentLaunches to 1.
    yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id IN (${reviewThreadId}, ${workerThreadId})
      `;
    const workerRecords = threadRecords(workerThreadId, yield* DateTime.now);
    yield* projections.apply(workerRecords.run("running"));
    const policyPath = NodePath.join(directory, "policy.json");
    const trustDoc = JSON.parse(
      yield* Effect.promise(() => NodeFSP.readFile(policyPath, "utf8")),
    ) as { projects: Record<string, { maxConcurrentLaunches?: number }> };
    trustDoc.projects[projectId]!.maxConcurrentLaunches = 1;
    yield* Effect.promise(() => NodeFSP.writeFile(policyPath, JSON.stringify(trustDoc)));

    const refused = yield* send(
      "POST",
      "",
      "launch",
      request("infeasible-new", { beadId: "bead-infeasible-new" }),
    );
    assert.equal(refused.body.code, "launch_cap");
    assert.isUndefined(appThreads.get(reviewThreadId)?.delegationSealedAt);
    assert.equal(
      (yield* store.getByThread(reviewThreadId))?.verdictToken,
      signedReview.verdictToken,
    );

    // Same invariant when the worker's run completed but a pending provider background task remains.
    yield* projections.apply(workerRecords.run("completed"));
    yield* projections.apply(
      workerRecords.providerThread([{ taskId: "bg-cmd-1", kind: "command" }]),
    );
    const refusedBg = yield* send(
      "POST",
      "",
      "launch",
      request("infeasible-new-bg", { beadId: "bead-infeasible-new-bg" }),
    );
    assert.equal(refusedBg.body.code, "launch_cap");
    assert.isUndefined(appThreads.get(reviewThreadId)?.delegationSealedAt);
    assert.equal(
      (yield* store.getByThread(reviewThreadId))?.verdictToken,
      signedReview.verdictToken,
    );
  }),
);

it.effect(
  "refuses reclamation for cross-project/non-managed threads, failed preflights, and notification parents",
  () =>
    Effect.gen(function* () {
      const { send, request, reviewRequest, sql, appThreads, tokens } = yield* fixture(
        1,
        false,
        undefined,
        { repo: true },
      );
      const store = Option.getOrThrow(tokens);
      const iso = "2026-12-20T12:56:31.018Z";

      // Settled review holding a valid token must stay unsealed when an incoming launch fails preflight.
      const signedReview = reviewRequest("review-preflight-1", { beadId: "bead-preflight-review" });
      const review = yield* send("POST", "", "launch", signedReview);
      assert.equal(review.status, 201);
      const reviewThreadId = ThreadId.make(String(review.body.threadId));
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id = ${reviewThreadId}
      `;
      const badBase = yield* send(
        "POST",
        "",
        "launch",
        request("bad-base-preflight", { beadId: "bead-bad-base", baseSha: "0".repeat(40) }),
      );
      assert.equal(badBase.body.code, "base_sha_unavailable");
      assert.isUndefined(appThreads.get(reviewThreadId)?.delegationSealedAt);
      assert.equal(
        (yield* store.getByThread(reviewThreadId))?.verdictToken,
        signedReview.verdictToken,
      );

      // A settled ordinary delegated thread (no managed receipt) or cross-project thread is never auto-sealed,
      // and a spoofed dispatchRequestId on it never revokes another thread's review token.
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, provider_instance_id,
          runtime_mode, interaction_mode, created_at, updated_at, archived_at, deleted_at,
          delegation_sealed_at, managed_launch_json, payload_json
        ) VALUES (
          'thread:ordinary-delegated', ${projectId}, 'Ordinary', ${providerInstanceId}, ${providerInstanceId},
          'full-access', 'default', ${iso}, ${iso}, NULL, NULL, NULL, NULL,
          ${JSON.stringify({
            beadId: "bead-ordinary",
            dispatchRequestId: "review-preflight-1",
            settledAt: iso,
            lineage: { relationshipToParent: "subagent" },
          })}
        ), (
          'thread:other-project-managed', 'project:other', 'Other project', ${providerInstanceId}, ${providerInstanceId},
          'full-access', 'default', ${iso}, ${iso}, NULL, NULL, NULL,
          ${JSON.stringify({ launchPath: "daemon", beadId: "bead-cross-project", dispatchRequestId: "other-dispatch", projectId: "project:other" })},
          ${JSON.stringify({
            beadId: "bead-cross-project",
            dispatchRequestId: "other-dispatch",
            settledAt: iso,
          })}
        )
      `;
      assert.equal(
        (yield* send(
          "POST",
          "",
          "launch",
          request("reclaim-ordinary", { beadId: "bead-ordinary" }),
        )).body.code,
        "bead_already_active",
      );
      assert.equal(
        (yield* send(
          "POST",
          "",
          "launch",
          request("reclaim-cross-project", { beadId: "bead-cross-project" }),
        )).body.code,
        "bead_already_active",
      );
      const untouched = yield* sql<{
        readonly thread_id: string;
        readonly delegation_sealed_at: string | null;
      }>`
        SELECT thread_id, delegation_sealed_at FROM orchestration_v2_projection_threads
        WHERE thread_id IN ('thread:ordinary-delegated', 'thread:other-project-managed')
      `;
      assert.deepEqual(
        untouched.map((row) => row.delegation_sealed_at),
        [null, null],
      );
      assert.equal(
        (yield* store.getByThread(reviewThreadId))?.verdictToken,
        signedReview.verdictToken,
      );

      // Reclaim the review slot with a local parent thread, settle it, and verify a child with
      // notifyParentOnComplete: "always" returns launch_cap without sealing its notification parent.
      const parentLaunch = yield* send(
        "POST",
        "",
        "launch",
        request("notify-parent-1", { beadId: "bead-notify-parent" }),
      );
      assert.equal(parentLaunch.status, 201);
      const parentThreadId = ThreadId.make(String(parentLaunch.body.threadId));
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${iso}, '$.settledOverride', 'settled')
        WHERE thread_id = ${parentThreadId}
      `;
      const childBlocked = yield* send(
        "POST",
        "",
        "launch",
        request("notify-child-1", {
          beadId: "bead-notify-child",
          parentThreadId,
          parentEnvironmentId: environmentId,
          notifyParentOnComplete: "always",
        }),
      );
      assert.equal(childBlocked.body.code, "launch_cap");
      assert.isUndefined(appThreads.get(parentThreadId)?.delegationSealedAt);
    }),
);

it.effect(
  "fences unseen IDs, tombstones signed refusals, and rotates without deleting receipts",
  () =>
    Effect.gen(function* () {
      const { send, request, initial } = yield* fixture();
      assert.equal((yield* send("POST", "/fenced/fence", "launch")).body.fenced, true);
      assert.equal(
        (yield* send("POST", "", "launch", request("fenced"))).body.code,
        "dispatch_request_fenced",
      );
      const expired = request("late", { startDeadline: "1969-12-31T23:59:59Z" });
      assert.equal(
        (yield* send("POST", "", "launch", expired)).body.code,
        "launch_deadline_expired",
      );
      assert.equal((yield* send("GET", "/late", "read")).body.result, "never_started");
      for (const [field, code] of [
        ["runtimeMode", "invalid_runtime_mode"],
        ["interactionMode", "invalid_interaction_mode"],
      ] as const) {
        const refused = yield* send("POST", "", "launch", request(field, { [field]: "invalid" }));
        assert.equal(refused.status, 400);
        assert.equal(refused.body.code, code);
        assert.equal((yield* send("GET", "/" + field, "read")).body.result, "never_started");
      }
      const missing = request("missing", { baseSha: "0".repeat(40) });
      assert.equal((yield* send("POST", "", "launch", missing)).body.code, "base_sha_unavailable");
      const route = request("missing-route", {
        routePolicy: { preferred: [{ providerInstanceId: "missing", model: "missing" }] },
      });
      assert.equal((yield* send("POST", "", "launch", route)).body.code, "route_unavailable");
      assert.equal(
        (yield* send("POST", "", "launch", { ...request("forbidden"), cwd: "/tmp" })).body.code,
        "forbidden_caller_field",
      );
      assert.equal((yield* send("GET", "/forbidden", "read")).body.result, "unknown");
      const accepted = request("accepted-before-rotation");
      assert.equal((yield* send("POST", "", "launch", accepted)).status, 201);
      const rotated = yield* send("POST", "/rotate-epoch", "launch");
      assert.equal(rotated.status, 200);
      assert.equal(rotated.body.previousStoreEpoch, initial.storeEpoch);
      assert.notEqual(rotated.body.storeEpoch, initial.storeEpoch);
      assert.equal((yield* send("POST", "", "launch", accepted)).status, 200);
      assert.equal(
        (yield* send("POST", "", "launch", request("old"))).body.code,
        "store_epoch_mismatch",
      );
      assert.equal((yield* send("GET", "/old", "read")).body.result, "unknown");
      assert.equal((yield* send("GET", "/fenced", "read")).body.refusalCode, "fenced");
    }),
);

it.effect("signs a challenge only for a live MCP thread and uses its stamp", () =>
  Effect.gen(function* () {
    const { send, registry, request, runtime, appThreads } = yield* fixture();
    const launched = yield* send("POST", "", "launch", request("identity"));
    assert.equal(launched.status, 201);
    const managedId = ThreadId.make(String(launched.body.threadId));
    const { config } = yield* registry.issue({
      threadId: managedId,
      providerInstanceId,
      identityAssertion: true,
    });
    const identity = config.identityAssertion;
    assert.isDefined(identity);
    const fullToken = config.authorizationHeader.slice("Bearer ".length);
    const fullAssertion = yield* send("POST", "/identity-assertion", fullToken);
    assert.equal(fullAssertion.status, 200);
    assert.include(fullAssertion.body.payload, { threadId: managedId });
    for (const token of ["launch", "read", "operate"] as const) {
      assert.equal((yield* send("POST", "/identity-assertion", token)).status, 401);
    }
    assert.equal(
      (yield* send("POST", "/identity-assertion", identity.token, { challenge: "\ud800" })).status,
      400,
    );
    const assertion = yield* send("POST", "/identity-assertion", identity.token, {
      challenge: "example",
    });
    assert.equal(assertion.status, 200);
    assert.isTrue(
      Signing.verifyManagedLaunchEnvelope({
        envelope: assertion.body,
        expectedKind: ManagedLaunchIdentityAssertionKind,
        publicKeyBase64Url: host.publicKeyBase64Url,
      }),
    );
    assert.include(assertion.body.payload, {
      threadId: launched.body.threadId,
      beadId: "bead-identity",
      dispatchRequestId: "identity",
      threadOrigin: "managed_daemon",
      challenge: "example",
    });
    const thread = appThreads.get(managedId);
    assert.isDefined(thread);
    const processEnv = yield* issueClaimProcessEnvironment(thread).pipe(Effect.provide(runtime));
    assert.isDefined(processEnv.T3CODE_CLAIM_CREDENTIAL);
    const claim = Signing.decodeClaimCredentialEnv(processEnv.T3CODE_CLAIM_CREDENTIAL);
    assert.isTrue(
      Signing.verifyManagedLaunchEnvelope({
        envelope: claim,
        expectedKind: ManagedLaunchClaimCredentialKind,
        publicKeyBase64Url: host.publicKeyBase64Url,
      }),
    );
    assert.include(claim.payload, { threadId: thread.id, threadOrigin: "managed_daemon" });
    assert.equal((yield* send("POST", "/identity/fence", "launch")).status, 200);
    const sealed = yield* send("POST", "/identity-assertion", identity.token);
    assert.equal(sealed.status, 409);
    assert.equal(sealed.body.code, "delegation_sealed");

    const plainId = ThreadId.make("example-planning-thread");
    const { managedLaunch: _stamp, ...plain } = thread;
    appThreads.set(plainId, { ...plain, id: plainId });
    const plainEnv = yield* issueClaimProcessEnvironment(plain).pipe(Effect.provide(runtime));
    assert.deepEqual(plainEnv, {});
    const planning = yield* registry.issue({
      threadId: plainId,
      providerInstanceId,
      identityAssertion: true,
    });
    assert.isDefined(planning.config.identityAssertion);
    const plainAssertion = yield* send(
      "POST",
      "/identity-assertion",
      planning.config.identityAssertion.token,
    );
    assert.equal(plainAssertion.status, 200);
    assert.isTrue(
      Signing.verifyManagedLaunchEnvelope({
        envelope: plainAssertion.body,
        expectedKind: ManagedLaunchIdentityAssertionKind,
        publicKeyBase64Url: host.publicKeyBase64Url,
      }),
    );
    assert.include(plainAssertion.body.payload, { threadId: plainId, threadOrigin: "interactive" });
    assert.notProperty(plainAssertion.body.payload, "beadId");
    assert.notProperty(plainAssertion.body.payload, "dispatchRequestId");
  }),
);

it.effect(
  "uses the same receipt namespace for manual grants and strips credentials from durable records",
  () =>
    Effect.gen(function* () {
      const { initial, runtime } = yield* fixture();
      const run = Effect.gen(function* () {
        const service = yield* ManagedLaunchService;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("manual-child");
        const dispatchRequestId = "manual-dispatch";
        const beadId = "example-bead";
        const task = "Implement the example change.";
        const startDeadline = "2099-01-01T00:00:00Z";
        const raw = { dispatchRequestId, beadId, task, startDeadline };
        const rejected = yield* Effect.flip(
          service.withManualAdmission(raw, projectId, threadId, Effect.void),
        );
        assert.deepInclude(rejected, { message: "grant_invalid" });
        const review = { ...raw, role: "review" as const };
        assert.deepInclude(
          yield* Effect.flip(service.withManualAdmission(review, projectId, threadId, Effect.void)),
          {
            message: "grant_invalid",
          },
        );
        assert.equal(
          yield* service.withManualAdmission(
            { task },
            projectId,
            threadId,
            Effect.succeed("exempt"),
          ),
          "exempt",
        );
        const payload = {
          dispatchRequestId,
          beadId,
          projectId,
          environmentId,
          isolation: "shared",
          taskSha256: Signing.sha256Prefixed(task),
          startDeadline,
        } satisfies ManagedLaunchManualDigestRequest;
        const sign = (digestRequest: ManagedLaunchManualDigestRequest) =>
          Signing.signManagedLaunchEnvelope({
            kind: ManagedLaunchStartGrantKind,
            kid: ledger.kid,
            privateKeySeed: Buffer.from(ledger.seedHex, "hex"),
            payload: {
              ledgerId: "example-ledger",
              projectId,
              environmentId,
              storeEpoch: initial.storeEpoch,
              launchPath: "manual",
              dispatchRequestId: digestRequest.dispatchRequestId,
              beadId,
              startDeadline,
              issuedAt: "2000-01-01T00:00:00Z",
              payloadDigest: Signing.computeManualPayloadDigest(digestRequest),
            },
          });
        const startGrant = sign(payload);
        assert.equal(
          yield* service.withManualAdmission(
            { ...raw, startGrant },
            projectId,
            threadId,
            Effect.succeed("replayed"),
            true,
          ),
          "replayed",
        );
        const stamp = yield* service.withManualAdmission(
          { ...raw, startGrant },
          projectId,
          threadId,
          ManagedLaunchCreation,
          false,
          undefined,
          providerInstanceId,
        );
        assert.deepEqual(stamp?.stamp, {
          launchPath: "manual",
          dispatchRequestId,
          beadId,
          projectId,
        });
        const receipts = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM managed_launch_requests`;
        assert.deepEqual(receipts, []);

        const unsupported = { ...payload, dispatchRequestId: "unsupported-manual" };
        const launch = Effect.die("Unsupported adapter must never start a thread");
        const rejectedTarget = yield* Effect.flip(
          service.withManualAdmission(
            {
              ...raw,
              dispatchRequestId: unsupported.dispatchRequestId,
              startGrant: sign(unsupported),
            },
            projectId,
            threadId,
            launch,
            false,
            undefined,
            unsupportedId,
          ),
        );
        assert.deepInclude(rejectedTarget, { message: "route_unavailable" });
        assert.deepInclude(yield* service.read(unsupported.dispatchRequestId), {
          result: "never_started",
          refusalCode: "route_unavailable",
        });
      });
      yield* run.pipe(Effect.provide(runtime));
    }),
);

it.effect("stamps local and linked parents without altering the parent when sealing a child", () =>
  Effect.gen(function* () {
    const { send, request, appThreads, sql } = yield* fixture(4, true);
    const parentLaunch = yield* send("POST", "", "launch", request("parent"));
    const parentId = ThreadId.make(String(parentLaunch.body.threadId));
    assert.equal((yield* send("POST", "/parent/fence", "launch")).status, 200);
    const parent = appThreads.get(parentId);
    yield* sql`UPDATE orchestration_v2_projection_threads SET title = 'Renamed parent' WHERE thread_id = ${parentId}`;
    const localLaunch = yield* send(
      "POST",
      "",
      "launch",
      request("local-child", { parentThreadId: parentId }),
    );
    assert.equal(localLaunch.status, 201);
    const local = appThreads.get(ThreadId.make(String(localLaunch.body.threadId)));
    assert.deepEqual(local?.lineage, {
      parentThreadId: parentId,
      relationshipToParent: "subagent",
      rootThreadId: parentId,
    });
    assert.equal(local?.managedLaunch?.notifyParentOnComplete, "never");
    assert.equal(local?.managedLaunch?.parentThreadId, parentId);
    assert.equal(local?.managedLaunch?.parentTitle, "Renamed parent");
    assert.isUndefined(local?.delegatedFrom);
    assert.equal((yield* send("POST", "/local-child/fence", "launch")).status, 200);
    assert.deepEqual(appThreads.get(parentId), parent);
    const peer = EnvironmentId.make("example-peer");
    const remoteLaunch = yield* send(
      "POST",
      "",
      "launch",
      request("remote-child", {
        parentThreadId: parentId,
        parentEnvironmentId: peer,
      }),
    );
    assert.equal(remoteLaunch.status, 201);
    const remote = appThreads.get(ThreadId.make(String(remoteLaunch.body.threadId)));
    assert.equal(remote?.delegatedFrom?.environmentId, peer);
    assert.equal(remote?.delegatedFrom?.threadId, parentId);
    assert.equal(remote?.delegatedFrom?.title, parentId);
    assert.isUndefined(remote?.managedLaunch?.parentTitle);
    assert.equal(remote?.managedLaunch?.notifyParentOnComplete, "never");
    assert.equal(remote?.managedLaunch?.parentEnvironmentId, peer);
    for (const [id, parentEnvironmentId] of [
      ["local-override", environmentId],
      ["remote-override", peer],
    ] as const) {
      const signed = request(id, {
        parentThreadId: parentId,
        parentEnvironmentId,
        parentTitle: "Epic checkout",
      });
      const tampered = yield* send("POST", "", "launch", {
        ...signed,
        parentTitle: "Different epic",
      });
      assert.equal(tampered.status, 403);
      assert.equal(tampered.body.code, "grant_invalid");
      const launched = yield* send("POST", "", "launch", signed);
      assert.equal(launched.status, 201);
      const child = appThreads.get(ThreadId.make(String(launched.body.threadId)));
      assert.equal(child?.managedLaunch?.parentTitle, "Epic checkout");
      if (parentEnvironmentId === environmentId) {
        assert.isUndefined(child?.delegatedFrom);
        assert.equal(child?.lineage.parentThreadId, parentId);
      } else {
        assert.equal(child?.delegatedFrom?.title, "Epic checkout");
      }
    }
  }),
);

it.effect(
  "clears uncommitted creates and fences a pending receipt left by a previous process",
  () =>
    Effect.gen(function* () {
      const { send, request, initial, runtime } = yield* fixture();
      assert.deepEqual(yield* send("POST", "", "launch", request("transient")), {
        status: 500,
        body: {
          code: "internal_error",
          result: "unknown",
          message: "Internal server error",
          storeEpoch: initial.storeEpoch,
          maxEventSequence: 0,
        },
      });
      assert.equal((yield* send("GET", "/transient", "read")).body.result, "unknown");
      const refused = yield* send("POST", "", "launch", request("provider-disabled"));
      assert.deepInclude(refused.body, { code: "route_unavailable", result: "never_started" });
      assert.equal(
        (yield* send("GET", "/provider-disabled", "read")).body.refusalCode,
        "route_unavailable",
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
        INSERT INTO managed_launch_requests (
          dispatch_request_id, launch_path, project_id, bead_id, state, request_digest,
          payload_json, thread_id, store_epoch, launch_seq, created_at, updated_at
        ) VALUES (
          'orphan', 'daemon', ${projectId}, 'orphan-bead', 'pending', 'digest', '{}',
          'missing-thread', ${initial.storeEpoch}, 1, '2000-01-01', '2000-01-01'
        )
      `;
      }).pipe(Effect.provide(runtime));
      assert.equal((yield* send("POST", "", "launch", request("healthy"))).status, 201);
      const fenced = yield* send("POST", "/orphan/fence", "launch");
      assert.equal(fenced.status, 200);
      assert.deepInclude(fenced.body, { result: "never_started", refusalCode: "fenced" });
    }),
);

it.effect("returns the durable receipt before setup and reads the realized workspace later", () =>
  Effect.gen(function* () {
    const { send, request, watermark, appThreads, sql, runtime } = yield* fixture(2);
    const slow = request("slow", {
      routePolicy: { preferred: [{ providerInstanceId, model: "example-model", effort: "high" }] },
    });
    const launched = yield* send("POST", "", "launch", slow);
    assert.equal(launched.status, 201);
    assert.deepInclude(launched.body, { result: "started", branch: null, worktreePath: null });
    const id = ThreadId.make(String(launched.body.threadId));
    const thread = appThreads.get(id)!;
    assert.deepEqual(thread.modelSelection.options, [{ id: "effort", value: "high" }]);
    assert.deepEqual(yield* send("POST", "", "launch", slow), { status: 200, body: launched.body });
    assert.equal((yield* watermark).highWaterLaunchSeq, 2);
    assert.equal((yield* send("POST", "", "launch", request("other"))).status, 201);
    const capped = yield* send(
      "POST",
      "",
      "launch",
      request("capped", { baseSha: "0".repeat(40) }),
    );
    assert.equal(capped.status, 429);
    assert.equal((yield* send("GET", "/capped", "read")).body.result, "unknown");
    yield* sql`UPDATE managed_launch_requests SET payload_json = json_set(payload_json, '$.branch', NULL, '$.worktreePath', NULL) WHERE dispatch_request_id = 'slow'`;
    const realized = { branch: "prepared", worktreePath: "/checkout" };
    appThreads.set(id, { ...thread, ...realized });
    assert.deepInclude(yield* Context.get(runtime, ManagedLaunchService).read("slow"), realized);
    assert.deepInclude((yield* send("GET", "/slow", "read")).body, realized);
    assert.deepInclude((yield* send("POST", "", "launch", slow)).body, realized);
    assert.equal((yield* watermark).highWaterLaunchSeq, 4);
  }),
);

it.effect(
  "admits a silent background child once, polls it and seals it without a grant or bead",
  () =>
    Effect.gen(function* () {
      const { send, request, appThreads, sql, reviewTools, runtime } = yield* fixture(
        2,
        true,
        undefined,
        { repo: true },
      );
      const parent = yield* send("POST", "", "launch", request("parent"));
      const parentThreadId = ThreadId.make(String(parent.body.threadId));
      const body = {
        schemaVersion: 1,
        dispatchRequestId: "background-one",
        projectId,
        title: "Check project",
        launchKind: "background",
        executionProfile: "read_only",
        routePolicy: { preferred: [{ providerInstanceId, model: "example-model" }] },
        brief: "Inspect this checkout.",
        startDeadline: "2099-01-01T00:00:00Z",
        parentThreadId,
        parentEnvironmentId: environmentId,
        parentTitle: "Parent",
        notifyParentOnComplete: "never",
      };
      for (const peer of [{ remoteAddress: "192.0.2.1" }, { forwardedFor: "192.0.2.1" }]) {
        assert.equal((yield* send("POST", "", "launch", body, undefined, peer)).status, 403);
      }
      assert.equal((yield* send("POST", "", "read", body)).status, 403);
      for (const change of [
        { parentThreadId: undefined },
        { parentThreadId: "missing" },
        { parentEnvironmentId: undefined },
        { parentTitle: undefined },
        { notifyParentOnComplete: "always" },
        { notifyParentOnComplete: undefined },
        { executionProfile: "read_only_docs" },
        { beadId: "other" },
        { startGrant: {} },
      ]) {
        const refused = yield* send("POST", "", "launch", { ...body, ...change });
        assert.equal(refused.status, 400);
        assert.equal(refused.body.code, "invalid_request");
      }
      const attempts = yield* Effect.all(
        [send("POST", "", "launch", body), send("POST", "", "launch", body)],
        { concurrency: 2 },
      );
      const [retryDuringAdmission, created] = attempts.toSorted((a, b) => a.status - b.status);
      assert.isDefined(created);
      assert.equal(created.status, 201);
      assert.deepEqual(retryDuringAdmission, { status: 200, body: created.body });
      const read = yield* decodeReadResponse((yield* send("GET", "/background-one", "read")).body);
      assert.deepInclude(read, {
        result: "started",
        threadId: String(created.body.threadId),
        launchKind: "background",
        executionProfile: "read_only",
        worktreePath: null,
      });
      const threadId = ThreadId.make(String(created.body.threadId));
      const child = appThreads.get(threadId)!;
      assert.equal(child.lineage.parentThreadId, parentThreadId);
      assert.equal(child.managedLaunch?.notifyParentOnComplete, "never");
      assert.isUndefined(child.managedLaunch?.beadId);
      assert.equal(child.title, body.title);
      const retry = yield* send("POST", "", "launch", {
        ...body,
        routePolicy: { ...body.routePolicy, fastMode: false },
      });
      assert.deepEqual(retry, { status: 200, body: created.body });
      const restarted = yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeedContext(runtime))),
      );
      const service = Context.get(restarted, ManagedLaunchService);
      assert.deepInclude(yield* service.create(body), { created: false, threadId });
      const changed = yield* send("POST", "", "launch", { ...body, brief: "Changed" });
      assert.equal(changed.status, 409);
      assert.equal(changed.body.code, "dispatch_request_conflict");
      assert.equal(appThreads.size, 2);
      const rows =
        yield* sql`SELECT state, bead_id, payload_json FROM managed_launch_requests WHERE dispatch_request_id = 'background-one'`;
      assert.lengthOf(rows, 1);
      assert.deepInclude(rows[0], { state: "started", bead_id: "" });
      assert.notInclude(String(rows[0]?.payload_json), body.brief);
      const { call } = yield* reviewTools();
      const file = yield* call(threadId, "t3_review_read_file", { path: "README.md" });
      assert.include(JSON.stringify(file), "# Review");
      const denied = yield* call(threadId, "t3_review_submit_pass", { summary: "No verdict" });
      assert.include(JSON.stringify(denied), "capability_denied");
      const sealed = yield* decodeFenceResponse(
        (yield* send("POST", "/background-one/fence", "launch")).body,
      );
      assert.deepInclude(sealed, { threadState: "sealed", threadId });
      assert.equal((yield* send("POST", "", "launch", body)).body.code, "dispatch_request_fenced");
      yield* send("POST", "/absent/fence", "launch");
      assert.equal(
        (yield* send("POST", "", "launch", { ...body, dispatchRequestId: "absent" })).body.code,
        "dispatch_request_fenced",
      );
      const remote = yield* send("POST", "", "launch", {
        ...body,
        dispatchRequestId: "remote-background",
        parentEnvironmentId: "peer",
      });
      assert.equal(remote.status, 201);
      const remoteChild = appThreads.get(ThreadId.make(String(remote.body.threadId)));
      assert.deepEqual(remoteChild?.delegatedFrom, {
        threadId: parentThreadId,
        environmentId: EnvironmentId.make("peer"),
        title: "Parent",
        dispatchRequestId: "remote-background",
      });
    }),
);

it.effect("rejects malformed or non-I-JSON input before admission", () =>
  Effect.gen(function* () {
    const { send, request } = yield* fixture();
    for (const raw of ["{", '{"brief":"\ud800"}', '{"number":1e999}']) {
      const result = yield* send("POST", "", "launch", undefined, raw);
      assert.equal(result.status, 400);
      assert.equal(result.body.code, "invalid_request");
    }
    const result = yield* send("POST", "", "launch", {
      ...request("no-parent"),
      parentTitle: "Epic",
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "invalid_request");
  }),
);

const decodeVerdictStdin = Schema.decodeUnknownSync(
  Schema.fromJsonString(ManagedLaunchReviewVerdictStdinPayload),
);

it.effect("advertises managed review only with a verdict store, and docs only with a sandbox", () =>
  Effect.gen(function* () {
    const { send, setDocsSandbox } = yield* fixture();
    const capabilities = Effect.flatMap(send("GET", "/capabilities", "read"), ({ body }) =>
      decodeCapabilities(body),
    );
    const readOnly = yield* capabilities;
    assert.deepEqual(readOnly.capabilities, [
      "managed_launch",
      "managed_launch_parent_title",
      "managed_launch_background",
      "managed_launch_review",
      "managed_launch_review_parent",
      "managed_launch_review_readonly_profile",
      "managed_launch_review_worktree_full_access_profile",
    ]);
    assert.deepEqual(readOnly.reviewProfiles, ["read_only", "worktree_full_access"]);
    setDocsSandbox(true);
    const docs = yield* capabilities;
    assert.deepEqual(docs.capabilities, [
      "managed_launch",
      "managed_launch_parent_title",
      "managed_launch_background",
      "managed_launch_review",
      "managed_launch_review_parent",
      "managed_launch_review_readonly_profile",
      "managed_launch_review_worktree_full_access_profile",
      "managed_launch_review_docs_openspec",
    ]);
    assert.deepEqual(docs.reviewProfiles, ["read_only", "read_only_docs", "worktree_full_access"]);

    const without = yield* fixture(1, false, undefined, { withoutVerdictTokens: true });
    without.setDocsSandbox(true);
    const plain = yield* decodeCapabilities(
      (yield* without.send("GET", "/capabilities", "read")).body,
    );
    assert.deepEqual(plain.capabilities, [
      "managed_launch",
      "managed_launch_parent_title",
      "managed_launch_background",
    ]);
    assert.deepEqual(plain.reviewProfiles, []);
    const refused = yield* without.send("POST", "", "launch", without.reviewRequest("no-store"));
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "review_profile_unavailable");
  }),
);

it.effect("launches a pinned read-only review and keeps its verdict token out of storage", () =>
  Effect.gen(function* () {
    const { send, reviewRequest, repo, directory, appThreads, sql, tokens, setDocsSandbox } =
      yield* fixture(4, false, undefined, { repo: true });
    assert.isDefined(repo);
    const store = Option.getOrThrow(tokens);
    const signed = reviewRequest("review-one");
    const created = yield* send("POST", "", "launch", signed);
    assert.equal(created.status, 201);
    const decoded = yield* decodeReadResponse(created.body);
    if (decoded.result !== "started") return assert.fail("Expected a started review");
    assert.deepInclude(decoded.realizedRoute, { providerInstanceId, model: "example-model" });
    const worktreesRoot = yield* Effect.promise(() =>
      NodeFSP.realpath(NodePath.join(directory, "worktrees")),
    );
    const worktreePath = NodePath.join(worktreesRoot, projectId, `review-${created.body.threadId}`);
    assert.deepInclude(created.body, {
      result: "started",
      threadState: "quiescent",
      worktreePath,
      branch: null,
      launchKind: "review",
      executionProfile: "read_only",
      baseSha: repo.head,
      handoffCommit: repo.head,
      handoffRev: 3,
      reviewDepth: "deep",
      packetDigest: signed.packetDigest,
    });
    const read = yield* send("GET", "/review-one", "read");
    assert.deepEqual(read, { status: 200, body: created.body });
    // Clients decode readback through the contract, which must keep the review metadata.
    const readback = yield* decodeReadResponse(read.body);
    if (readback.result !== "started") return assert.fail("Expected a started review readback");
    assert.deepInclude(readback, {
      launchKind: "review",
      executionProfile: "read_only",
      handoffCommit: repo.head,
      handoffRev: 3,
      reviewDepth: "deep",
      packetDigest: signed.packetDigest,
    });

    // A detached checkout of the handoff commit that nothing can write to.
    assert.equal(git(worktreePath, "rev-parse", "HEAD"), repo.head);
    assert.equal(git(worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    for (const path of [worktreePath, NodePath.join(worktreePath, "src", "a.ts")]) {
      const { mode } = yield* Effect.promise(() => NodeFSP.stat(path));
      assert.equal(mode & 0o222, 0, path);
    }

    const threadId = ThreadId.make(String(created.body.threadId));
    const thread = appThreads.get(threadId);
    assert.deepEqual(thread?.lineage, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    });
    assert.isUndefined(thread?.delegatedFrom);
    assert.equal(thread?.title, "Review bead-review-one (deep)");
    assert.equal(thread?.runtimeMode, "approval-required");
    assert.deepEqual(thread?.managedLaunch, {
      launchPath: "daemon",
      launchKind: "review",
      autoPoolThreadClass: "ephemeral",
      beadId: "bead-review-one",
      dispatchRequestId: "review-one",
      projectId,
      review: {
        executionProfile: "read_only",
        handoffCommit: repo.head,
        handoffRev: 3,
        reviewDepth: "deep",
        comparisonBaseSha: repo.base,
        packetDigest: signed.packetDigest,
        verdictDeadline: signed.verdictDeadline,
        worktreePath,
      },
    });
    assert.deepEqual(yield* store.getByThread(threadId), {
      dispatchRequestId: "review-one",
      verdictToken: signed.verdictToken,
    });

    // The token is outside the payload digest, so a replay must not re-arm another one.
    const replay = yield* send("POST", "", "launch", {
      ...signed,
      verdictToken: "verdict-token-replayed-secret",
    });
    assert.deepEqual(replay, { status: 200, body: created.body });
    assert.equal((yield* store.getByThread(threadId))?.verdictToken, signed.verdictToken);
    const tampered = yield* send(
      "POST",
      "",
      "launch",
      reviewRequest("review-one", { packetDigest: Signing.sha256Prefixed("Another packet.") }),
    );
    assert.equal(tampered.status, 409);
    assert.equal(tampered.body.code, "request_mismatch");

    setDocsSandbox(true);
    const docs = yield* send(
      "POST",
      "",
      "launch",
      reviewRequest("review-docs", { executionProfile: "read_only_docs" }),
    );
    assert.equal(docs.status, 201);
    assert.equal(docs.body.executionProfile, "read_only_docs");
    assert.equal(
      appThreads.get(ThreadId.make(String(docs.body.threadId)))?.managedLaunch?.review
        ?.executionProfile,
      "read_only_docs",
    );

    const receipts = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM managed_launch_requests
    `;
    const stamps = yield* sql<{ managed_launch_json: string }>`
      SELECT managed_launch_json FROM orchestration_v2_projection_threads
    `;
    assert.lengthOf(receipts, 2);
    for (const text of [
      ...receipts.map((row) => row.payload_json),
      ...stamps.map((row) => row.managed_launch_json),
      JSON.stringify([created.body, read.body, replay.body, tampered.body, docs.body]),
    ]) {
      assert.notInclude(text, "verdict-token-");
      assert.notInclude(text, "verdictToken");
      assert.notInclude(text, "startGrant");
    }
  }),
);

it.effect("launches reviews with silent local and linked parent lineage", () =>
  Effect.gen(function* () {
    const registration =
      yield* Deferred.make<
        Pick<
          Parameters<PeerMcpClient["Service"]["call"]>[0],
          "environmentId" | "tool" | "arguments"
        >
      >();
    const peer: PeerMcpClient["Service"] = {
      call: ({ environmentId, tool, arguments: args }) =>
        Deferred.succeed(registration, { environmentId, tool, arguments: args }).pipe(
          Effect.as({ taskId: "example-registered-review" } as never),
        ),
    };
    const { send, request, reviewRequest, appThreads, projections } = yield* fixture(
      4,
      false,
      peer,
      { repo: true },
    );
    const parent = yield* send("POST", "", "launch", request("review-parent"));
    assert.equal(parent.status, 201);
    const parentThreadId = ThreadId.make(String(parent.body.threadId));
    const local = yield* send(
      "POST",
      "",
      "launch",
      reviewRequest("local-review", { parentThreadId }),
    );
    assert.equal(local.status, 201);
    const localThread = appThreads.get(ThreadId.make(String(local.body.threadId)));
    assert.deepEqual(localThread?.lineage, {
      parentThreadId,
      relationshipToParent: "subagent",
      rootThreadId: parentThreadId,
    });
    assert.isUndefined(localThread?.delegatedFrom);
    assert.include(localThread?.managedLaunch, {
      parentThreadId,
      parentTitle: "bead-review-parent",
      notifyParentOnComplete: "never",
    });

    const parentEnvironmentId = EnvironmentId.make("review-parent-peer");
    const parentTitle = "Remote coordinator";
    const signed = reviewRequest("remote-review", {
      parentThreadId,
      parentEnvironmentId,
      parentTitle,
    });
    const remote = yield* send("POST", "", "launch", signed);
    assert.equal(remote.status, 201);
    const remoteThreadId = ThreadId.make(String(remote.body.threadId));
    const remoteThread = appThreads.get(remoteThreadId);
    assert.isNull(remoteThread?.lineage.parentThreadId);
    assert.deepEqual(remoteThread?.delegatedFrom, {
      threadId: parentThreadId,
      environmentId: parentEnvironmentId,
      title: parentTitle,
      beadId: signed.beadId,
      dispatchRequestId: signed.dispatchRequestId,
      baseRef: signed.reviewSubject.handoffCommit,
    });
    assert.include(remoteThread?.managedLaunch, {
      parentThreadId,
      parentEnvironmentId,
      parentTitle,
      notifyParentOnComplete: "never",
    });
    const shell = yield* projections.getThreadShell(remoteThreadId);
    assert.deepEqual(shell?.managedParent, {
      threadId: parentThreadId,
      environmentId: parentEnvironmentId,
      title: parentTitle,
    });
    const registered = yield* Deferred.await(registration);
    assert.equal(registered.tool, "t3_managed_subagent_register");
    assert.equal(registered.environmentId, parentEnvironmentId);
    assert.include(registered.arguments, {
      parentThreadId,
      childThreadId: remoteThreadId,
      dispatchRequestId: signed.dispatchRequestId,
    });
  }),
);

it.effect("refuses missing and deleted local review parents before provisioning", () =>
  Effect.gen(function* () {
    const { send, request, reviewRequest, appThreads, sql, tokens, repo, directory } =
      yield* fixture(4, false, undefined, { repo: true });
    assert.isDefined(repo);
    const parent = yield* send("POST", "", "launch", request("deleted-review-parent"));
    assert.equal(parent.status, 201);
    const deletedId = ThreadId.make(String(parent.body.threadId));
    const thread = appThreads.get(deletedId);
    assert.isDefined(thread);
    appThreads.set(deletedId, { ...thread, deletedAt: thread.createdAt });

    for (const [id, parentThreadId] of [
      ["review-missing-parent", ThreadId.make("missing-review-parent")],
      ["review-deleted-parent", deletedId],
    ] as const) {
      const result = yield* send("POST", "", "launch", reviewRequest(id, { parentThreadId }));
      assert.equal(result.status, 400);
      assert.equal(result.body.code, "invalid_request");
      const receipts = yield* sql`
        SELECT dispatch_request_id FROM managed_launch_requests WHERE dispatch_request_id = ${id}
      `;
      assert.deepEqual(receipts, []);
      assert.isFalse(yield* Option.getOrThrow(tokens).deleteByDispatchRequest(id));
    }
    assert.notInclude(git(repo.root, "worktree", "list", "--porcelain"), "review-");
    const checkoutDirectory = NodePath.join(directory, "worktrees", projectId);
    const statError = yield* Effect.promise(() =>
      NodeFSP.stat(checkoutDirectory).then(
        () => undefined,
        (error: NodeJS.ErrnoException) => error.code,
      ),
    );
    assert.equal(statError, "ENOENT");
  }),
);

it.effect("refuses cross-kind grants and tombstones signed review refusals", () =>
  Effect.gen(function* () {
    const { send, request, reviewRequest, repo, directory, initial, tokens } = yield* fixture(
      4,
      false,
      undefined,
      { repo: true },
    );
    assert.isDefined(repo);
    const expectRefusal = Effect.fnUntraced(function* (
      body: unknown,
      status: number,
      code: string,
    ) {
      const refused = yield* send("POST", "", "launch", body);
      assert.equal(refused.status, status, code);
      assert.equal(refused.body.code, code);
      return refused.body;
    });
    const readResult = (id: string) =>
      Effect.map(send("GET", `/${id}`, "read"), ({ body }) => body);

    yield* expectRefusal(
      { ...reviewRequest("cross-review"), startGrant: request("cross-review").startGrant },
      403,
      "grant_invalid",
    );
    yield* expectRefusal(
      { ...request("cross-implement"), startGrant: reviewRequest("cross-implement").startGrant },
      403,
      "grant_invalid",
    );
    const retargeted = reviewRequest("retargeted");
    yield* expectRefusal(
      { ...retargeted, reviewSubject: { ...retargeted.reviewSubject, handoffRev: 4 } },
      403,
      "grant_invalid",
    );
    yield* expectRefusal(
      reviewRequest("stale", {}, { epoch: "another-epoch" }),
      409,
      "store_epoch_mismatch",
    );
    for (const id of ["cross-review", "cross-implement", "retargeted", "stale"]) {
      assert.equal((yield* readResult(id)).result, "unknown", id);
    }

    yield* expectRefusal(
      reviewRequest("late", { startDeadline: "2000-01-01T00:00:00Z" }),
      409,
      "launch_deadline_expired",
    );
    const missingSha = "f".repeat(40);
    const missing = reviewRequest("missing-object", {
      reviewSubject: {
        handoffCommit: repo.head,
        handoffRev: 3,
        reviewDepth: "deep",
        comparisonBaseSha: repo.base,
        prerequisiteShas: [missingSha],
      },
    });
    const missingBody = yield* expectRefusal(missing, 409, "pinned_object_unavailable");
    assert.deepEqual(missingBody.missingShas, [missingSha]);
    yield* expectRefusal(missing, 409, "dispatch_request_fenced");
    yield* expectRefusal(
      reviewRequest("no-sandbox", { executionProfile: "read_only_docs" }),
      409,
      "review_profile_unavailable",
    );
    const implementOnly = {
      preferred: [{ providerInstanceId: implementOnlyId, model: "example-model" }],
    };
    yield* expectRefusal(
      reviewRequest("implement-only", { routePolicy: implementOnly }),
      503,
      "route_unavailable",
    );
    // The provider is disabled after the worktree is checked out, before any thread exists.
    const disabled = yield* expectRefusal(
      reviewRequest("provider-disabled"),
      503,
      "route_unavailable",
    );
    assert.equal(disabled.result, "never_started");
    for (const [id, code] of [
      ["late", "launch_deadline_expired"],
      ["missing-object", "pinned_object_unavailable"],
      ["no-sandbox", "review_profile_unavailable"],
      ["implement-only", "route_unavailable"],
      ["provider-disabled", "route_unavailable"],
    ] as const) {
      assert.deepInclude(yield* readResult(id), { result: "never_started", refusalCode: code });
    }

    const resolve = (routePolicy: unknown, launchKind?: "implement" | "review") =>
      send("POST", "/resolve", "read", {
        projectId,
        routePolicy,
        storeEpoch: initial.storeEpoch,
        ...(launchKind === undefined ? {} : { launchKind }),
      });
    assert.equal((yield* resolve(implementOnly)).status, 200);
    assert.equal((yield* resolve(implementOnly, "implement")).status, 200);
    const unroutable = yield* resolve(implementOnly, "review");
    assert.equal(unroutable.status, 503);
    assert.equal(unroutable.body.code, "route_unavailable");
    assert.equal((yield* resolve(reviewRequest("x").routePolicy, "review")).status, 200);

    // No refused attempt leaves a worktree or a verdict token behind.
    const left = yield* Effect.promise(() =>
      NodeFSP.readdir(NodePath.join(directory, "worktrees", projectId)),
    );
    assert.deepEqual(
      left.filter((name) => name.startsWith("review-")),
      [],
    );
    assert.notInclude(git(repo.root, "worktree", "list", "--porcelain"), "review-");
    assert.isFalse(yield* Option.getOrThrow(tokens).deleteByDispatchRequest("provider-disabled"));
  }),
);

it.effect("keeps review and implementation leases for one bead apart", () =>
  Effect.gen(function* () {
    const { send, request, reviewRequest } = yield* fixture(8, false, undefined, { repo: true });
    const launch = (body: unknown) => send("POST", "", "launch", body);
    assert.equal(
      (yield* launch(request("implement-first", { beadId: "bead-shared" }))).status,
      201,
    );
    const review = yield* launch(reviewRequest("review-first", { beadId: "bead-shared" }));
    assert.equal(review.status, 201);
    const second = yield* launch(reviewRequest("review-second", { beadId: "bead-shared" }));
    assert.equal(second.status, 409);
    assert.deepInclude(second.body, {
      code: "bead_already_active",
      conflictingDispatchRequestId: "review-first",
      conflictingThreadId: review.body.threadId,
    });
    assert.equal(
      (yield* launch(reviewRequest("review-other", { beadId: "bead-reviewed" }))).status,
      201,
    );
    assert.equal(
      (yield* launch(request("implement-after", { beadId: "bead-reviewed" }))).status,
      201,
    );
  }),
);

it.effect("removes a review checkout made before admission when admission refuses it", () =>
  Effect.gen(function* () {
    const { send, reviewRequest, repo, directory, appThreads, runtime, tokens } = yield* fixture(
      4,
      false,
      undefined,
      { repo: true },
    );
    assert.isDefined(repo);
    const projectWorktrees = NodePath.join(directory, "worktrees", projectId);
    const checkouts = () =>
      NodeFS.existsSync(projectWorktrees) ? NodeFS.readdirSync(projectWorktrees) : [];
    const registered = () =>
      git(repo.root, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree ") && line.includes("review-"));

    const active = yield* send(
      "POST",
      "",
      "launch",
      reviewRequest("review-active", { beadId: "bead-busy" }),
    );
    assert.equal(active.status, 201);
    const kept = checkouts();
    assert.lengthOf(kept, 1);
    // Only admission sees the active review, after this attempt's checkout exists.
    const conflict = yield* send(
      "POST",
      "",
      "launch",
      reviewRequest("review-conflict", { beadId: "bead-busy" }),
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "bead_already_active");
    assert.deepEqual(checkouts(), kept);
    assert.lengthOf(registered(), 1);

    // As if the checkout took two minutes: time reads late once a new checkout exists.
    const base = yield* Clock.Clock;
    const elapsed = () => (checkouts().some((name) => !kept.includes(name)) ? 120_000 : 0);
    const millis = () => base.currentTimeMillisUnsafe() + elapsed();
    const checkoutClock: Clock.Clock = {
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      currentTimeNanosUnsafe: () => BigInt(millis()) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(millis()) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: base.monotonicTimeNanos,
      sleep: (duration) => base.sleep(duration),
    };
    const startDeadline = DateTime.formatIso(
      DateTime.makeUnsafe(base.currentTimeMillisUnsafe() + 60_000),
    );
    const late = reviewRequest("late-checkout", { startDeadline });
    const refused = yield* Context.get(runtime, ManagedLaunchService)
      .create(late)
      .pipe(Effect.provideService(Clock.Clock, checkoutClock));
    assert.include(refused, { code: "launch_deadline_expired", result: "never_started" });
    assert.equal(managedLaunchErrorHttpStatus("launch_deadline_expired"), 409);
    assert.deepInclude((yield* send("GET", "/late-checkout", "read")).body, {
      result: "never_started",
      refusalCode: "launch_deadline_expired",
    });
    const replay = yield* send("POST", "", "launch", late);
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, "dispatch_request_fenced");

    assert.equal(appThreads.size, 1);
    assert.deepEqual(checkouts(), kept);
    assert.lengthOf(registered(), 1);
    const store = Option.getOrThrow(tokens);
    for (const id of ["review-conflict", "late-checkout"]) {
      assert.isFalse(yield* store.deleteByDispatchRequest(id), id);
    }
  }),
);

it.effect("fences a review, revokes its verdict token, and asserts a managed_review origin", () =>
  Effect.gen(function* () {
    const { send, registry, reviewRequest, tokens, busyThreads, appThreads } = yield* fixture(
      1,
      false,
      undefined,
      { repo: true },
    );
    const store = Option.getOrThrow(tokens);
    const launched = yield* send("POST", "", "launch", reviewRequest("fenced-review"));
    assert.equal(launched.status, 201);
    const threadId = ThreadId.make(String(launched.body.threadId));
    const { config } = yield* registry.issue({
      threadId,
      providerInstanceId,
      identityAssertion: true,
    });
    assert.isDefined(config.identityAssertion);
    const assertion = yield* send("POST", "/identity-assertion", config.identityAssertion.token, {
      challenge: "review",
    });
    assert.equal(assertion.status, 200);
    assert.isTrue(
      Signing.verifyManagedLaunchEnvelope({
        envelope: assertion.body,
        expectedKind: ManagedLaunchIdentityAssertionKind,
        publicKeyBase64Url: host.publicKeyBase64Url,
      }),
    );
    assert.include(assertion.body.payload, {
      threadId,
      threadOrigin: "managed_review",
      beadId: "bead-fenced-review",
      dispatchRequestId: "fenced-review",
      challenge: "review",
    });

    assert.isDefined(yield* store.getByThread(threadId));
    // A fence that cannot seal leaves the review live, so it must still be able to deliver.
    busyThreads.add(threadId);
    const busy = yield* send("POST", "/fenced-review/fence", "launch");
    assert.equal(busy.body.code, "thread_busy");
    busyThreads.delete(threadId);
    const live = appThreads.get(threadId)!;
    appThreads.set(threadId, { ...live, pinnedAt: yield* DateTime.now });
    const pinned = yield* send("POST", "/fenced-review/fence", "launch");
    assert.equal(pinned.body.code, "pinned");
    appThreads.set(threadId, live);
    assert.deepEqual(yield* store.getByThread(threadId), {
      dispatchRequestId: "fenced-review",
      verdictToken: reviewRequest("fenced-review").verdictToken,
    });

    const fenced = yield* send("POST", "/fenced-review/fence", "launch");
    assert.equal(fenced.status, 200);
    assert.deepInclude(fenced.body, { threadState: "sealed", launchKind: "review" });
    const signed = reviewRequest("fenced-review");
    assert.deepInclude(yield* decodeFenceResponse(fenced.body), {
      threadState: "sealed",
      launchKind: "review",
      executionProfile: "read_only",
      handoffCommit: signed.reviewSubject.handoffCommit,
      handoffRev: 3,
      reviewDepth: "deep",
      packetDigest: signed.packetDigest,
    });
    assert.isUndefined(yield* store.getByThread(threadId));
  }),
);

it.effect.each(["read_only", "worktree_full_access"] as const)(
  "delivers pass and rework verdicts for a launched %s review through the MCP tools",
  (executionProfile) =>
    Effect.gen(function* () {
      const { send, reviewRequest, reviewTools, repo, tokens, appThreads, runtime, initial } =
        yield* fixture(4, false, undefined, { repo: true });
      assert.isDefined(repo);
      const store = Option.getOrThrow(tokens);
      const { call, calls } = yield* reviewTools();
      const launch = Effect.fnUntraced(function* (id: string) {
        const signed = reviewRequest(id, { executionProfile });
        const launched = yield* send("POST", "", "launch", signed);
        assert.equal(launched.status, 201);
        return { signed, launched, threadId: ThreadId.make(String(launched.body.threadId)) };
      });
      const expectDelivered = (
        launched: Effect.Success<ReturnType<typeof launch>>,
        verdict: "pass" | "rework",
      ) => {
        const command = calls.at(-1);
        assert.isDefined(command);
        assert.equal(command.command, "t3-fleet");
        assert.deepEqual(command.args, ["lease", `review-${verdict}`, "--managed-verdict-stdin"]);
        const stdin = decodeVerdictStdin(command.stdin);
        assert.equal(stdin.verdict, verdict);
        assert.equal(stdin.verdictToken, launched.signed.verdictToken);
        assert.isTrue(
          Signing.verifyManagedLaunchEnvelope({
            envelope: stdin.verdictCredential,
            expectedKind: ManagedLaunchReviewVerdictCredentialKind,
            publicKeyBase64Url: host.publicKeyBase64Url,
            expectedKid: host.kid,
          }),
        );
        assert.deepInclude(stdin.verdictCredential.payload, {
          environmentId,
          threadId: launched.threadId,
          threadOrigin: "managed_review",
          dispatchRequestId: launched.signed.dispatchRequestId,
          beadId: launched.signed.beadId,
          handoffCommit: repo.head,
          handoffRev: 3,
          reviewDepth: "deep",
        });
      };

      const passing = yield* launch("review-pass");
      const fullAccess = executionProfile === "worktree_full_access";
      const thread = appThreads.get(passing.threadId)!;
      assert.equal(thread.runtimeMode, fullAccess ? "full-access" : "approval-required");
      assert.deepEqual(
        yield* issueClaimProcessEnvironment(thread).pipe(Effect.provide(runtime)),
        {},
      );
      assert.deepInclude(passing.launched.body, {
        launchKind: "review",
        executionProfile,
        handoffCommit: repo.head,
        branch: null,
      });
      const worktreePath = String(passing.launched.body.worktreePath);
      assert.equal(git(worktreePath, "rev-parse", "HEAD"), repo.head);
      assert.equal(git(worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
      const stat = yield* Effect.promise(() =>
        NodeFSP.stat(NodePath.join(worktreePath, "README.md")),
      );
      assert.equal(Boolean(stat.mode & 0o200), fullAccess);
      const replay = { status: 200, body: passing.launched.body };
      assert.deepEqual(yield* send("POST", "", "launch", passing.signed), replay);
      assert.deepEqual(yield* send("GET", "/review-pass", "read"), replay);
      const routePolicy = {
        preferred: [{ providerInstanceId: unsupportedId, model: "example-model" }],
      };
      const resolved = yield* send("POST", "/resolve", "read", {
        projectId,
        routePolicy,
        storeEpoch: initial.storeEpoch,
        launchKind: "review",
        executionProfile,
      });
      assert.equal(resolved.status, 503);
      assert.equal(resolved.body.code, "route_unavailable");
      const refused = yield* send(
        "POST",
        "",
        "launch",
        reviewRequest("unsupported-review", { executionProfile, routePolicy }),
      );
      assert.equal(refused.status, 503);
      assert.equal(refused.body.code, "route_unavailable");
      assert.deepInclude(yield* call(passing.threadId, "t3_review_openspec_validate", {}), {
        code: "capability_denied",
      });
      const diff = yield* call(passing.threadId, "t3_review_git_diff", {});
      assert.include(String(diff.diff), "+export const a = 2;");
      const passed = yield* call(passing.threadId, "t3_review_submit_pass", {
        summary: "Looks good",
      });
      assert.deepInclude(passed, {
        accepted: true,
        verdict: "pass",
        beadId: "bead-review-pass",
        handoffCommit: repo.head,
        reviewDepth: "deep",
      });
      expectDelivered(passing, "pass");
      assert.isUndefined(yield* store.getByThread(passing.threadId));
      assert.deepInclude(
        yield* call(passing.threadId, "t3_review_submit_pass", { summary: "Again" }),
        { code: "capability_denied" },
      );
      assert.lengthOf(calls, 1);

      const reworking = yield* launch("review-rework");
      const findings = [
        {
          severity: "p1" as const,
          pathOrInvariant: "src/a.ts",
          evidence: "a changed to 2",
          requestedCorrection: "Keep a at 1",
        },
      ];
      const reworked = yield* call(reworking.threadId, "t3_review_submit_rework", {
        summary: "Needs work",
        findings,
      });
      assert.deepInclude(reworked, { accepted: true, verdict: "rework", findingCount: 1 });
      expectDelivered(reworking, "rework");
      assert.isUndefined(yield* store.getByThread(reworking.threadId));
      assert.deepInclude(
        yield* call(reworking.threadId, "t3_review_submit_rework", { summary: "Again", findings }),
        { code: "capability_denied" },
      );
      assert.lengthOf(calls, 2);
    }),
);
