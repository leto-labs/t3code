// oxlint-disable effecttsgo/node-builtin-import -- Managed launches assign random thread IDs before admission.
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { AutoPoolThreadClass } from "@t3tools/contracts/autoPoolHints";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ManagedLaunchCreateRequest,
  ManagedLaunchResolveRequest,
  ManagedLaunchRealizedRoute,
  ManagedLaunchErrorCode,
  isManagedLaunchDeadlineExpired,
  shouldTombstoneManagedLaunchRefusal,
} from "@t3tools/contracts/managedLaunch";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isDelegatedAppThread } from "@t3tools/contracts/orchestrationV2";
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
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "node:crypto";

import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { hasManagedLaunchTables } from "../persistence/Migrations.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { WorktreeSetupTracker } from "../project/WorktreeSetupTracker.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { GitVcsDriver, resolvePinnedGitBase } from "../vcs/GitVcsDriver.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as Signing from "./Signing.ts";
import { StoreEpochService } from "./StoreEpoch.ts";
import { ManagedLaunchCreation } from "./threadStamp.ts";

type RealizedRoute = typeof ManagedLaunchRealizedRoute.Type;

const decodeRecordPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      realizedRoute: Schema.optional(ManagedLaunchRealizedRoute),
      baseSha: Schema.optional(Schema.String),
    }),
  ),
);
const encodeRecordPayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type DispatchRequestId = ManagedLaunchCreateRequest["dispatchRequestId"];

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
  const setupTracker = yield* WorktreeSetupTracker;
  const inFlightCreates = new Set<DispatchRequestId>();
  const peer = Option.getOrUndefined(yield* Effect.serviceOption(PeerMcpClient));
  const remoteRegistrations = yield* FiberMap.make<DispatchRequestId>();
  const registrationSlots = yield* Semaphore.make(4);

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

  const claimCapableAdapter = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId | undefined,
  ) {
    if (instanceId === undefined || Option.isNone(adapters)) return undefined;
    const adapter = yield* adapters.value
      .get(instanceId)
      .pipe(Effect.orElseSucceed(() => undefined));
    return adapter?.supportsClaimProcessEnvironment === true ? adapter : undefined;
  });

  const resolveRoute = Effect.fn("ManagedLaunchService.resolveRoute")(function* (
    policy: ManagedLaunchCreateRequest["routePolicy"],
    projectId: ProjectId,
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
      const adapter = yield* claimCapableAdapter(provider.instanceId);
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
        beadId: stamp.beadId,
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
    const payload = Option.getOrUndefined(decodeRecordPayload(row.payload_json));
    return {
      ...common,
      result: "started" as const,
      threadId: thread.id,
      nodeId: row.node_id,
      threadState:
        thread.delegationSealedAt != null
          ? ("sealed" as const)
          : active !== undefined
            ? ("busy" as const)
            : thread.deletedAt !== null
              ? ("terminal" as const)
              : ("quiescent" as const),
      sealedAt:
        thread.delegationSealedAt == null ? null : DateTime.formatIso(thread.delegationSealedAt),
      worktreePath: thread.worktreePath,
      branch: thread.branch,
      ...payload,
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
    details: { nodeId?: string; payload?: string; refusal?: string } = {},
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* epochs.getSnapshot();
        const seq = current.highWaterLaunchSeq + 1;
        const now = DateTime.formatIso(yield* DateTime.now);
        const changed = yield* sql`
        UPDATE managed_launch_requests
        SET state = ${state}, node_id = COALESCE(${details.nodeId ?? null}, node_id),
          payload_json = json_patch(payload_json, ${details.payload ?? "{}"}),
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

  const findActiveBead = Effect.fn("ManagedLaunchService.findActiveBead")(function* (
    beadId: string,
  ) {
    const [conflict] = yield* sql<{ thread_id: string; dispatch_request_id: string | null }>`
      SELECT t.thread_id, json_extract(t.payload_json, '$.dispatchRequestId') AS dispatch_request_id
      FROM orchestration_v2_projection_threads AS t
      WHERE t.deleted_at IS NULL AND json_extract(t.payload_json, '$.beadId') = ${beadId}
        AND (t.managed_launch_json IS NOT NULL
          OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          OR json_type(t.payload_json, '$.delegatedFrom') = 'object')
        AND (t.delegation_sealed_at IS NULL OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS r
          WHERE r.thread_id = t.thread_id AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ))
      LIMIT 1
    `;
    return conflict;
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
          if (isManagedLaunchDeadlineExpired(startDeadline, yield* Clock.currentTimeMillis)) {
            refusal = "launch_deadline_expired";
          } else if ((yield* findActiveBead(beadId)) !== undefined) {
            refusal = "bead_already_active";
          } else if ((yield* claimCapableAdapter(providerInstanceId)) === undefined) {
            refusal = "route_unavailable";
          } else if (preflight?._tag === "Failure" && validation !== undefined) {
            if (
              preflight.failure._tag !== "ThreadLaunchBaseRefError" &&
              preflight.failure._tag !== "ThreadLaunchNotRepositoryError"
            ) {
              return yield* validation.describe(preflight.failure);
            }
            refusal = "base_sha_unavailable";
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
    const decoded = decodeCreate({
      ...body,
      ...(badRuntime ? { runtimeMode: undefined } : {}),
      ...(badInteraction ? { interactionMode: undefined } : {}),
    });
    if (Option.isNone(decoded)) return failure(badMode ?? "invalid_request");
    const { startGrant, brief, ...request } = decoded.value;
    if (Signing.sha256Prefixed(brief) !== request.briefSha256) return failure("invalid_request");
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
    const digest = Signing.computeDaemonPayloadDigest({
      ...request,
      ...(badRuntime ? { runtimeMode: body.runtimeMode as "auto" } : {}),
      ...(badInteraction ? { interactionMode: body.interactionMode as "default" } : {}),
    });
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

    const inspectReceipt = Effect.gen(function* () {
      const snapshot = yield* epochs.getSnapshot();
      const previous = yield* getReceipt(id);
      const neverStarted = { result: "never_started", storeEpoch: snapshot.storeEpoch };
      if (previous !== undefined) {
        if (previous.state === "tombstoned")
          return failure("dispatch_request_fenced", neverStarted);
        if (previous.request_digest !== digest) return failure("request_mismatch");
        if (previous.remote_parent_pending === 1 && previous.thread_id !== null)
          yield* enqueueRemoteParent(id, ThreadId.make(previous.thread_id));
        return { ...(yield* read(id)), created: false };
      }
      if (grant.storeEpoch !== snapshot.storeEpoch)
        return failure("store_epoch_mismatch", neverStarted);
    });
    const replay = yield* inspectReceipt;
    if (replay !== undefined) return replay;

    const baseAvailable =
      badMode === undefined &&
      (yield* checkBaseSha(project.value.workspaceRoot, request).pipe(Effect.interruptible));
    const selected = baseAvailable
      ? yield* resolveRoute(request.routePolicy, projectId)
      : undefined;
    return yield* admission.withPermit(
      Effect.gen(function* () {
        const replay = yield* inspectReceipt;
        if (replay !== undefined) return replay;
        const snapshot = yield* epochs.getSnapshot();
        const neverStarted = { result: "never_started", storeEpoch: snapshot.storeEpoch };
        const receipt = {
          id,
          beadId: request.beadId,
          projectId,
          launchPath: "daemon" as const,
          digest,
        };
        const refuse = (code: ManagedLaunchErrorCode, extra?: Record<string, unknown>) =>
          (shouldTombstoneManagedLaunchRefusal(code)
            ? insertReceipt({ ...receipt, state: "tombstoned", refusal: code })
            : epochs.getSnapshot()
          ).pipe(
            Effect.map((current) =>
              failure(code, {
                ...neverStarted,
                maxEventSequence: current.maxEventSequence,
                ...extra,
              }),
            ),
          );
        if (badMode !== undefined) return yield* refuse(badMode);
        if (isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)) {
          return yield* refuse("launch_deadline_expired");
        }
        const conflict = yield* findActiveBead(request.beadId);
        if (conflict !== undefined) {
          return yield* refuse("bead_already_active", {
            conflictingDispatchRequestId: conflict.dispatch_request_id,
            conflictingThreadId: conflict.thread_id,
          });
        }
        const parentId =
          request.parentThreadId === undefined ? undefined : ThreadId.make(request.parentThreadId);
        const localParent =
          request.parentEnvironmentId === undefined ||
          request.parentEnvironmentId === environmentId;
        const parent =
          parentId !== undefined && localParent ? yield* getThread(parentId) : undefined;
        if (
          parentId !== undefined &&
          localParent &&
          (parent === undefined || parent.deletedAt !== null)
        )
          return failure("invalid_request");
        const parentTitle =
          request.parentTitle ??
          (parent === undefined
            ? undefined
            : (yield* projections.getThreadTitles([parent.id]))[parent.id]?.trim() || undefined);
        if (policy.maxConcurrentLaunches !== undefined) {
          const candidates = yield* sql<{ dispatch_request_id: DispatchRequestId; active: number }>`
        SELECT m.dispatch_request_id,
          (t.thread_id IS NOT NULL AND t.deleted_at IS NULL AND t.delegation_sealed_at IS NULL) AS active
        FROM managed_launch_requests AS m
        LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = m.thread_id
        WHERE m.project_id = ${projectId} AND m.state IN ('pending', 'started')
      `;
          if (
            candidates.filter((row) => row.active || inFlightCreates.has(row.dispatch_request_id))
              .length >= policy.maxConcurrentLaunches
          )
            return failure("launch_cap", { result: "unknown" });
        }
        if (!baseAvailable) return yield* refuse("base_sha_unavailable");
        if (selected === undefined) return yield* refuse("route_unavailable");
        if (isManagedLaunchDeadlineExpired(request.startDeadline, yield* Clock.currentTimeMillis)) {
          return yield* refuse("launch_deadline_expired");
        }
        const threadId = ThreadId.make(NodeCrypto.randomUUID());
        const { accountRef: _previewAccount, ...route } = selected.route;
        const needsRemoteParent = parentId !== undefined && !localParent;
        const payload = {
          realizedRoute: route,
          baseSha: request.baseSha,
          ...(needsRemoteParent ? { remoteParentPending: true } : {}),
        };
        const expectedNodeId = derive.rootNode({ runId: derive.run({ threadId, ordinal: 1 }) });
        yield* insertReceipt({
          ...receipt,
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
            title: request.beadId,
            runtimeMode: request.runtimeMode ?? "full-access",
            interactionMode: request.interactionMode ?? "default",
            modelSelection: selected.modelSelection,
            workspaceStrategy: { type: "worktree", baseRef: request.baseSha },
            initialMessage: { text: brief, attachments: [] },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.provideService(ManagedLaunchCreation, {
              threadId,
              stamp: {
                launchPath: "daemon",
                autoPoolThreadClass: selected.autoPoolThreadClass,
                beadId: request.beadId,
                dispatchRequestId: id,
                projectId,
                ...(parentId === undefined ? {} : { parentThreadId: parentId }),
                ...(parentTitle === undefined ? {} : { parentTitle }),
                ...(request.parentEnvironmentId === undefined
                  ? {}
                  : { parentEnvironmentId: request.parentEnvironmentId }),
                notifyParentOnComplete: request.notifyParentOnComplete ?? "never",
              },
              baseRef: request.baseSha,
              ...(parent === undefined
                ? {}
                : {
                    lineage: {
                      parentThreadId: parent.id,
                      relationshipToParent: "subagent",
                      rootThreadId: parent.lineage.rootThreadId,
                    },
                  }),
              ...(parentId === undefined || request.parentEnvironmentId === undefined || localParent
                ? {}
                : {
                    delegatedFrom: {
                      environmentId: request.parentEnvironmentId,
                      threadId: parentId,
                      title: request.parentTitle ?? parentId,
                      beadId: request.beadId,
                      dispatchRequestId: id,
                      baseRef: request.baseSha,
                    },
                  }),
            }),
            Effect.result,
            Effect.onError(() => clearUncommitted(id, threadId).pipe(Effect.orDie)),
            Effect.ensuring(needsRemoteParent ? enqueueRemoteParent(id, threadId) : Effect.void),
          );
        if (launched._tag === "Failure") {
          const deterministic =
            launched.failure._tag === "ThreadManagementProviderInstanceDisabledError"
              ? "route_unavailable"
              : undefined;
          if (
            deterministic !== undefined &&
            shouldTombstoneManagedLaunchRefusal(deterministic) &&
            (yield* getThread(threadId)) === undefined
          ) {
            inFlightCreates.delete(id);
            yield* updateReceipt(id, "tombstoned", { refusal: deterministic });
            return failure(deterministic, {
              ...neverStarted,
              maxEventSequence: snapshot.maxEventSequence,
            });
          }
          yield* clearUncommitted(id, threadId);
          return yield* launched.failure;
        }
        const launch = launched.success;
        return {
          finish: Effect.gen(function* () {
            yield* setupTracker.awaitWorkspaceRelease(threadId);
            const thread = yield* getThread(threadId);
            const realized = yield* encodeRecordPayload({
              worktreePath: thread?.worktreePath ?? null,
              branch: thread?.branch ?? null,
            });
            yield* updateReceipt(id, "started", {
              nodeId: launch.projection.runs[0]?.rootNodeId ?? expectedNodeId,
              payload: realized,
            });
            return { ...(yield* read(id)), created: true };
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                inFlightCreates.delete(id);
              }),
            ),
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
      return { ...(yield* read(id)), fenced: true };
    }
    if (row.state === "tombstoned") return { ...(yield* read(id)), fenced: true };
    const thread = row.thread_id === null ? undefined : yield* getThread(row.thread_id);
    if (thread === undefined) {
      if (row.state !== "pending" || inFlightCreates.has(id))
        return failure("thread_busy", { result: "unknown" });
      yield* updateReceipt(id, "tombstoned", { refusal: "fenced" });
      return { ...(yield* read(id)), fenced: true };
    }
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

  const capabilities = Effect.fn("ManagedLaunchService.capabilities")(function* () {
    const { rotatedAt: _, ...snapshot } = yield* epochs.getSnapshot();
    const trust = yield* getTrust();
    const key = yield* getClaimKey();
    const claimSigningKeyIsolated =
      config.managedLaunchClaimKeyFile !== undefined &&
      key !== undefined &&
      (yield* Effect.promise(() =>
        Signing.isClaimSigningKeyIsolated(config.managedLaunchClaimKeyFile!),
      ));
    return {
      ...snapshot,
      schemaVersion: 1,
      capabilities: trust === undefined ? [] : ["managed_launch", "managed_launch_parent_title"],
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
      const selected = yield* resolveRoute(input.routePolicy, projectId);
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
          stamp?.launchPath === "daemon"
            ? "managed_daemon"
            : stamp?.launchPath === "manual"
              ? "managed_manual"
              : isDelegatedAppThread(thread)
                ? "delegated"
                : "interactive",
        ...(stamp === undefined
          ? {}
          : { beadId: stamp.beadId, dispatchRequestId: stamp.dispatchRequestId }),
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
