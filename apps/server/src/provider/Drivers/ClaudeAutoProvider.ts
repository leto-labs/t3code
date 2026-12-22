import type { ProjectId, ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  resolveProjectProviderInstanceEnabled,
  AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { loadProviderModule } from "@t3tools/provider-core/server/lazyAdapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type {
  ProviderDriverCreateInput,
  ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  ClaudeProviderCapabilities,
  isClaudeUsageLimitPause,
  type ClaudeAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as ProviderInstanceLookup from "../ProviderInstanceLookup.ts";
import { makePendingClaudeProvider } from "../ClaudeProvider.ts";
import { resolveClaudeModelCatalog } from "../ClaudeModelCatalog.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeAutoPoolAdapter } from "../AutoPoolAdapter.ts";
import {
  followAutoPoolMembers,
  keepAutoPoolUsageFresh,
  makeAutoPoolRouter,
  refreshAutoPoolMember,
  type AutoPoolMember,
} from "../AutoPoolRouter.ts";
import {
  autoPoolAccountKey,
  autoPoolSubscriptionEligible,
  autoPoolHeadroom,
  autoPoolAuthStatus,
  autoPoolModels,
  type AutoPoolHeadroom,
} from "../autoPoolPolicy.ts";
import { makeAutoPoolMaintenanceTracker } from "../autoPoolMaintenance.ts";
import { currentAutoPool, isAutoPoolMemberEnabledInRegistry } from "../autoPoolMember.ts";
import { autoPoolTextGeneration } from "../autoPoolTextGeneration.ts";
import { transferClaudeSession } from "../claudeSessionTransfer.ts";
import { mergeClaudeProcessEnvironment, resolveClaudeHomePath } from "./ClaudeHome.ts";

const DRIVER = ProviderDriverKind.make("claudeAgent");
const LABEL = "Claude Auto";
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
// A member must bill its own subscription login, not an API key or another backend.
const BILLING_OVERRIDES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/** Members share this key while pooled, so moving a member's thread to Auto keeps its session. */
export const claudeAutoContinuationKey = (autoInstanceId: string) =>
  `claude:auto:${autoInstanceId}`;

/** Routing reads cached allowance from subscription accounts only. */
export function claudeAutoHeadroom(
  provider: ServerProvider,
  selection: ModelSelection,
  now: number,
): AutoPoolHeadroom | undefined {
  if (!autoPoolSubscriptionEligible(provider)) return undefined;
  return autoPoolHeadroom(provider, selection.model, now);
}

export const makeClaudeAutoRouter = (
  input: Pick<
    Parameters<typeof makeAutoPoolRouter>[0],
    "instanceId" | "members" | "maxRunningTurns"
  >,
) =>
  makeAutoPoolRouter({
    ...input,
    label: LABEL,
    stateDirectory: "claude-auto",
    models: (members) => autoPoolModels(members),
    headroom: claudeAutoHeadroom,
  });

export const makeClaudeAutoAdapter = Effect.fn("makeClaudeAutoAdapter")(function* (
  input: Pick<Parameters<typeof makeAutoPoolAdapter>[0], "instanceId" | "router" | "openNative"> & {
    /** The member's Claude home, and every pool member's home a newer copy may sit in. */
    readonly sessionHomes: (
      member: AutoPoolMember,
      previousMemberId?: ProviderInstanceId,
    ) => Effect.Effect<
      {
        readonly target: string;
        readonly sources: readonly string[];
        readonly requireTranscript?: boolean;
      },
      ProviderSetupError
    >;
  },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return makeAutoPoolAdapter({
    ...input,
    driver: DRIVER,
    label: LABEL,
    capabilities: ClaudeProviderCapabilities,
    // Claude's limit errors do not say which window ran out; a fresh usage read decides.
    quotaFailure: (failure) => (failure.class === "usage_limit" ? "unconfirmed" : undefined),
    // Claude Code can hold a limited turn open until the reset instead of failing it.
    isQuotaPause: isClaudeUsageLimitPause,
    prepareResume: Effect.fn("ClaudeAutoAdapter.prepareResume")(
      function* (member, providerThread, _providerSessionId: ProviderSessionId) {
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId === undefined || sessionId === null) return;
        const homes = yield* input.sessionHomes(
          member,
          providerThread.nativeMetadata?.executionInstanceId,
        );
        yield* transferClaudeSession({ sessionId, ...homes });
      },
      (effect, member, providerThread, providerSessionId) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError((cause) =>
            cause._tag === "ClaudeAutoTranscriptMissingError"
              ? new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: DRIVER,
                  providerSessionId,
                  providerThreadId: providerThread.id,
                  cause,
                })
              : new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: DRIVER,
                  detail: `${LABEL} could not move the conversation to ${member.instance.instanceId}.`,
                  cause,
                }),
          ),
        ),
    ),
  });
});

