// oxlint-disable t3code/no-mock-soup-in-tests -- The existing HTTP fixture controls downstream failures and races while exercising real signing, SQLite receipts, and routing.
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
// oxlint-disable effecttsgo/node-builtin-import -- The fixture writes temporary signing keys and policy files.
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import {
  AuthOrchestrationLaunchScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ManagedLaunchClaimCredentialKind,
  ManagedLaunchIdentityAssertionKind,
  ManagedLaunchStartGrantKind,
  ManagedLaunchReadResponse,
  ManagedLaunchResolveResponse,
  type ManagedLaunchManualDigestRequest,
  type ManagedLaunchDaemonDigestRequest,
} from "@t3tools/contracts/managedLaunch";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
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
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentAuth, ServerAuthInvalidCredentialError } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment, ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { __testing as mcpRegistryTesting, McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import {
  emptyProjection,
  layer as projectionStoreLayer,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import { OrchestratorDelegationFenceError } from "../orchestration-v2/Orchestrator.ts";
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
import * as Signing from "./Signing.ts";
import * as StoreEpoch from "./StoreEpoch.ts";
import { ManagedLaunchCreation } from "./threadStamp.ts";

const { ledger, host } = vectors.testKeys;
const projectId = ProjectId.make("example-project");
const environmentId = EnvironmentId.make("example-environment");
const providerInstanceId = ProviderInstanceId.make("example-provider");
const poolId = ProviderInstanceId.make("example-pool");
const accountId = ProviderInstanceId.make("example-account");
const disabledId = ProviderInstanceId.make("example-disabled");
const unsupportedId = ProviderInstanceId.make("example-unsupported");
const prefix = "/api/managed-launches";
const decodeReadResponse = Schema.decodeUnknownEffect(ManagedLaunchReadResponse);
const decodeResolveResponse = Schema.decodeUnknownEffect(ManagedLaunchResolveResponse);
const parseJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const scopes = {
  launch: [AuthOrchestrationLaunchScope],
  read: [AuthOrchestrationReadScope],
  operate: [AuthOrchestrationOperateScope],
} as const;

const fixture = Effect.fn("ManagedLaunchHttpTest.fixture")(function* (
  maxConcurrentLaunches = 1,
  onDisk = false,
  peer?: PeerMcpClient["Service"],
) {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "managed-launch-http-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { force: true, recursive: true })),
  );
  const policyFile = NodePath.join(directory, "policy.json");
  const keyFile = NodePath.join(directory, "key.json");
  const sidecar = NodePath.join(directory, "epoch.json");
  const setupWaiting = yield* Deferred.make<void>();
  const releaseSetup = yield* Deferred.make<void>();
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
  const boundary = Layer.mergeAll(
    Layer.mock(ProjectionStoreV2)({
      getThreadTitles: projections.getThreadTitles,
      getThread: (threadId) => {
        const thread = appThreads.get(threadId);
        return thread === undefined
          ? Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }))
          : Effect.succeed(thread);
      },
    }),
    Layer.mock(ThreadLaunchService)({
      launch: Effect.fn("ManagedLaunchHttpTest.launch")(function* (input) {
        if (input.title === "bead-transient") {
          return yield* new ThreadLaunchError({
            operation: "create-thread",
            cause: "private diagnostic",
            commandId: input.commandId,
            projectId,
          });
        }
        if (input.title === "bead-provider-disabled") {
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
          branch: "example-branch",
          worktreePath: directory,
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
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id,
            runtime_mode, interaction_mode, created_at, updated_at, payload_json, managed_launch_json
          ) VALUES (
            ${thread.id}, ${projectId}, ${thread.title}, ${providerInstanceId}, ${providerInstanceId},
            ${thread.runtimeMode}, ${thread.interactionMode}, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)},
            json_object('beadId', ${creation.stamp.beadId}, 'dispatchRequestId', ${creation.stamp.dispatchRequestId}),
            ${JSON.stringify(creation.stamp)}
          )
        `.pipe(Effect.orDie);
        appThreads.set(thread.id, thread);
        return {
          threadId: thread.id,
          projection: emptyProjection({ payload: thread, occurredAt: now }),
          resumed: false,
        };
      }),
    }),
    Layer.mock(ThreadManagementService)({
      sealDelegation: Effect.fn("ManagedLaunchHttpTest.sealDelegation")(function* ({ threadId }) {
        if (busyThreads.has(threadId)) {
          return yield* new OrchestratorDelegationFenceError({ threadId, code: "thread_busy" });
        }
        const thread = appThreads.get(threadId);
        assert.isDefined(thread);
        if (thread.pinnedAt != null && thread.delegationSealedAt == null) {
          return yield* new OrchestratorDelegationFenceError({ threadId, code: "pinned" });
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
                workspaceRoot: directory,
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
        [providerInstanceId, poolId, accountId, disabledId, unsupportedId].map((instanceId) => ({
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
    Layer.mock(ServerSettingsService)({
      getCachedSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          [providerInstanceId, poolId, accountId, disabledId, unsupportedId].map((id) => [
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
    Layer.provide(
      Layer.merge(
        boundary,
        Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({
          awaitWorkspaceRelease: (threadId) =>
            appThreads.get(threadId)?.title === "bead-slow"
              ? Deferred.succeed(setupWaiting, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseSetup)),
                )
              : Effect.void,
        }),
      ),
    ),
    Layer.provideMerge(StoreEpoch.layer),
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

  const send = (method: string, suffix: string, token?: string, body?: unknown, rawBody?: string) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://localhost${prefix}${suffix}`, {
          method,
          ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
          ...(rawBody !== undefined
            ? { body: rawBody }
            : body === undefined
              ? {}
              : { body: JSON.stringify(body) }),
        }),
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
  const watermark = Effect.promise(async () => parseJson(await NodeFSP.readFile(sidecar, "utf8")));
  return {
    send,
    registry,
    request,
    initial,
    appThreads,
    sql,
    runtime,
    busyThreads,
    setupWaiting,
    releaseSetup,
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
    ]);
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

it.effect("serves reads and admits other beads while workspace setup is pending", () =>
  Effect.gen(function* () {
    const { send, request, setupWaiting, releaseSetup, watermark, appThreads } = yield* fixture(2);
    const slow = yield* send(
      "POST",
      "",
      "launch",
      request("slow", {
        routePolicy: {
          preferred: [{ providerInstanceId, model: "example-model", effort: "high" }],
        },
      }),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(setupWaiting);
    assert.equal((yield* send("GET", "/slow", "read")).body.result, "started");
    assert.equal((yield* watermark).highWaterLaunchSeq, 1);
    assert.equal((yield* send("POST", "", "launch", request("other"))).status, 201);
    const capped = yield* send(
      "POST",
      "",
      "launch",
      request("capped", { baseSha: "0".repeat(40) }),
    );
    assert.equal(capped.status, 429);
    assert.equal((yield* send("GET", "/capped", "read")).body.result, "unknown");
    yield* Deferred.succeed(releaseSetup, undefined);
    const launched = yield* Fiber.join(slow);
    assert.equal(launched.status, 201);
    assert.deepEqual(
      appThreads.get(ThreadId.make(String(launched.body.threadId)))?.modelSelection.options,
      [{ id: "effort", value: "high" }],
    );
    assert.equal((yield* watermark).highWaterLaunchSeq, 4);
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
