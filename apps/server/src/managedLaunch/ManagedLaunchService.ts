// oxlint-disable effecttsgo/node-builtin-import -- Managed launches assign random thread IDs before admission.
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AutoPoolThreadClass } from "@t3tools/contracts/autoPoolHints";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ManagedLaunchCreateRequest,
  ManagedLaunchBackgroundCreateRequest,
  canonicalBackgroundPayloadDigestInput,
  ManagedLaunchResolveRequest,
  ManagedLaunchRealizedRoute,
  ManagedLaunchReviewCreateRequest,
  ManagedLaunchReviewDepth,
  ManagedLaunchReviewExecutionProfile,
  ManagedLaunchReviewStartGrantKind,
  ManagedLaunchStartGrantKind,
  ManagedLaunchErrorCode,
  isManagedLaunchDeadlineExpired,
  shouldTombstoneManagedLaunchRefusal,
} from "@t3tools/contracts/managedLaunch";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpManagedSubagentRegisterResult,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  autoPoolOwnerId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "node:crypto";

import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { hasDelegationSealBlocker } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { hasManagedLaunchTables } from "../persistence/Migrations.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { GitVcsDriver, resolvePinnedGitBase } from "../vcs/GitVcsDriver.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import * as ReviewSandbox from "./ReviewSandbox.ts";
import { ReviewVerdictTokenStore } from "./ReviewVerdictTokenStore.ts";
import * as ReviewWorktree from "./ReviewWorktree.ts";
import * as Signing from "./Signing.ts";
import { StoreEpochService } from "./StoreEpoch.ts";
import { ManagedLaunchCreation } from "./threadStamp.ts";

type RealizedRoute = typeof ManagedLaunchRealizedRoute.Type;

const decodeRecordPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      realizedRoute: Schema.optional(ManagedLaunchRealizedRoute),
      baseSha: Schema.optional(Schema.String),
      launchKind: Schema.optional(Schema.Literals(["implement", "review", "background"])),
      executionProfile: Schema.optional(ManagedLaunchReviewExecutionProfile),
      handoffCommit: Schema.optional(Schema.String),
      handoffRev: Schema.optional(Schema.Number),
      reviewDepth: Schema.optional(ManagedLaunchReviewDepth),
      packetDigest: Schema.optional(Schema.String),
    }),
  ),
);
const encodeRecordPayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type DaemonParentRequest = Pick<
  ManagedLaunchCreateRequest,
  "parentThreadId" | "parentEnvironmentId" | "parentTitle" | "dispatchRequestId"
> & { readonly beadId?: string };

type DispatchRequestId = ManagedLaunchCreateRequest["dispatchRequestId"];
type LaunchKind = "implement" | "review" | "background";

const remoteParentRetry = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

const tierRank = { standard: 0, priority: 1, fast: 1, ultrafast: 2 } as const;

const effortOption = (driver: ProviderDriverKind) =>
  driver === "claudeAgent" ? "effort" : driver === "pi" ? "thinking" : "reasoningEffort";

type WorktreeCheckError = Effect.Error<
  ReturnType<ThreadLaunchService["Service"]["checkWorktreeBase"]>
>;

interface Receipt {
  readonly state: "pending" | "started" | "tombstoned";
  readonly request_digest: string;
  readonly payload_json: string;
  readonly thread_id: string | null;
  readonly node_id: string | null;
  readonly refusal_code: string | null;
  readonly remote_parent_pending: number;
}

export const BaseShaResolver = Context.Reference<
  | ((
      cwd: string,
      input: Pick<ManagedLaunchCreateRequest, "baseSha" | "fetchRemote" | "fetchBranch">,
    ) => Effect.Effect<boolean>)
  | undefined
>("t3/managedLaunch/BaseShaResolver", { defaultValue: () => undefined });

const failure = (code: ManagedLaunchErrorCode, fields: Record<string, unknown> = {}) => ({
  code,
  message: code.replaceAll("_", " "),
  ...fields,
});