export function claudeAutoHasUnresolvedSecretHome(
  config: Pick<ClaudeSettings, "homePath">,
  entryEnvironment: ProviderInstanceConfig["environment"],
  resolvedEnvironment: ReadonlyArray<{ readonly name: string }>,
): boolean {
  if (config.homePath.trim().length > 0) return false;
  return (entryEnvironment ?? []).some(
    (variable) =>
      variable.name === "CLAUDE_CONFIG_DIR" &&
      typeof variable.value !== "string" &&
      !resolvedEnvironment.some((resolved) => resolved.name === "CLAUDE_CONFIG_DIR"),
  );
}

export function claudeAutoSessionSources(
  memberIds: readonly ProviderInstanceId[],
  instances: ServerSettings["providerInstances"],
  previousMemberId?: ProviderInstanceId,
) {
  const sourceIds = new Set(memberIds);
  const previousDeleted =
    previousMemberId !== undefined &&
    previousMemberId !== defaultInstanceIdForDriver(DRIVER) &&
    !sourceIds.has(previousMemberId) &&
    !Object.hasOwn(instances, previousMemberId);
  if (previousMemberId !== undefined && !previousDeleted) sourceIds.add(previousMemberId);
  return { sourceIds, requireTranscript: previousDeleted };
}

export const makeClaudeAutoProvider = Effect.fn("makeClaudeAutoProvider")(function* (
  input: ProviderDriverCreateInput<ClaudeSettings>,
) {
  const registry = yield* ProviderInstanceLookup.ProviderInstanceLookup;
  const host = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const catalogService = yield* ModelCatalog.ModelCatalog;
  const modelCatalog = catalogService.current(DRIVER).pipe(Effect.map(resolveClaudeModelCatalog));
  // Keep native processes in the calling session's scope, not the provider's lifetime.
  const context = (yield* Effect.context<ClaudeAdapterDriverEnv>()).pipe(Context.omit(Scope.Scope));
  const ids = input.config.autoPoolMemberIds ?? [];
  const failure = (detail: string) =>
    new ProviderSetupError({ instanceId: input.instanceId, operation: "session", detail });
  if (new Set(ids).size !== ids.length || ids.includes(input.instanceId))
    return yield* new ProviderDriverError({
      driver: DRIVER,
      instanceId: input.instanceId,
      detail: "Claude Auto requires distinct, non-recursive member instance IDs.",
    });

  const readSettings = host.settings.get.pipe(
    Effect.mapError(() => failure("Claude Auto could not read provider configuration.")),
  );

  /** How a member runs: its own config, environment and Claude home. */
  const launch = Effect.fn("ClaudeAutoProvider.launch")(
    function* (id: ProviderInstanceId, settings?: ServerSettings) {
      const current = settings ?? (yield* readSettings);
      const entry = current.providerInstances[id];
      if (entry === undefined && id !== defaultInstanceIdForDriver(DRIVER))
        return yield* failure("The configured Claude Auto member no longer exists.");
      if (entry?.driver !== undefined && entry.driver !== DRIVER)
        return yield* failure("Claude Auto only supports Claude subscription accounts.");
      const config = yield* decodeClaudeSettings(entry?.config ?? {}).pipe(
        Effect.mapError(() => failure("A Claude Auto member has invalid configuration.")),
      );
      if (config.autoPoolMemberIds)
        return yield* failure("Claude Auto members must be direct subscription accounts.");
      if (entry?.environment?.some((variable) => BILLING_OVERRIDES.includes(variable.name)))
        return yield* failure(
          "Claude Auto does not allow member environment overrides for API keys or other backends.",
        );
      const environment = (yield* registry.environment(id)) ?? [];
      const processEnvironment = yield* mergeClaudeProcessEnvironment(
        config,
        environment,
        hostEnvironment,
      );
      const claudeHome = yield* resolveClaudeHomePath(config, processEnvironment);
      return { config, environment, claudeHome };
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.HomeDirectory, home),
  );

  const members = Effect.fn("ClaudeAutoProvider.members")(function* (
    projectId?: ProjectId,
    cachedSettings?: ServerSettings,
  ) {
    const settings = cachedSettings ?? (yield* readSettings);
    const memberIds =
      currentAutoPool(settings.providerInstances, input.instanceId, DRIVER)?.memberIds ?? [];
    if (memberIds.length === 0)
      return yield* failure("Select Claude Auto subscription accounts before starting a session.");
    const result: AutoPoolMember[] = [];
    for (const id of memberIds) {
      if (!isAutoPoolMemberEnabledInRegistry(settings, id)) continue;
      yield* launch(id, settings);
      const instance = yield* registry.get(id);
      if (!instance || instance.driverKind !== DRIVER)
        return yield* failure("A configured Claude Auto member is unavailable.");
      const memberSnapshot = yield* instance.snapshot.getSnapshot;
      if (!instance.enabled || !memberSnapshot.enabled) continue;
      result.push({
        instance,
        snapshot: memberSnapshot,
        allowed: resolveProjectProviderInstanceEnabled(settings, projectId ?? null, id),
      });
    }
    if (result.length === 0)
      return yield* failure("All selected Claude Auto subscription accounts are disabled.");
    return result;
  });

  const continuationKey = claudeAutoContinuationKey(input.instanceId);
  const stamp = withInstanceIdentity({
    instanceId: input.instanceId,
    driverKind: DRIVER,
    displayName: input.displayName ?? LABEL,
    accentColor: input.accentColor,
    continuationGroupKey: continuationKey,
  });
  const pending = modelCatalog.pipe(
    Effect.flatMap((catalog) =>
      makePendingClaudeProvider(
        { ...defaultClaudeSettings, enabled: input.enabled && ids.length > 0 },
        catalog,
      ),
    ),
    Effect.map((draft) =>
      stamp({ ...draft, authoritativeModels: true, models: [], supportsTextGeneration: false }),
    ),
  );
  const maintenance = yield* makeAutoPoolMaintenanceTracker(DRIVER);
  const check = Effect.gen(function* () {
    const base = yield* pending;
    if (!input.enabled) return base;
    if (ids.length === 0)
      return {
        ...base,
        message: "Select Claude subscription accounts in provider settings to enable Auto.",
      };
    const accounts = yield* members();
    const models = autoPoolModels(accounts.map((account) => account.snapshot));
    return {
      ...base,
      installed: accounts.every((account) => account.snapshot.installed),
      status: "ready" as const,
      message: `Using ${accounts.length} selected Claude subscription account${accounts.length === 1 ? "" : "s"}.`,
      auth: { status: autoPoolAuthStatus(accounts.map((account) => account.snapshot)) },
      models,
      ...(yield* maintenance.versionStatus(accounts, models)),
    };
  }).pipe(
    Effect.catch((cause) =>
      pending.pipe(
        Effect.map((base) => ({ ...base, status: "error" as const, message: cause.message })),
      ),
    ),
  );
  const currentMembers = (input.enabled ? members() : Effect.succeed([])).pipe(
    Effect.orElseSucceed(() => []),
  );
  const resolveMaintenance: ProviderInstance["snapshot"]["resolveMaintenance"] = (options) =>
    currentMembers.pipe(
      Effect.flatMap((accounts) => maintenance.resolveMaintenance(accounts, options)),
    );
  const managedSnapshot = yield* makeManagedServerProvider({
    // `refresh` resolves this fresh and discards it. Members publish on every usage tick, so
    // resolving them here would spawn their installer lookups each time.
    resolveMaintenance: () => Effect.succeed({ provider: DRIVER, packageName: null, update: null }),
    getSettings: host.settings.get,
    streamSettings: host.settings.changes,
    haveSettingsChanged: () => false,
    initialSnapshot: () => pending,
    checkProvider: check,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId: input.instanceId,
          detail: "Could not prepare Claude Auto.",
          cause,
        }),
    ),
  );
  const snapshot = { ...managedSnapshot, resolveMaintenance };
  yield* followAutoPoolMembers({ members, refresh: snapshot.refresh });
  const router = yield* makeClaudeAutoRouter({
    instanceId: input.instanceId,
    members,
    maxRunningTurns: host.settings.get.pipe(
      Effect.map(
        (settings) =>
          currentAutoPool(settings.providerInstances, input.instanceId, DRIVER)?.maxRunningTurns ??
          AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS,
      ),
      Effect.orElseSucceed(() => AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS),
    ),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId: input.instanceId,
          detail: "Could not load Claude Auto routing state.",
          cause,
        }),
    ),
  );
  if (input.enabled && ids.length > 0) yield* keepAutoPoolUsageFresh(router);

  const orchestrationAdapter = yield* makeClaudeAutoAdapter({
    instanceId: input.instanceId,
    router,
    sessionHomes: Effect.fn("ClaudeAutoProvider.sessionHomes")(
      function* (member, previousMemberId) {
        const settings = yield* readSettings;
        const { claudeHome: target } = yield* launch(member.instance.instanceId, settings);
        const memberIds =
          currentAutoPool(settings.providerInstances, input.instanceId, DRIVER)?.memberIds ?? [];
        const { sourceIds, requireTranscript } = claudeAutoSessionSources(
          memberIds,
          settings.providerInstances,
          previousMemberId,
        );
        const rawSources = yield* Effect.forEach(sourceIds, (id) =>
          launch(id, settings).pipe(
            Effect.map(({ config, environment, claudeHome }) =>
              claudeAutoHasUnresolvedSecretHome(
                config,
                settings.providerInstances[id]?.environment,
                environment,
              )
                ? { id, claudeHome: undefined, unresolvedSecretHome: true as const }
                : { id, claudeHome, unresolvedSecretHome: false as const },
            ),
            Effect.orElseSucceed(() => ({
              id,
              claudeHome: undefined,
              unresolvedSecretHome: false as const,
            })),
          ),
        );
        const previousUnresolved =
          previousMemberId !== undefined &&
          rawSources.some(
            (source) => source.id === previousMemberId && source.unresolvedSecretHome,
          );
        return {
          target,
          sources: rawSources
            .map((source) => source.claudeHome)
            .filter((source): source is string => source !== undefined),
          requireTranscript: requireTranscript || previousUnresolved,
        };
      },
    ),
    openNative: Effect.fn("ClaudeAutoProvider.openNative")(
      function* (member: AutoPoolMember, session: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        const current = (yield* members(session.projectId)).find(
          (candidate) => candidate.instance === member.instance,
        );
        if (
          !current ||
          current.allowed === false ||
          autoPoolAccountKey(current.snapshot) !== autoPoolAccountKey(member.snapshot)
        )
          return yield* failure(
            "The selected Claude Auto account changed during admission. Retry with the current configuration.",
          );
        const { config, environment } = yield* launch(member.instance.instanceId);
        const { createClaudeAdapter } = yield* loadProviderModule(
          () => import("../../orchestration-v2/Adapters/ClaudeAdapter.ts"),
        );
        const adapter = yield* createClaudeAdapter(
          { ...input, environment, enabled: true, config },
          { onUsageLimits: member.instance.snapshot.applyUsageLimits, modelCatalog },
        );
        return yield* adapter.openSession(session);
      },
      (effect, _member, session) =>
        effect.pipe(
          Effect.provideContext(context),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: DRIVER,
                providerSessionId: session.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
  return {
    instanceId: input.instanceId,
    driverKind: DRIVER,
    continuationIdentity: { driverKind: DRIVER, continuationKey },
    displayName: input.displayName ?? LABEL,
    accentColor: input.accentColor,
    enabled: input.enabled,
    snapshot,
    // The pool reads its version from its members, so an update through it must probe them first.
    afterUpdate: maintenance.invalidate.pipe(
      Effect.andThen(currentMembers),
      Effect.flatMap((accounts) =>
        Effect.forEach(accounts, refreshAutoPoolMember, {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    ),
    orchestrationAdapter,
    textGeneration: autoPoolTextGeneration,
  } satisfies ProviderInstance;
});