const isRefusal = Schema.is(ManagedLaunchErrorCode);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const decodeCreate = Schema.decodeUnknownOption(ManagedLaunchCreateRequest, {
  onExcessProperty: "error",
});
const decodeBackgroundCreate = Schema.decodeUnknownOption(ManagedLaunchBackgroundCreateRequest, {
  onExcessProperty: "error",
});
const decodeReviewCreate = Schema.decodeUnknownOption(ManagedLaunchReviewCreateRequest, {
  onExcessProperty: "error",
});
const asObject = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const epochs = yield* StoreEpochService;
  const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
  const projections = yield* ProjectionStoreV2;
  const threads = yield* ThreadManagementService;
  const launches = yield* ThreadLaunchService;
  const projects = yield* ProjectService;
  const providers = yield* ProviderRegistry;
  const baseShaResolver = yield* BaseShaResolver;
  const git = yield* Effect.serviceOption(GitVcsDriver);
  const checkBaseSha =
    baseShaResolver ??
    ((
      cwd: string,
      request: Pick<ManagedLaunchCreateRequest, "baseSha" | "fetchRemote" | "fetchBranch">,
    ) =>
      Option.isSome(git)
        ? resolvePinnedGitBase(git.value, { cwd, ...request })
        : Effect.succeed(false));
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const adapters = yield* Effect.serviceOption(ProviderAdapterRegistryV2);
  const admission = yield* Semaphore.make(1);
  const cleanupScope = yield* Effect.scope;
  const inFlightCreates = new Set<DispatchRequestId>();
  const peer = Option.getOrUndefined(yield* Effect.serviceOption(PeerMcpClient));
  const remoteRegistrations = yield* FiberMap.make<DispatchRequestId>();
  const registrationSlots = yield* Semaphore.make(4);
  const verdictTokens = yield* Effect.serviceOption(ReviewVerdictTokenStore);
  const paths = yield* Effect.serviceOption(Path.Path);
  // Captured like BaseShaResolver so overrides reach request fibers too.
  const sandboxProbe = yield* ReviewSandbox.ReviewSandboxProbe;
  const objectResolver = yield* ReviewWorktree.ReviewObjectResolver;
  const probeDocsSandbox = () =>
    ReviewSandbox.probeDocsOpenspecSandbox().pipe(
      Effect.provideService(ReviewSandbox.ReviewSandboxProbe, sandboxProbe),
    );
  const resolveReviewObjects = (input: ReviewWorktree.ResolvePinnedReviewObjectsInput) =>
    ReviewWorktree.resolvePinnedReviewObjects(input).pipe(
      Effect.provideService(ReviewWorktree.ReviewObjectResolver, objectResolver),
    );
  const reviewWorktreesRoot = Effect.gen(function* () {
    const settings =
      Option.isSome(serverSettings) && Option.isSome(paths)
        ? yield* serverSettings.value.getCachedSettings ?? Effect.undefined
        : undefined;
    if (settings === undefined || Option.isNone(paths)) return config.worktreesDir;
    return (
      resolveWorktreesDirectory(
        settings.worktreesDirectory,
        config.worktreesDir,
        paths.value,
        yield* HostProcess.HomeDirectory,
      ) ?? config.worktreesDir
    );
  });
  const revokeVerdictToken = (id: string | null | undefined, threadId?: ThreadId) =>
    Option.isNone(verdictTokens)
      ? Effect.void
      : Effect.gen(function* () {
          if (id != null && id.length > 0) yield* verdictTokens.value.deleteByDispatchRequest(id);
          if (threadId !== undefined) yield* verdictTokens.value.deleteByThread(threadId);
        });

  const getTrust = Effect.fn("ManagedLaunchService.getTrust")(function* () {
    const path = config.managedLaunchPolicyFile;
    if (path === undefined) return undefined;
    return yield* Effect.tryPromise({
      try: () => Signing.loadManagedLaunchTrustStore(path, config.managedLaunchPubkeysFile),
      catch: () => "invalid_trust_store" as const,
    }).pipe(Effect.orElseSucceed(() => undefined));
  });
  const getClaimKey = Effect.fn("ManagedLaunchService.getClaimKey")(function* () {
    const path = config.managedLaunchClaimKeyFile;
    if (path === undefined) return undefined;
    return yield* Effect.tryPromise({
      try: () => Signing.loadHostClaimSigningKey(path, config.managedLaunchClaimKeyId),
      catch: () => "invalid_claim_key" as const,
    }).pipe(
      Effect.catch(() =>
        Effect.logError("Managed launch claim key could not be loaded.").pipe(Effect.as(undefined)),
      ),
    );
  });

  const launchCapableAdapter = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId | undefined,
    kind: LaunchKind = "implement",
  ) {
    if (instanceId === undefined || Option.isNone(adapters)) return undefined;
    const adapter = yield* adapters.value
      .get(instanceId)
      .pipe(Effect.orElseSucceed(() => undefined));
    const capable =
      kind !== "implement"
        ? adapter?.supportsReviewReadOnlyProfile === true
        : adapter?.supportsClaimProcessEnvironment === true;
    return capable ? adapter : undefined;
  });

  const resolveRoute = Effect.fn("ManagedLaunchService.resolveRoute")(function* (
    policy: ManagedLaunchCreateRequest["routePolicy"],
    projectId: ProjectId,
    kind: LaunchKind = "implement",
  ) {
    const autoPoolThreadClass: AutoPoolThreadClass =
      policy.autoPoolThreadClass === "interactive" ? "long_lived" : "ephemeral";
    const eligible = (route: RealizedRoute, modelSelection: ModelSelection) => ({
      route,
      modelSelection,
      autoPoolThreadClass,
    });
    if (Option.isNone(serverSettings) || Option.isNone(adapters)) return undefined;
    const settings = yield* serverSettings.value.getCachedSettings ?? Effect.undefined;
    if (settings === undefined) return undefined;
    const { providerInstances } = settings;
    const available = yield* providers.getProviders;
    for (const arm of policy.preferred) {
      const provider = available.find(({ instanceId }) => instanceId === arm.providerInstanceId);
      if (
        provider === undefined ||
        !provider.enabled ||
        !provider.installed ||
        provider.status !== "ready" ||
        autoPoolOwnerId(providerInstances, provider.instanceId) !== undefined ||
        (policy.allowedProviders !== undefined &&
          !policy.allowedProviders.includes(provider.driver) &&
          !policy.allowedProviders.includes(provider.instanceId))
      )
        continue;
      const model = provider.models.find(({ slug }) => slug === arm.model);
      if (
        model === undefined ||
        !resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
      )
        continue;
      const adapter = yield* launchCapableAdapter(provider.instanceId, kind);
      if (adapter === undefined) continue;

      const serviceTier = arm.serviceTier ?? "standard";
      if (
        (policy.fastMode !== true && serviceTier !== "standard") ||
        (policy.maxServiceTier !== undefined &&
          tierRank[serviceTier] > tierRank[policy.maxServiceTier])
      )
        continue;

      const descriptors = model.capabilities?.optionDescriptors ?? [];
      const effort =
        descriptors.find((descriptor) => descriptor.role === "reasoning") ??
        descriptors.find(({ id }) => id === effortOption(provider.driver));
      if (
        arm.effort !== undefined &&
        !(effort?.type === "select" && effort.options.some(({ id }) => id === arm.effort))
      )
        continue;

      const tier = descriptors.find(({ id }) => id === "serviceTier");
      const fastMode = descriptors.find(({ id }) => id === "fastMode");
      const tierChoice =
        tier?.type === "select"
          ? (tier.options.find(({ id }) => id === serviceTier) ??
            (serviceTier === "standard"
              ? tier.options.find(({ id }) => id === "default")
              : undefined))
          : undefined;
      if (
        (tier?.type === "select" && tierChoice === undefined) ||
        (tierChoice === undefined &&
          serviceTier !== "standard" &&
          !(serviceTier === "fast" && fastMode?.type === "boolean"))
      )
        continue;

      const modelSelection = {
        instanceId: provider.instanceId,
        model: arm.model,
        options: [
          ...(arm.effort === undefined || effort === undefined
            ? []
            : [{ id: effort.id, value: arm.effort }]),
          ...(tierChoice === undefined ? [] : [{ id: "serviceTier", value: tierChoice.id }]),
          ...(fastMode?.type !== "boolean"
            ? []
            : [{ id: "fastMode", value: serviceTier === "fast" }]),
        ],
      };
      const pool = adapter.previewPoolSelection;
      const preview =
        pool === undefined
          ? undefined
          : yield* pool(modelSelection, projectId, autoPoolThreadClass, settings);
      if (pool !== undefined && preview === undefined) continue;
      const realizedEffort =
        preview?.modelSelection.options?.find(({ id }) => id === effort?.id)?.value ??
        arm.effort ??
        (effort?.type === "select"
          ? (effort.currentValue ?? effort.options.find(({ isDefault }) => isDefault)?.id)
          : undefined);
      return eligible(
        {
          ...arm,
          ...(typeof realizedEffort === "string" ? { effort: realizedEffort } : {}),
          serviceTier,
          autoPoolThreadClass,
          ...(preview === undefined
            ? {}
            : {
                poolInstanceId: provider.instanceId,
                accountRef: preview.accountRef,
              }),
        },
        preview === undefined
          ? modelSelection
          : {
              ...preview.modelSelection,
              instanceId: provider.instanceId,
            },
      );
    }
  });

  const getReceipt = Effect.fn("ManagedLaunchService.getReceipt")(function* (id: string) {
    const [row] = yield* sql<Receipt>`
      SELECT state, request_digest, payload_json, thread_id, node_id, refusal_code,
        json_extract(payload_json, '$.remoteParentPending') IS 1 AS remote_parent_pending
      FROM managed_launch_requests WHERE dispatch_request_id = ${id}
    `;
    return row;
  });

  const getThread = (id: string) =>
    projections
      .getThread(ThreadId.make(id))
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.undefined }));

  const resolveDaemonParent = Effect.fn("ManagedLaunchService.resolveDaemonParent")(function* (
    request: DaemonParentRequest,
  ) {
    const parentId =
      request.parentThreadId === undefined ? undefined : ThreadId.make(request.parentThreadId);
    const localParent =
      request.parentEnvironmentId === undefined || request.parentEnvironmentId === environmentId;
    const parent = parentId !== undefined && localParent ? yield* getThread(parentId) : undefined;
    return {
      parent,
      invalid:
        parentId !== undefined &&
        localParent &&
        (parent === undefined || parent.deletedAt !== null),
    };
  });

  const daemonParentMetadata = Effect.fn("ManagedLaunchService.daemonParentMetadata")(function* (
    request: DaemonParentRequest,
    parent: OrchestrationV2AppThread | undefined,
    baseRef?: string,
  ) {
    const parentId =
      request.parentThreadId === undefined ? undefined : ThreadId.make(request.parentThreadId);
    const parentTitle =
      request.parentTitle ??
      (parent === undefined
        ? undefined
        : (yield* projections.getThreadTitles([parent.id]))[parent.id]?.trim() || undefined);
    const { parentEnvironmentId } = request;
    const delegatedFrom =
      parentId === undefined ||
      parentEnvironmentId === undefined ||
      parentEnvironmentId === environmentId
        ? undefined
        : {
            environmentId: parentEnvironmentId,
            threadId: parentId,
            title: request.parentTitle ?? parentId,
            ...(request.beadId === undefined ? {} : { beadId: request.beadId }),
            dispatchRequestId: request.dispatchRequestId,
            ...(baseRef === undefined ? {} : { baseRef }),
          };
    return {
      needsRemoteParent: delegatedFrom !== undefined,
      stamp: {
        ...(parentId === undefined ? {} : { parentThreadId: parentId }),
        ...(parentTitle === undefined ? {} : { parentTitle }),
        ...(parentEnvironmentId === undefined ? {} : { parentEnvironmentId }),
      },
      creation: {
        ...(parent === undefined
          ? {}
          : {
              lineage: {
                parentThreadId: parent.id,
                relationshipToParent: "subagent" as const,
                rootThreadId: parent.lineage.rootThreadId,
              },
            }),
        ...(delegatedFrom === undefined ? {} : { delegatedFrom }),
      },
    };
  });

  const registerRemoteParent = Effect.fn("ManagedLaunchService.registerRemoteParent")(function* (
    id: DispatchRequestId,
    threadId: ThreadId,
  ) {
    if (peer === undefined) return;
    const receipt = yield* getReceipt(id);
    if (receipt?.remote_parent_pending !== 1 || receipt.thread_id !== threadId) return;
    const thread = yield* getThread(threadId);
    const parent = thread?.delegatedFrom;
    const stamp = thread?.managedLaunch;
    if (
      thread === undefined ||
      thread.deletedAt !== null ||
      parent === undefined ||
      stamp?.launchPath !== "daemon" ||
      stamp.dispatchRequestId !== id ||
      parent.environmentId === environmentId
    )
      return;

    const { instanceId, model } = thread.modelSelection;
    yield* peer.call({
      environmentId: parent.environmentId,
      tool: "t3_managed_subagent_register",
      arguments: {
        parentThreadId: parent.threadId,
        childThreadId: thread.id,
        runId: derive.run({ threadId, ordinal: 1 }),
        ...(stamp.beadId === undefined ? {} : { beadId: stamp.beadId }),
        dispatchRequestId: id,
        title: thread.title,
        modelSelection: { instanceId, model },
      },
      // This call is made by the daemon. The receiving link still caps its access.
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      sender: { environmentId, threadId, title: thread.title },
      success: OrchestratorMcpManagedSubagentRegisterResult,
    });
    yield* sql`
      UPDATE managed_launch_requests
      SET payload_json = json_remove(payload_json, '$.remoteParentPending')
      WHERE dispatch_request_id = ${id} AND thread_id = ${threadId}
    `;
  });

  const enqueueRemoteParent = (id: DispatchRequestId, threadId: ThreadId) =>
    peer === undefined
      ? Effect.void
      : registrationSlots
          .withPermit(registerRemoteParent(id, threadId).pipe(Effect.timeout("30 seconds")))
          .pipe(
            Effect.retry({
              times: 12,
              schedule: remoteParentRetry,
              while: (error) =>
                !isMcpFailure(error) ||
                (error.code !== "thread_not_found" && error.code !== "capability_denied"),
            }),
            Effect.catchCause((cause) =>
              Effect.logWarning("Managed launch parent registration paused", { threadId, cause }),
            ),
            Effect.interruptible,
            (effect) => FiberMap.run(remoteRegistrations, id, effect, { onlyIfMissing: true }),
            Effect.asVoid,
          );

  const reconcileRemoteParents = Effect.fn("ManagedLaunchService.reconcileRemoteParents")(
    function* () {
      if (peer === undefined) return;
      const hasTables = yield* hasManagedLaunchTables().pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      if (!hasTables) return;
      const pending = yield* sql<{ dispatch_request_id: DispatchRequestId; thread_id: string }>`
        SELECT m.dispatch_request_id, m.thread_id
        FROM managed_launch_requests AS m
        JOIN orchestration_v2_projection_threads AS t ON t.thread_id = m.thread_id
        WHERE m.launch_path = 'daemon' AND m.state IN ('pending', 'started')
          AND t.deleted_at IS NULL
          AND json_extract(m.payload_json, '$.remoteParentPending') = 1
      `;
      yield* Effect.forEach(
        pending,
        (row) => enqueueRemoteParent(row.dispatch_request_id, ThreadId.make(row.thread_id)),
        { discard: true },
      );
    },
  );

  const read = Effect.fn("ManagedLaunchService.read")(function* (id: string) {
    const snapshot = yield* epochs.getSnapshot();
    const row = yield* getReceipt(id);
    const common = {
      dispatchRequestId: id,
      storeEpoch: snapshot.storeEpoch,
      maxEventSequence: snapshot.maxEventSequence,
    };
    if (row === undefined) return { ...common, result: "unknown" as const };
    if (row.state === "tombstoned") {
      return { ...common, result: "never_started" as const, refusalCode: row.refusal_code };
    }
    const thread = row.thread_id === null ? undefined : yield* getThread(row.thread_id);
    if (thread === undefined) return { ...common, result: "unknown" as const };
    const [active] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${thread.id} AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      LIMIT 1
    `;
    // `quiescent` promises that a fence will not find the thread busy.
    const busy =
      active !== undefined ||
      (thread.deletedAt === null &&
        thread.delegationSealedAt == null &&
        (yield* hasDelegationSealBlocker(projections, thread.id)));
    const payload = Option.getOrUndefined(decodeRecordPayload(row.payload_json));
    return {
      ...common,
      result: "started" as const,
      threadId: thread.id,
      nodeId: row.node_id,
      threadState:
        thread.delegationSealedAt != null
          ? ("sealed" as const)
          : busy
            ? ("busy" as const)
            : thread.deletedAt !== null
              ? ("terminal" as const)
              : ("quiescent" as const),
      sealedAt:
        thread.delegationSealedAt == null ? null : DateTime.formatIso(thread.delegationSealedAt),
      ...payload,
      worktreePath: thread.worktreePath,
      branch: thread.branch,
    };
  });

  const insertReceipt = Effect.fn("ManagedLaunchService.insertReceipt")(function* (input: {
    id: string;
    beadId: string;
    projectId: string;
    launchPath: "daemon" | "manual";
    digest: string;
    state: Receipt["state"];
    threadId?: string;
    nodeId?: string;
    refusal?: string;
    payload?: unknown;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* epochs.getSnapshot();
        const seq = current.highWaterLaunchSeq + 1;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
        INSERT INTO managed_launch_requests (
          dispatch_request_id, launch_path, project_id, bead_id, state, request_digest,
          payload_json, thread_id, node_id, refusal_code, store_epoch, launch_seq, created_at, updated_at
        ) VALUES (
          ${input.id}, ${input.launchPath}, ${input.projectId}, ${input.beadId}, ${input.state},
          ${input.digest}, ${yield* encodeRecordPayload(input.payload ?? {})}, ${input.threadId ?? null},
          ${input.nodeId ?? null}, ${input.refusal ?? null}, ${current.storeEpoch}, ${seq}, ${now}, ${now}
        )
      `;
        return yield* epochs.advanceLaunchWatermark(seq);
      }),
    );
  });

  const updateReceipt = Effect.fn("ManagedLaunchService.updateReceipt")(function* (
    id: string,
    state: "started" | "tombstoned",
    details: { nodeId?: string; refusal?: string } = {},
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* epochs.getSnapshot();
        const seq = current.highWaterLaunchSeq + 1;
        const now = DateTime.formatIso(yield* DateTime.now);
        const changed = yield* sql`
        UPDATE managed_launch_requests
        SET state = ${state}, node_id = COALESCE(${details.nodeId ?? null}, node_id),
          refusal_code = ${details.refusal ?? null}, updated_at = ${now}, launch_seq = ${seq}
        WHERE dispatch_request_id = ${id} AND state = 'pending'
        RETURNING dispatch_request_id
      `;
        if (changed.length > 0) yield* epochs.advanceLaunchWatermark(seq);
      }),
    );
  });

  const clearUncommitted = Effect.fn("ManagedLaunchService.clearUncommitted")(function* (
    id: DispatchRequestId,
    threadId: ThreadId,
  ) {
    inFlightCreates.delete(id);
    if ((yield* getThread(threadId)) !== undefined) return;
    yield* sql`
      DELETE FROM managed_launch_requests WHERE dispatch_request_id = ${id} AND state = 'pending'
    `;
  });

  // Settled or archived managed-receipt threads release leases only by conditional sealing, so
  // reopened threads are preserved and sealed threads cannot be reactivated by any wake path.
  const tryReclaimSettledThread = Effect.fn("ManagedLaunchService.tryReclaimSettledThread")(
    function* (threadId: ThreadId) {
      const sealed = yield* threads
        .sealDelegation({
          commandId: CommandId.make(`managed-launch-reclaim:${NodeCrypto.randomUUID()}`),
          threadId,
          onlyIfSettledOrArchived: true,
        })
        .pipe(Effect.result);
      if (sealed._tag === "Failure") {
        if (
          sealed.failure._tag === "OrchestratorDelegationFenceError" &&
          (sealed.failure.code === "thread_busy" ||
            sealed.failure.code === "pinned" ||
            sealed.failure.code === "not_delegated")
        ) {
          return false;
        }
        if (sealed.failure._tag === "OrchestratorProjectionError") {
          const current = yield* getThread(threadId);
          if (current === undefined || current.deletedAt !== null) return true;
        }
        yield* Effect.logWarning("Could not seal settled managed thread to reclaim lease.", {
          threadId,
          error: sealed.failure._tag,
        });
        return false;
      }
      yield* revokeVerdictToken(undefined, threadId);
      return true;
    },
  );

  interface BeadCandidate {
    readonly thread_id: string;
    readonly dispatch_request_id: string | null;
    readonly reclaimable: number;
  }

  // Reviews and implementations of one bead hold separate leases, so neither blocks the other.
  // Only verified managed receipts belonging to this project are eligible for automatic reclamation.
  const inspectActiveBead = Effect.fn("ManagedLaunchService.inspectActiveBead")(function* (
    beadId: string,
    projectId: ProjectId,
    kind: LaunchKind = "implement",
    excludeThreadId?: ThreadId,
  ) {
    const candidates = yield* sql<BeadCandidate>`
      SELECT
        t.thread_id,
        json_extract(t.payload_json, '$.dispatchRequestId') AS dispatch_request_id,
        (
          (t.archived_at IS NOT NULL OR json_extract(t.payload_json, '$.settledAt') IS NOT NULL)
          AND t.project_id = ${projectId}
          AND t.managed_launch_json IS NOT NULL
          AND (${excludeThreadId ?? null} IS NULL OR t.thread_id != ${excludeThreadId ?? null})
          AND EXISTS (
            SELECT 1 FROM managed_launch_requests AS m
            WHERE m.thread_id = t.thread_id
              AND m.project_id = ${projectId}
              AND m.state IN ('pending', 'started')
          )
        ) AS reclaimable
      FROM orchestration_v2_projection_threads AS t
      WHERE t.deleted_at IS NULL AND t.delegation_sealed_at IS NULL
        AND json_extract(t.payload_json, '$.beadId') = ${beadId}
        AND ${
          kind === "review"
            ? sql`json_extract(t.managed_launch_json, '$.launchKind') = 'review'`
            : sql`(t.managed_launch_json IS NOT NULL
          OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          OR json_type(t.payload_json, '$.delegatedFrom') = 'object')
          AND COALESCE(json_extract(t.managed_launch_json, '$.launchKind'), 'implement') != 'review'`
        }
    `;
    const conflict = candidates.find((candidate) => candidate.reclaimable !== 1);
    return {
      conflict,
      reclaimable: conflict === undefined ? candidates : [],
    };
  });

  // Read-only feasibility check so an infeasible cap/bead reclamation avoids sealing idle peers.
  const canLikelyReclaim = Effect.fn("ManagedLaunchService.canLikelyReclaim")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* getThread(threadId);
    if (thread === undefined || thread.deletedAt !== null) return true;
    return thread.pinnedAt == null && !(yield* hasDelegationSealBlocker(projections, threadId));
  });

  const reclaimBeadCandidates = Effect.fn("ManagedLaunchService.reclaimBeadCandidates")(function* (
    candidates: ReadonlyArray<BeadCandidate>,
    reclaimedIds?: Set<ThreadId>,
  ) {
    for (const candidate of candidates) {
      if (!(yield* canLikelyReclaim(ThreadId.make(candidate.thread_id)))) return candidate;
    }
    for (const candidate of candidates) {
      const threadId = ThreadId.make(candidate.thread_id);
      if (!(yield* tryReclaimSettledThread(threadId))) return candidate;
      reclaimedIds?.add(threadId);
    }
    return undefined;
  });

  const withManualAdmission = Effect.fn("ManagedLaunchService.withManualAdmission")(function* <
    A,
    E,
    R,
    R2 = never,
  >(
    input: Pick<
      OrchestratorMcpDelegateTaskInput,
      | "beadId"
      | "dispatchRequestId"
      | "task"
      | "isolation"
      | "baseRef"
      | "startFromOrigin"
      | "target"
      | "runtimeMode"
      | "interactionMode"
      | "startDeadline"
      | "startGrant"
    >,
    projectId: ProjectId,
    threadId: ThreadId,
    launch: Effect.Effect<A, E, R>,
    replaying = false,
    validation?: {
      readonly check: Effect.Effect<void, WorktreeCheckError, R2>;
      readonly describe: (error: WorktreeCheckError) => OrchestratorMcpFailure;
    },
    providerInstanceId?: ProviderInstanceId,
  ) {
    const validate =
      validation === undefined
        ? Effect.void
        : validation.check.pipe(Effect.mapError(validation.describe));
    const { beadId, dispatchRequestId, startGrant, startDeadline } = input;
    if (
      config.managedLaunchPolicyFile === undefined ||
      beadId === undefined ||
      (replaying &&
        (dispatchRequestId === undefined || (yield* getReceipt(dispatchRequestId)) === undefined))
    ) {
      return yield* Effect.andThen(validate, launch);
    }
    const trust = yield* getTrust();
    const refuse = (message: string) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message });
    if (trust === undefined) return yield* refuse("project_not_launchable");
    const policy = Object.hasOwn(trust.projects, projectId) ? trust.projects[projectId] : undefined;
    if (policy?.requireStartGrantForBeads !== true) return yield* Effect.andThen(validate, launch);
    if (
      startGrant === undefined ||
      dispatchRequestId === undefined ||
      startDeadline === undefined
    ) {
      return yield* refuse("grant_invalid");
    }
    const digest = Signing.computeManualPayloadDigest({
      dispatchRequestId,
      beadId,
      projectId,
      environmentId,
      taskSha256: Signing.sha256Prefixed(input.task),
      isolation: input.isolation ?? "shared",
      ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
      ...(input.startFromOrigin === undefined ? {} : { startFromOrigin: input.startFromOrigin }),
      ...(input.target === undefined ? {} : { target: input.target }),
      ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
      ...(input.interactionMode === undefined ? {} : { interactionMode: input.interactionMode }),
      startDeadline,
    });
    const grant = startGrant.payload;
    if (
      !Signing.verifyManagedLaunchStartGrant({ trust, envelope: startGrant, projectId }) ||
      grant.launchPath !== "manual" ||
      grant.environmentId !== environmentId ||
      grant.projectId !== projectId ||
      grant.beadId !== beadId ||
      grant.dispatchRequestId !== dispatchRequestId ||
      grant.startDeadline !== startDeadline ||
      grant.payloadDigest !== digest
    )
      return yield* refuse("grant_invalid");
    const preflight =
      validation === undefined ||
      replaying ||
      (yield* getReceipt(dispatchRequestId)) !== undefined ||
      isManagedLaunchDeadlineExpired(startDeadline, yield* Clock.currentTimeMillis)
        ? undefined
        : yield* validation.check.pipe(Effect.result, Effect.interruptible);
    return yield* admission.withPermit(
      Effect.gen(function* () {
        const snapshot = yield* epochs.getSnapshot();
        const existing = yield* getReceipt(dispatchRequestId);
        if (existing === undefined && grant.storeEpoch !== snapshot.storeEpoch)
          return yield* refuse("store_epoch_mismatch");
        if (existing?.state === "tombstoned") return yield* refuse("dispatch_request_fenced");
        if (
          existing !== undefined &&
          (existing.request_digest !== digest || existing.thread_id !== threadId)
        ) {
          return yield* refuse("request_mismatch");
        }
        if (existing?.state === "pending" && (yield* getThread(threadId)) === undefined) {
          return yield* refuse("launch_pending");
        }
        const nodeId = derive.rootNode({ runId: derive.run({ threadId, ordinal: 1 }) });
        const receipt = {
          id: dispatchRequestId,
          beadId,
          projectId,
          launchPath: "manual" as const,
          digest,
        };
        if (existing === undefined) {
          let refusal: ManagedLaunchErrorCode | undefined;
          let reclaimableBeads: ReadonlyArray<BeadCandidate> = [];
          if (isManagedLaunchDeadlineExpired(startDeadline, yield* Clock.currentTimeMillis)) {
            refusal = "launch_deadline_expired";
          } else {
            const bead = yield* inspectActiveBead(beadId, projectId);
            if (bead.conflict !== undefined) {
              refusal = "bead_already_active";
            } else if ((yield* launchCapableAdapter(providerInstanceId)) === undefined) {
              refusal = "route_unavailable";
            } else if (preflight?._tag === "Failure" && validation !== undefined) {
              if (
                preflight.failure._tag !== "ThreadLaunchBaseRefError" &&
                preflight.failure._tag !== "ThreadLaunchNotRepositoryError"
              ) {
                return yield* validation.describe(preflight.failure);
              }
              refusal = "base_sha_unavailable";
            } else {
              reclaimableBeads = bead.reclaimable;
            }
          }
          if (
            refusal === undefined &&
            isManagedLaunchDeadlineExpired(startDeadline, yield* Clock.currentTimeMillis)
          ) {
            refusal = "launch_deadline_expired";
          }
          if (
            refusal === undefined &&
            reclaimableBeads.length > 0 &&
            (yield* reclaimBeadCandidates(reclaimableBeads)) !== undefined
          ) {
            refusal = "bead_already_active";
          }
          if (
            refusal === undefined &&
            isManagedLaunchDeadlineExpired(startDeadline, yield* Clock.currentTimeMillis)
          ) {
            refusal = "launch_deadline_expired";
          }
          if (refusal !== undefined && shouldTombstoneManagedLaunchRefusal(refusal)) {
            yield* insertReceipt({ ...receipt, state: "tombstoned", refusal });
            return yield* refuse(refusal);
          }
          yield* insertReceipt({ ...receipt, state: "pending", threadId, nodeId });
        }
        inFlightCreates.add(dispatchRequestId);
        return yield* Effect.gen(function* () {
          const result = yield* launch.pipe(
            Effect.provideService(ManagedLaunchCreation, {
              threadId,
              stamp: { launchPath: "manual", beadId, dispatchRequestId, projectId },
            }),
          );
          const thread = yield* getThread(threadId);
          if (thread?.managedLaunch?.dispatchRequestId === dispatchRequestId) {
            yield* updateReceipt(dispatchRequestId, "started");
          }
          return result;
        }).pipe(Effect.ensuring(clearUncommitted(dispatchRequestId, threadId).pipe(Effect.orDie)));
      }).pipe(Effect.uninterruptible),
    );
  });

  interface CreateReceipt {
    readonly id: DispatchRequestId;
    readonly beadId: string;
    readonly projectId: ProjectId;
    readonly digest: string;
  }

  // A replay answers from its receipt; only a first attempt must match the current epoch.
  const inspectCreate = Effect.fn("ManagedLaunchService.inspectCreate")(function* (
    receipt: CreateReceipt,
    grantStoreEpoch?: string,
  ) {
    const snapshot = yield* epochs.getSnapshot();
    const previous = yield* getReceipt(receipt.id);
    const neverStarted = { result: "never_started", storeEpoch: snapshot.storeEpoch };
    if (previous !== undefined) {
      if (previous.state === "tombstoned") return failure("dispatch_request_fenced", neverStarted);
      if (
        grantStoreEpoch === undefined &&
        previous.thread_id !== null &&
        (yield* getThread(previous.thread_id))?.delegationSealedAt != null
      )
        return failure("dispatch_request_fenced");
      if (previous.request_digest !== receipt.digest)
        return failure(
          grantStoreEpoch === undefined ? "dispatch_request_conflict" : "request_mismatch",
        );
      if (previous.remote_parent_pending === 1 && previous.thread_id !== null)
        yield* enqueueRemoteParent(receipt.id, ThreadId.make(previous.thread_id));
      return { ...(yield* read(receipt.id)), created: false };
    }
    if (grantStoreEpoch !== undefined && grantStoreEpoch !== snapshot.storeEpoch)
      return failure("store_epoch_mismatch", neverStarted);
  });

  const refuser =
    (receipt: CreateReceipt, storeEpoch: string) =>
    (code: ManagedLaunchErrorCode, extra?: Record<string, unknown>) =>
      (shouldTombstoneManagedLaunchRefusal(code)
        ? insertReceipt({ ...receipt, launchPath: "daemon", state: "tombstoned", refusal: code })
        : epochs.getSnapshot()
      ).pipe(
        Effect.map((current) =>
          failure(code, {
            result: "never_started",
            storeEpoch,
            maxEventSequence: current.maxEventSequence,
            ...extra,
          }),
        ),
      );

  const inspectLaunchCap = Effect.fn("ManagedLaunchService.inspectLaunchCap")(function* (
    projectId: ProjectId,
    maxConcurrentLaunches: number | undefined,
    excludeThreadId?: ThreadId,
  ) {
    if (maxConcurrentLaunches === undefined) {
      return { blocked: false, needed: 0, reclaimable: [] as ReadonlyArray<ThreadId> };
    }
    const candidates = yield* sql<{
      dispatch_request_id: DispatchRequestId;
      thread_id: string | null;
      active: number;
      reclaimable: number;
    }>`
      SELECT m.dispatch_request_id, m.thread_id,
        (t.thread_id IS NOT NULL AND t.deleted_at IS NULL AND t.delegation_sealed_at IS NULL) AS active,
        (t.thread_id IS NOT NULL AND t.deleted_at IS NULL AND t.delegation_sealed_at IS NULL
          AND t.project_id = ${projectId}
          AND t.managed_launch_json IS NOT NULL
          AND (t.archived_at IS NOT NULL OR json_extract(t.payload_json, '$.settledAt') IS NOT NULL)) AS reclaimable
      FROM managed_launch_requests AS m
      LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = m.thread_id
      WHERE m.project_id = ${projectId} AND m.state IN ('pending', 'started')
      ORDER BY m.created_at ASC
    `;
    let activeCount = 0;
    const reclaimable: Array<ThreadId> = [];
    for (const row of candidates) {
      if (inFlightCreates.has(row.dispatch_request_id)) {
        activeCount += 1;
      } else if (
        row.reclaimable === 1 &&
        row.thread_id !== null &&
        row.thread_id !== excludeThreadId
      ) {
        reclaimable.push(ThreadId.make(row.thread_id));
      } else if (row.active === 1) {
        activeCount += 1;
      }
    }
    if (activeCount >= maxConcurrentLaunches) {
      return { blocked: true, needed: 0, reclaimable: [] as ReadonlyArray<ThreadId> };
    }
    const needed = Math.max(0, activeCount + reclaimable.length - maxConcurrentLaunches + 1);
    return { blocked: false, needed, reclaimable };
  });

  const reclaimForAdmission = Effect.fn("ManagedLaunchService.reclaimForAdmission")(function* (
    beadCandidates: ReadonlyArray<BeadCandidate>,
    cap: { readonly needed: number; readonly reclaimable: ReadonlyArray<ThreadId> },
  ) {
    for (const candidate of beadCandidates) {
      if (!(yield* canLikelyReclaim(ThreadId.make(candidate.thread_id)))) {
        return { refused: "bead" as const, conflict: candidate };
      }
    }
    const beadThreadIds = new Set(
      beadCandidates.map((candidate) => ThreadId.make(candidate.thread_id)),
    );
    const feasibleExtra: Array<ThreadId> = [];
    if (cap.needed > 0) {
      let feasibleCount = 0;
      const extraCandidates: Array<ThreadId> = [];
      for (const threadId of cap.reclaimable) {
        if (beadThreadIds.has(threadId)) {
          feasibleCount += 1;
        } else {
          extraCandidates.push(threadId);
        }
      }
      if (feasibleCount < cap.needed) {
        for (const threadId of extraCandidates) {
          if (yield* canLikelyReclaim(threadId)) {
            feasibleExtra.push(threadId);
            feasibleCount += 1;
          }
        }
        if (feasibleCount < cap.needed) return { refused: "cap" as const };
      }
    }
    const reclaimedIds = new Set<ThreadId>();
    for (const candidate of beadCandidates) {
      const threadId = ThreadId.make(candidate.thread_id);
      if (!(yield* tryReclaimSettledThread(threadId))) {
        return { refused: "bead" as const, conflict: candidate };
      }
      reclaimedIds.add(threadId);
    }
    if (cap.needed === 0) return { refused: undefined };
    let reclaimed = 0;
    for (const threadId of cap.reclaimable) {
      if (reclaimedIds.has(threadId)) reclaimed += 1;
    }
    if (reclaimed >= cap.needed) return { refused: undefined };
    for (const threadId of feasibleExtra) {
      if (yield* tryReclaimSettledThread(threadId)) {
        reclaimed += 1;
        if (reclaimed >= cap.needed) return { refused: undefined };
      }
    }
    return { refused: "cap" as const };
  });

  const finishCreate = Effect.fn("ManagedLaunchService.finishCreate")(
    function* (id: DispatchRequestId, nodeId: string) {
      yield* updateReceipt(id, "started", { nodeId });
      return { ...(yield* read(id)), created: true };
    },
    (effect, id) =>
      Effect.ensuring(
        effect,
        Effect.sync(() => {
          inFlightCreates.delete(id);
        }),
      ),
  );

  // Until a thread exists, the attempt still owns its verdict token and worktree.
  const discardReviewAttempt = Effect.fn("ManagedLaunchService.discardReviewAttempt")(function* (
    id: DispatchRequestId,
    threadId: ThreadId,
    repoRoot: string,
    worktreePath: string,
  ) {
    const created = yield* getThread(threadId).pipe(
      Effect.map((thread) => thread !== undefined),
      Effect.orElseSucceed(() => true),
    );
    if (created) return false;
    yield* revokeVerdictToken(id, threadId);
    yield* ReviewWorktree.removeDetachedReviewWorktree({
      repoRoot,
      worktreePath,
      cleanupScope,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Unused managed review worktree could not be removed.", {
          worktreePath,
          error: error.message,
        }),
      ),
    );
    return true;
  });

  const reserveReviewCreate = Effect.fn("ManagedLaunchService.reserveReviewCreate")(function* (
    body: Record<string, unknown>,
  ) {
    const decoded = decodeReviewCreate(body);
    if (Option.isNone(decoded)) {
      return failure(
        asObject(body.startGrant)?.kind === ManagedLaunchStartGrantKind
          ? "grant_invalid"
          : "invalid_request",
      );
    }
    const { startGrant, brief, verdictToken, ...request } = decoded.value;
    if (Signing.sha256Prefixed(brief) !== request.briefSha256) return failure("invalid_request");
    const id = request.dispatchRequestId;
    const projectId = ProjectId.make(request.projectId);
    const trust = yield* getTrust();
    const policy =
      trust !== undefined && Object.hasOwn(trust.projects, projectId)
        ? trust.projects[projectId]
        : undefined;
    if (trust === undefined || policy === undefined) return failure("project_not_launchable");
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return failure("project_not_launchable");
    const subject = request.reviewSubject;
    const digest = Signing.computeReviewPayloadDigest(request);
    const grant = startGrant.payload;
    if (
      !Signing.verifyManagedLaunchReviewStartGrant({ trust, envelope: startGrant, projectId }) ||
      grant.launchPath !== "daemon" ||
      grant.environmentId !== environmentId ||
      grant.projectId !== projectId ||
      grant.beadId !== request.beadId ||
      grant.dispatchRequestId !== id ||
      grant.handoffCommit !== subject.handoffCommit ||
      grant.handoffRev !== subject.handoffRev ||
      grant.reviewDepth !== subject.reviewDepth ||
      grant.executionProfile !== request.executionProfile ||
      grant.startDeadline !== request.startDeadline ||
      grant.verdictDeadline !== request.verdictDeadline ||
      grant.payloadDigest !== digest
    )
      return failure("grant_invalid");

    const receipt = { id, beadId: request.beadId, projectId, digest };
    const replay = yield* inspectCreate(receipt, grant.storeEpoch);
    if (replay !== undefined) return replay;

    if (request.parentThreadId !== undefined && (yield* resolveDaemonParent(request)).invalid) {
      return failure("invalid_request");
    }

    const repoRoot = project.value.workspaceRoot;
    const tokenStore = Option.getOrUndefined(verdictTokens);
    const fullAccess = request.executionProfile === "worktree_full_access";
    const profileAvailable =
      tokenStore !== undefined &&
      (yield* getClaimKey()) !== undefined &&
      (request.executionProfile === "read_only" ||
        fullAccess ||
        (yield* probeDocsSandbox().pipe(Effect.interruptible)));
    const objects = profileAvailable
      ? yield* resolveReviewObjects({
          cwd: repoRoot,
          requiredShas: [
            subject.handoffCommit,
            subject.comparisonBaseSha,
            ...(subject.destinationSha === undefined ? [] : [subject.destinationSha]),
            ...(subject.prerequisiteShas ?? []),
          ],
          approvedGitSources: { ...trust.approvedGitSources, ...policy.approvedGitSources },
          fetchSourceIds: request.fetchSourceIds,
        }).pipe(Effect.interruptible)
      : undefined;
    const selected =
      objects?.ok === true
        ? yield* resolveRoute(request.routePolicy, projectId, "review")
        : undefined;

    // The checkout can take a minute, so it runs before admission and must not hold the permit.
    const threadId = ThreadId.make(NodeCrypto.randomUUID());
    let provisionedWorktreePath: string | undefined;
    if (
      profileAvailable &&
      objects?.ok === true &&
      selected !== undefined &&
      !isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)
    ) {
      provisionedWorktreePath = (yield* ReviewWorktree.createDetachedReviewWorktree({
        repoRoot,
        commitSha: subject.handoffCommit,
        worktreesRoot: yield* reviewWorktreesRoot,
        projectSlug: projectId,
        reviewId: threadId,
        readOnly: !fullAccess,
      }).pipe(Effect.interruptible)).worktreePath;
    }
    // Until admission hands the checkout to a launch attempt, any exit leaves it unused.
    const removeUnclaimedWorktree = Effect.suspend(() =>
      provisionedWorktreePath === undefined
        ? Effect.void
        : ReviewWorktree.removeDetachedReviewWorktree({
            repoRoot,
            worktreePath: provisionedWorktreePath,
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Unused managed review worktree could not be removed.", {
                worktreePath: provisionedWorktreePath,
                error: error.message,
              }),
            ),
          ),
    );

    return yield* admission
      .withPermit(
        Effect.gen(function* () {
          const replay = yield* inspectCreate(receipt, grant.storeEpoch);
          if (replay !== undefined) return replay;
          const snapshot = yield* epochs.getSnapshot();
          const refuse = refuser(receipt, snapshot.storeEpoch);
          if (
            isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)
          ) {
            return yield* refuse("launch_deadline_expired");
          }
          const bead = yield* inspectActiveBead(request.beadId, projectId, "review");
          if (bead.conflict !== undefined) {
            return yield* refuse("bead_already_active", {
              conflictingDispatchRequestId: bead.conflict.dispatch_request_id,
              conflictingThreadId: bead.conflict.thread_id,
            });
          }
          const resolvedParent =
            request.parentThreadId === undefined ? undefined : yield* resolveDaemonParent(request);
          if (resolvedParent?.invalid === true) return failure("invalid_request");
          const cap = yield* inspectLaunchCap(projectId, policy.maxConcurrentLaunches);
          if (cap.blocked) return failure("launch_cap", { result: "unknown" });
          if (!profileAvailable || tokenStore === undefined) {
            return yield* refuse("review_profile_unavailable");
          }
          if (objects?.ok !== true) {
            return yield* refuse(
              "pinned_object_unavailable",
              objects === undefined ? {} : { missingShas: objects.missingShas },
            );
          }
          if (selected === undefined) return yield* refuse("route_unavailable");
          // Checked again after the checkout, immediately before anything is mutated or committed.
          const worktreePath = provisionedWorktreePath;
          if (
            worktreePath === undefined ||
            isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)
          ) {
            return yield* refuse("launch_deadline_expired");
          }
          const reclaimed = yield* reclaimForAdmission(bead.reclaimable, cap);
          if (reclaimed.refused === "bead") {
            return yield* refuse("bead_already_active", {
              conflictingDispatchRequestId: reclaimed.conflict.dispatch_request_id,
              conflictingThreadId: reclaimed.conflict.thread_id,
            });
          }
          if (reclaimed.refused === "cap") {
            return failure("launch_cap", { result: "unknown" });
          }
          if (
            isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)
          ) {
            return yield* refuse("launch_deadline_expired");
          }
          const parentMetadata =
            resolvedParent === undefined
              ? undefined
              : yield* daemonParentMetadata(request, resolvedParent.parent, subject.handoffCommit);
          const needsRemoteParent = parentMetadata?.needsRemoteParent === true;
          provisionedWorktreePath = undefined;
          const discard = discardReviewAttempt(id, threadId, repoRoot, worktreePath);
          const { accountRef: _previewAccount, ...route } = selected.route;
          const expectedNodeId = derive.rootNode({ runId: derive.run({ threadId, ordinal: 1 }) });
          yield* tokenStore.store({ threadId, dispatchRequestId: id, verdictToken });
          yield* insertReceipt({
            ...receipt,
            launchPath: "daemon",
            state: "pending",
            threadId,
            nodeId: expectedNodeId,
            // The verdict token and start grant are credentials and never reach durable storage.
            payload: {
              launchKind: "review",
              executionProfile: request.executionProfile,
              realizedRoute: route,
              baseSha: subject.handoffCommit,
              ...(needsRemoteParent ? { remoteParentPending: true } : {}),
              handoffCommit: subject.handoffCommit,
              handoffRev: subject.handoffRev,
              reviewDepth: subject.reviewDepth,
              packetDigest: request.packetDigest,
            },
          }).pipe(Effect.onError(() => discard));
          inFlightCreates.add(id);
          const launched = yield* launches
            .launch({
              commandId: CommandId.make(`managed-launch:${id}`),
              threadId,
              projectId,
              title: `Review ${request.beadId} (${subject.reviewDepth})`,
              runtimeMode: fullAccess ? "full-access" : "approval-required",
              interactionMode: "default",
              modelSelection: selected.modelSelection,
              workspaceStrategy: { type: "existing_worktree", worktreePath },
              initialMessage: { text: brief, attachments: [] },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.provideService(ManagedLaunchCreation, {
                threadId,
                stamp: {
                  launchPath: "daemon",
                  launchKind: "review",
                  autoPoolThreadClass: selected.autoPoolThreadClass,
                  beadId: request.beadId,
                  dispatchRequestId: id,
                  projectId,
                  ...(parentMetadata === undefined
                    ? {}
                    : { ...parentMetadata.stamp, notifyParentOnComplete: "never" }),
                  review: {
                    executionProfile: request.executionProfile,
                    handoffCommit: subject.handoffCommit,
                    handoffRev: subject.handoffRev,
                    reviewDepth: subject.reviewDepth,
                    comparisonBaseSha: subject.comparisonBaseSha,
                    ...(subject.destinationSha === undefined
                      ? {}
                      : { destinationSha: subject.destinationSha }),
                    ...(subject.prerequisiteShas === undefined
                      ? {}
                      : { prerequisiteShas: subject.prerequisiteShas }),
                    packetDigest: request.packetDigest,
                    verdictDeadline: request.verdictDeadline,
                    worktreePath,
                  },
                },
                baseRef: subject.handoffCommit,
                ...parentMetadata?.creation,
              }),
              Effect.result,
              Effect.onError(() =>
                clearUncommitted(id, threadId).pipe(Effect.andThen(discard), Effect.orDie),
              ),
              Effect.ensuring(needsRemoteParent ? enqueueRemoteParent(id, threadId) : Effect.void),
            );
          if (launched._tag === "Failure") {
            const discarded = yield* discard;
            if (
              discarded &&
              launched.failure._tag === "ThreadManagementProviderInstanceDisabledError"
            ) {
              inFlightCreates.delete(id);
              yield* updateReceipt(id, "tombstoned", { refusal: "route_unavailable" });
              return failure("route_unavailable", {
                result: "never_started",
                storeEpoch: snapshot.storeEpoch,
                maxEventSequence: snapshot.maxEventSequence,
              });
            }
            yield* clearUncommitted(id, threadId);
            return yield* launched.failure;
          }
          return {
            finish: finishCreate(
              id,
              launched.success.projection.runs[0]?.rootNodeId ?? expectedNodeId,
            ),
          };
        }),
      )
      .pipe(Effect.ensuring(removeUnclaimedWorktree));
  });

  const reserveCreate = Effect.fn("ManagedLaunchService.reserveCreate")(function* (raw: unknown) {
    const body = asObject(raw);
    if (body === undefined) return failure("invalid_request");
    if (
      ["account", "seat", "env", "hooks", "cwd", "workingDirectory"].some((field) =>
        Object.hasOwn(body, field),
      )
    ) {
      return failure("forbidden_caller_field");
    }
    if (body.launchKind === "review") return yield* reserveReviewCreate(body);
    const badRuntime =
      body.runtimeMode !== undefined &&
      body.runtimeMode !== "auto" &&
      body.runtimeMode !== "full-access";
    const badInteraction = body.interactionMode !== undefined && body.interactionMode !== "default";
    const badMode = badRuntime
      ? "invalid_runtime_mode"
      : badInteraction
        ? "invalid_interaction_mode"
        : undefined;
    const decoded: Option.Option<
      ManagedLaunchCreateRequest | ManagedLaunchBackgroundCreateRequest
    > =
      body.launchKind === "background"
        ? decodeBackgroundCreate(body)
        : decodeCreate({
            ...body,
            ...(badRuntime ? { runtimeMode: undefined } : {}),
            ...(badInteraction ? { interactionMode: undefined } : {}),
          });
    if (Option.isNone(decoded)) {
      return failure(
        asObject(body.startGrant)?.kind === ManagedLaunchReviewStartGrantKind
          ? "grant_invalid"
          : (badMode ?? "invalid_request"),
      );
    }
    const request = decoded.value;
    const background = request.launchKind === "background";
    if (!background && Signing.sha256Prefixed(request.brief) !== request.briefSha256)
      return failure("invalid_request");
    const id = request.dispatchRequestId;
    const projectId = ProjectId.make(request.projectId);
    const trust = yield* getTrust();
    const policy =
      trust !== undefined && Object.hasOwn(trust.projects, projectId)
        ? trust.projects[projectId]
        : undefined;
    if (policy === undefined) return failure("project_not_launchable");
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) return failure("project_not_launchable");
    const digest = background
      ? Signing.sha256Prefixed(canonicalBackgroundPayloadDigestInput(request))
      : Signing.computeDaemonPayloadDigest({
          ...request,
          ...(badRuntime ? { runtimeMode: body.runtimeMode as "auto" } : {}),
          ...(badInteraction ? { interactionMode: body.interactionMode as "default" } : {}),
        });
    if (!background) {
      const { startGrant } = request;
      const grant = startGrant.payload;
      if (
        trust === undefined ||
        !Signing.verifyManagedLaunchStartGrant({ trust, envelope: startGrant, projectId }) ||
        grant.launchPath !== "daemon" ||
        grant.environmentId !== environmentId ||
        grant.projectId !== projectId ||
        grant.beadId !== request.beadId ||
        grant.dispatchRequestId !== id ||
        grant.startDeadline !== request.startDeadline ||
        grant.payloadDigest !== digest
      )
        return failure(badMode ?? "grant_invalid");
    }
    const grantEpoch = background ? undefined : request.startGrant.payload.storeEpoch;
    // The existing receipt column is NOT NULL. A background child has no bead lease.
    const receipt = { id, beadId: background ? "" : request.beadId, projectId, digest };
    const replay = yield* background
      ? admission.withPermit(inspectCreate(receipt))
      : inspectCreate(receipt, grantEpoch);
    if (replay !== undefined) return replay;

    const baseAvailable =
      background ||
      (badMode === undefined &&
        (yield* checkBaseSha(project.value.workspaceRoot, {
          baseSha: request.baseSha,
          fetchRemote: request.fetchRemote,
          fetchBranch: request.fetchBranch,
        }).pipe(Effect.interruptible)));
    const selected = baseAvailable
      ? yield* resolveRoute(request.routePolicy, projectId, request.launchKind)
      : undefined;
    return yield* admission.withPermit(
      Effect.gen(function* () {
        const replay = yield* inspectCreate(receipt, grantEpoch);
        if (replay !== undefined) return replay;
        const snapshot = yield* epochs.getSnapshot();
        const refuse = refuser(receipt, snapshot.storeEpoch);
        if (badMode !== undefined) return yield* refuse(badMode);
        if (isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)) {
          return yield* refuse("launch_deadline_expired");
        }
        const { parent, invalid: invalidParent } = yield* resolveDaemonParent(request);
        const notifyParentThreadId =
          parent !== undefined &&
          (request.notifyParentOnComplete === "always" ||
            request.notifyParentOnComplete === "on_failure")
            ? parent.id
            : undefined;
        const bead = background
          ? { conflict: undefined, reclaimable: [] }
          : yield* inspectActiveBead(request.beadId, projectId, "implement", notifyParentThreadId);
        if (bead.conflict !== undefined) {
          return yield* refuse("bead_already_active", {
            conflictingDispatchRequestId: bead.conflict.dispatch_request_id,
            conflictingThreadId: bead.conflict.thread_id,
          });
        }
        if (invalidParent) return failure("invalid_request");
        const cap = yield* inspectLaunchCap(
          projectId,
          policy.maxConcurrentLaunches,
          notifyParentThreadId,
        );
        if (cap.blocked) return failure("launch_cap", { result: "unknown" });
        if (!baseAvailable) return yield* refuse("base_sha_unavailable");
        if (selected === undefined) return yield* refuse("route_unavailable");
        if (isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)) {
          return yield* refuse("launch_deadline_expired");
        }
        const reclaimed = yield* reclaimForAdmission(bead.reclaimable, cap);
        if (reclaimed.refused === "bead") {
          return yield* refuse("bead_already_active", {
            conflictingDispatchRequestId: reclaimed.conflict.dispatch_request_id,
            conflictingThreadId: reclaimed.conflict.thread_id,
          });
        }
        if (reclaimed.refused === "cap") {
          return failure("launch_cap", { result: "unknown" });
        }
        if (isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)) {
          return yield* refuse("launch_deadline_expired");
        }
        const parentMetadata = yield* daemonParentMetadata(
          request,
          parent,
          background ? undefined : request.baseSha,
        );
        const { needsRemoteParent } = parentMetadata;
        const threadId = ThreadId.make(NodeCrypto.randomUUID());
        const { accountRef: _previewAccount, ...route } = selected.route;
        const payload = {
          realizedRoute: route,
          ...(background
            ? { launchKind: request.launchKind, executionProfile: request.executionProfile }
            : { baseSha: request.baseSha }),
          ...(needsRemoteParent ? { remoteParentPending: true } : {}),
        };
        const expectedNodeId = derive.rootNode({ runId: derive.run({ threadId, ordinal: 1 }) });
        yield* insertReceipt({
          ...receipt,
          launchPath: "daemon",
          state: "pending",
          threadId,
          nodeId: expectedNodeId,
          payload,
        });
        inFlightCreates.add(id);
        const launched = yield* launches
          .launch({
            commandId: CommandId.make(`managed-launch:${id}`),
            threadId,
            projectId,
            title: background ? request.title : request.beadId,
            runtimeMode: background ? "approval-required" : (request.runtimeMode ?? "full-access"),
            interactionMode: "default",
            modelSelection: selected.modelSelection,
            workspaceStrategy: background
              ? { type: "root" }
              : { type: "worktree", baseRef: request.baseSha },
            initialMessage: { text: request.brief, attachments: [] },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.provideService(ManagedLaunchCreation, {
              threadId,
              stamp: {
                launchPath: "daemon",
                autoPoolThreadClass: selected.autoPoolThreadClass,
                dispatchRequestId: id,
                projectId,
                ...(background
                  ? {
                      launchKind: request.launchKind,
                      parentThreadId: ThreadId.make(request.parentThreadId),
                      parentTitle: request.parentTitle,
                      parentEnvironmentId: request.parentEnvironmentId,
                      notifyParentOnComplete: request.notifyParentOnComplete,
                    }
                  : {
                      beadId: request.beadId,
                      ...parentMetadata.stamp,
                      notifyParentOnComplete: request.notifyParentOnComplete ?? "never",
                    }),
              },
              ...(background ? {} : { baseRef: request.baseSha }),
              ...parentMetadata.creation,
            }),
            Effect.result,
            Effect.onError(() => clearUncommitted(id, threadId).pipe(Effect.orDie)),
            Effect.ensuring(needsRemoteParent ? enqueueRemoteParent(id, threadId) : Effect.void),
          );
        if (launched._tag === "Failure") {
          if (
            launched.failure._tag === "ThreadManagementProviderInstanceDisabledError" &&
            (yield* getThread(threadId)) === undefined
          ) {
            inFlightCreates.delete(id);
            yield* updateReceipt(id, "tombstoned", { refusal: "route_unavailable" });
            return failure("route_unavailable", {
              result: "never_started",
              storeEpoch: snapshot.storeEpoch,
              maxEventSequence: snapshot.maxEventSequence,
            });
          }
          yield* clearUncommitted(id, threadId);
          return yield* launched.failure;
        }
        return {
          finish: finishCreate(
            id,
            launched.success.projection.runs[0]?.rootNodeId ?? expectedNodeId,
          ),
        };
      }),
    );
  });

  const create = Effect.fn("ManagedLaunchService.create")(function* (raw: unknown) {
    const reserved = yield* reserveCreate(raw);
    return "finish" in reserved ? yield* reserved.finish : reserved;
  }, Effect.uninterruptible);

  const fenceReceipt = Effect.fn("ManagedLaunchService.fenceReceipt")(function* (
    id: DispatchRequestId,
  ) {
    const row = yield* getReceipt(id);
    if (row === undefined) {
      yield* insertReceipt({
        id,
        projectId: "",
        beadId: "",
        launchPath: "daemon",
        digest: Signing.sha256Prefixed(""),
        state: "tombstoned",
        refusal: "fenced",
      });
      yield* revokeVerdictToken(id);
      return { ...(yield* read(id)), fenced: true };
    }
    if (row.state === "tombstoned") {
      yield* revokeVerdictToken(id);
      return { ...(yield* read(id)), fenced: true };
    }
    const thread = row.thread_id === null ? undefined : yield* getThread(row.thread_id);
    if (thread === undefined) {
      if (row.state !== "pending" || inFlightCreates.has(id))
        return failure("thread_busy", { result: "unknown" });
      yield* updateReceipt(id, "tombstoned", { refusal: "fenced" });
      yield* revokeVerdictToken(id);
      return { ...(yield* read(id)), fenced: true };
    }
    // An unsealed review stays live, so only a confirmed seal may take its verdict token.
    const sealed = yield* threads
      .sealDelegation({
        commandId: CommandId.make(`managed-launch-fence:${NodeCrypto.randomUUID()}`),
        threadId: thread.id,
      })
      .pipe(Effect.result);
    if (sealed._tag === "Failure") {
      if (
        sealed.failure._tag === "OrchestratorDelegationFenceError" &&
        (sealed.failure.code === "thread_busy" ||
          sealed.failure.code === "pinned" ||
          sealed.failure.code === "not_delegated")
      ) {
        return sealed.failure.code === "thread_busy"
          ? failure("thread_busy")
          : failure(sealed.failure.code, { message: sealed.failure.message });
      }
      return yield* sealed.failure;
    }
    yield* revokeVerdictToken(id, thread.id);
    return yield* read(id);
  }, admission.withPermit);

  const fence = Effect.fn("ManagedLaunchService.fence")(function* (id: DispatchRequestId) {
    if (inFlightCreates.has(id)) {
      const row = yield* getReceipt(id);
      if (
        row?.state === "pending" &&
        (row.thread_id === null || (yield* getThread(row.thread_id)) === undefined)
      ) {
        return failure("thread_busy", { result: "unknown" });
      }
    }
    return yield* fenceReceipt(id);
  });

  const capabilities = Effect.fn("ManagedLaunchService.capabilities")(function* (
    allowBackground: boolean,
  ) {
    const { rotatedAt: _, ...snapshot } = yield* epochs.getSnapshot();
    const trust = yield* getTrust();
    const key = yield* getClaimKey();
    const claimSigningKeyIsolated =
      config.managedLaunchClaimKeyFile !== undefined &&
      key !== undefined &&
      (yield* Effect.promise(() =>
        Signing.isClaimSigningKeyIsolated(config.managedLaunchClaimKeyFile!),
      ));
    const review = trust !== undefined && key !== undefined && Option.isSome(verdictTokens);
    const reviewDocs = review && (yield* probeDocsSandbox());
    return {
      ...snapshot,
      schemaVersion: 1,
      capabilities:
        trust === undefined
          ? []
          : [
              "managed_launch",
              "managed_launch_parent_title",
              ...(allowBackground ? ["managed_launch_background"] : []),
              ...(review
                ? [
                    "managed_launch_review",
                    "managed_launch_review_parent",
                    "managed_launch_review_readonly_profile",
                    "managed_launch_review_worktree_full_access_profile",
                  ]
                : []),
              ...(reviewDocs ? ["managed_launch_review_docs_openspec"] : []),
            ],
      reviewProfiles: !review
        ? []
        : reviewDocs
          ? (["read_only", "read_only_docs", "worktree_full_access"] as const)
          : (["read_only", "worktree_full_access"] as const),
      restartSuppression: "grant_backed",
      claimSigningKey:
        key === undefined ? null : { kid: key.kid, publicKey: key.publicKeyBase64Url },
      claimSigningKeyIsolated,
      projects: Object.entries(trust?.projects ?? {}).map(([projectId, policy]) => ({
        projectId,
        requireStartGrantForBeads: policy.requireStartGrantForBeads ?? false,
        activeKeyIds: policy.activeKeyIds,
      })),
    };
  });

  const resolve = Effect.fn("ManagedLaunchService.resolve")(function* (
    input: typeof ManagedLaunchResolveRequest.Type,
  ) {
    const snapshot = yield* epochs.getSnapshot();
    if (input.storeEpoch !== snapshot.storeEpoch) {
      return failure("store_epoch_mismatch", {
        storeEpoch: snapshot.storeEpoch,
        result: "never_started",
      });
    }
    if ("routePolicy" in input) {
      const projectId = ProjectId.make(input.projectId);
      const trust = yield* getTrust();
      const project = yield* projects.getById(projectId);
      if (
        trust === undefined ||
        !Object.hasOwn(trust.projects, projectId) ||
        Option.isNone(project)
      ) {
        return failure("project_not_launchable");
      }
      const selected = yield* resolveRoute(
        input.routePolicy,
        projectId,
        input.launchKind ?? "implement",
      );
      return selected === undefined
        ? failure("route_unavailable")
        : { realizedRoute: selected.route };
    }
    const record = yield* read(input.dispatchRequestId);
    if (record.result === "never_started" && isRefusal(record.refusalCode)) {
      return failure(record.refusalCode);
    }
    return record.result === "started" && record.realizedRoute !== undefined
      ? { realizedRoute: record.realizedRoute }
      : failure("route_unavailable");
  });

  const rotate = Effect.fn("ManagedLaunchService.rotate")(function* () {
    const previous = yield* epochs.getSnapshot();
    return { ...(yield* epochs.rotateEpoch()), previousStoreEpoch: previous.storeEpoch };
  }, admission.withPermit);

  const identity = Effect.fn("ManagedLaunchService.identity")(function* (
    threadId: ThreadId,
    challenge?: string,
  ) {
    const thread = yield* getThread(threadId);
    if (thread === undefined || thread.deletedAt !== null) return { status: 403 } as const;
    if (thread.delegationSealedAt != null) return { status: 409 } as const;
    const key = yield* getClaimKey();
    if (key === undefined) return { status: 503 } as const;
    const stamp = thread.managedLaunch;
    const assertion = Signing.issueManagedLaunchIdentityAssertion({
      kid: key.kid,
      privateKeySeed: key.privateKeySeed,
      nowMs: yield* Clock.currentTimeMillis,
      identity: {
        environmentId,
        threadId,
        threadOrigin:
          stamp?.launchKind === "review"
            ? "managed_review"
            : stamp?.launchPath === "daemon"
              ? "managed_daemon"
              : stamp?.launchPath === "manual"
                ? "managed_manual"
                : isDelegatedAppThread(thread)
                  ? "delegated"
                  : "interactive",
        ...(stamp === undefined
          ? {}
          : {
              ...(stamp.beadId === undefined ? {} : { beadId: stamp.beadId }),
              dispatchRequestId: stamp.dispatchRequestId,
            }),
        ...(challenge === undefined ? {} : { challenge }),
      },
    });
    return { status: 200, assertion } as const;
  });

  return {
    create,
    read,
    snapshot: epochs.getSnapshot,
    fence,
    capabilities,
    rotate,
    identity,
    resolve,
    withManualAdmission,
    reconcileRemoteParents,
  };
});

export class ManagedLaunchService extends Context.Service<
  ManagedLaunchService,
  Effect.Success<typeof make>
>()("t3/managedLaunch/ManagedLaunchService") {}

export const layer = Layer.effect(ManagedLaunchService, make);
