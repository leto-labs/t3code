import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import {
  type ServerSettings,
  CodexSettings,
  resolveProjectProviderInstanceEnabled,
  AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type {
  ProviderDriverCreateInput,
  ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { loadProviderModule } from "@t3tools/provider-core/server/lazyAdapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderInstanceLookup from "../ProviderInstanceLookup.ts";
import {
  CodexProviderCapabilities,
  type CodexAdapterDriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { makePendingCodexProvider } from "../CodexProvider.ts";
import { ProviderDriverError } from "../Errors.ts";
import { codexContinuationIdentity, resolveCodexHomeLayout } from "./CodexHomeLayout.ts";
import {
  codexAutoModels,
  codexAutoHeadroom,
  codexAutoAdmissionQuotaError,
  isCodexAutoAdmissionQuotaError,
} from "../codexAutoPolicy.ts";
import { autoPoolAccountKey, autoPoolAuthStatus } from "../autoPoolPolicy.ts";
import { codexRateLimitsToLimits } from "../codexUsageLimits.ts";
import {
  followAutoPoolMembers,
  keepAutoPoolUsageFresh,
  makeAutoPoolRouter,
  refreshAutoPoolMember,
  type AutoPoolMember,
} from "../AutoPoolRouter.ts";
import { makeAutoPoolAdapter } from "../AutoPoolAdapter.ts";
import { makeAutoPoolMaintenanceTracker } from "../autoPoolMaintenance.ts";
import { currentAutoPool, isAutoPoolMemberEnabledInRegistry } from "../autoPoolMember.ts";
import { autoPoolTextGeneration } from "../autoPoolTextGeneration.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";

const DRIVER = ProviderDriverKind.make("codex");
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});

export const CodexAutoCapabilities = {
  ...CodexProviderCapabilities,
  sessions: {
    ...CodexProviderCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

export const makeCodexAutoRouter = (
  input: Pick<
    Parameters<typeof makeAutoPoolRouter>[0],
    "instanceId" | "members" | "maxRunningTurns"
  >,
) =>
  makeAutoPoolRouter({
    ...input,
    label: "Codex Auto",
    stateDirectory: "codex-auto",
    models: codexAutoModels,
    headroom: codexAutoHeadroom,
  });

export const makeCodexAutoAdapter = (
  input: Pick<Parameters<typeof makeAutoPoolAdapter>[0], "instanceId" | "router" | "openNative">,
) =>
  makeAutoPoolAdapter({
    ...input,
    driver: ProviderDriverKind.make("codex"),
    label: "Codex Auto",
    capabilities: CodexAutoCapabilities,
    requiresInstallationWhileRunning: true,
    quotaFailure: (failure) =>
      failure.code === "usageLimitExceeded"
        ? "confirmed"
        : failure.code === "rateLimitExceeded"
          ? "unconfirmed"
          : undefined,
    isAdmissionQuotaError: isCodexAutoAdmissionQuotaError,
  });

export const makeCodexAutoProvider = Effect.fn("makeCodexAutoProvider")(function* (
  input: ProviderDriverCreateInput<CodexSettings>,
) {
  const registry = yield* ProviderInstanceLookup.ProviderInstanceLookup;
  const host = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  // Keep native processes in the calling session's scope, not the provider's lifetime.
  const context = (yield* Effect.context<CodexAdapterDriverEnv>()).pipe(Context.omit(Scope.Scope));
  const defaultConfig = defaultCodexSettings;
  const defaultLayout = yield* resolveCodexHomeLayout(defaultConfig);
  const ids = input.config.autoPoolMemberIds ?? [];
  const failure = (detail: string) =>
    new ProviderSetupError({ instanceId: input.instanceId, operation: "session", detail });
  if (new Set(ids).size !== ids.length || ids.includes(input.instanceId))
    return yield* new ProviderDriverError({
      driver: ProviderDriverKind.make("codex"),
      instanceId: input.instanceId,
      detail: "Codex Auto requires distinct, non-recursive member instance IDs.",
    });
  const readSettings = host.settings.get.pipe(
    Effect.mapError(() => failure("Codex Auto could not read provider configuration.")),
  );
  const members = Effect.fn("members")(function* (
    projectId?: ProjectId,
    cachedSettings?: ServerSettings,
  ) {
    return yield* Effect.gen(function* () {
      const settings = cachedSettings ?? (yield* readSettings);
      const memberIds =
        currentAutoPool(
          settings.providerInstances,
          input.instanceId,
          ProviderDriverKind.make("codex"),
        )?.memberIds ?? [];
      if (memberIds.length === 0)
        return yield* failure("Select Codex Auto subscription accounts before starting a session.");
      const result: AutoPoolMember[] = [];
      for (const id of memberIds) {
        if (!isAutoPoolMemberEnabledInRegistry(settings, id)) continue;
        const entry = settings.providerInstances[id];
        if (entry?.driver !== undefined && entry.driver !== "codex")
          return yield* failure("Codex Auto only supports Codex subscription accounts.");
        const config = yield* decodeCodexSettings(entry?.config ?? {}).pipe(
          Effect.mapError(() => failure("A Codex Auto member has invalid configuration.")),
        );
        if (config.autoPoolMemberIds || config.setupMode === "managed")
          return yield* failure(
            "Codex Auto members must be direct subscription accounts, not another pool or managed API account.",
          );
        const layout = yield* resolveCodexHomeLayout(config);
        const shared = yield* fs
          .realPath(layout.sharedHomePath)
          .pipe(Effect.orElseSucceed(() => path.resolve(layout.sharedHomePath)));
        const expected = yield* fs
          .realPath(defaultLayout.sharedHomePath)
          .pipe(Effect.orElseSucceed(() => path.resolve(defaultLayout.sharedHomePath)));
        if (shared !== expected || layout.continuationKey !== defaultLayout.continuationKey)
          return yield* failure(
            "All Codex Auto accounts must share the default ~/.codex session home and continuation identity. Separate shadow authentication homes are supported.",
          );
        if (
          entry?.environment?.some((variable) =>
            [
              "CODEX_HOME",
              "OPENAI_API_KEY",
              "CODEX_API_KEY",
              "OPENAI_BASE_URL",
              "ACCESS_TOKEN",
            ].includes(variable.name),
          )
        )
          return yield* failure(
            "Codex Auto does not allow member environment overrides for authentication, API billing, or Codex home.",
          );
        const instance = yield* registry.get(id);
        if (
          !instance ||
          instance.driverKind !== "codex" ||
          instance.continuationIdentity.continuationKey !== defaultLayout.continuationKey
        )
          return yield* failure(
            "A configured Codex Auto member is unavailable or has an incompatible session home.",
          );
        const memberSnapshot = yield* instance.snapshot.getSnapshot;
        if (!instance.enabled || !memberSnapshot.enabled) continue;
        result.push({
          instance,
          snapshot: memberSnapshot,
          allowed: resolveProjectProviderInstanceEnabled(settings, projectId ?? null, id),
        });
      }
      if (result.length === 0)
        return yield* failure("All selected Codex Auto subscription accounts are disabled.");
      return result;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
  });
  const stamp = withInstanceIdentity({
    instanceId: input.instanceId,
    driverKind: ProviderDriverKind.make("codex"),
    displayName: input.displayName ?? "Codex Auto",
    accentColor: input.accentColor,
    continuationGroupKey: defaultLayout.continuationKey,
  });
  const pending = makePendingCodexProvider({
    ...defaultConfig,
    enabled: input.enabled && ids.length > 0,
  }).pipe(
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
        message: "Select Codex subscription accounts in provider settings to enable Auto.",
      };
    const accounts = yield* members();
    const models = codexAutoModels(accounts.map((account) => account.snapshot));
    return {
      ...base,
      installed: accounts.every((account) => account.snapshot.installed),
      status: "ready" as const,
      message: `Using ${accounts.length} selected Codex subscription account${accounts.length === 1 ? "" : "s"}.`,
      auth: {
        status: autoPoolAuthStatus(accounts.map((account) => account.snapshot)),
        type: "chatgpt",
      },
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
          driver: ProviderDriverKind.make("codex"),
          instanceId: input.instanceId,
          detail: "Could not prepare Codex Auto.",
          cause,
        }),
    ),
  );
  const snapshot = { ...managedSnapshot, resolveMaintenance };
  yield* followAutoPoolMembers({ members, refresh: snapshot.refresh });
  const router = yield* makeCodexAutoRouter({
    instanceId: input.instanceId,
    members,
    maxRunningTurns: host.settings.get.pipe(
      Effect.map(
        (settings) =>
          currentAutoPool(
            settings.providerInstances,
            input.instanceId,
            ProviderDriverKind.make("codex"),
          )?.maxRunningTurns ?? AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS,
      ),
      Effect.orElseSucceed(() => AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS),
    ),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: ProviderDriverKind.make("codex"),
          instanceId: input.instanceId,
          detail: "Could not load Codex Auto routing state.",
          cause,
        }),
    ),
  );
  if (input.enabled && ids.length > 0) yield* keepAutoPoolUsageFresh(router);
  const orchestrationAdapter = makeCodexAutoAdapter({
    instanceId: input.instanceId,
    router,
    openNative: Effect.fn("CodexAutoProvider.openNative")(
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
            "The selected Codex Auto account changed during admission. Retry with the current configuration.",
          );
        const settings = yield* host.settings.get;
        const entry = settings.providerInstances[member.instance.instanceId];
        const config = yield* decodeCodexSettings(entry?.config ?? {});
        // Codex reserves the built-in OpenAI provider; redefining it aborts startup.
        const launchArgs = `${resolveCodexLaunchArgs(config.launchArgs, yield* HostProcess.Environment)} -c 'forced_login_method="chatgpt"' -c 'model_provider="openai"'`;
        const environment = [
          ...((yield* registry.environment(member.instance.instanceId)) ?? []),
          { name: "T3CODE_CODEX_LAUNCH_ARGS", value: launchArgs, sensitive: false },
          ...["OPENAI_API_KEY", "CODEX_API_KEY", "ACCESS_TOKEN"].map((name) => ({
            name,
            value: "",
            sensitive: false,
          })),
        ];
        const { createCodexAdapter } = yield* loadProviderModule(
          () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
        );
        const adapter = yield* createCodexAdapter(
          { ...input, environment, config: { ...config, homePath: defaultLayout.sharedHomePath } },
          {
            onUsageLimits: (update) => member.instance.snapshot.applyUsageLimits(update),
            validateSubscription: Effect.fn("validateSubscription")(
              ({ account, rateLimits, modelSelection }) =>
                Effect.gen(function* () {
                  const now = yield* DateTime.now;
                  const checkedAt = DateTime.formatIso(now);
                  const usageLimits = codexRateLimitsToLimits({
                    snapshot: rateLimits.rateLimits,
                    rateLimitsByLimitId: rateLimits.rateLimitsByLimitId,
                    checkedAt,
                  });
                  const auth = {
                    status: "authenticated" as const,
                    type: account.account?.type,
                    email:
                      account.account?.type === "chatgpt"
                        ? (account.account.email ?? undefined)
                        : undefined,
                    workspaceId: rateLimits.accountId ?? undefined,
                  };
                  const observed = { ...member.snapshot, auth, usageLimits };
                  if (autoPoolAccountKey(observed) === autoPoolAccountKey(member.snapshot))
                    yield* member.instance.snapshot.applyUsageLimits({
                      checkedAt,
                      windows: usageLimits.windows,
                      paidCreditsAvailable: usageLimits.paidCreditsAvailable,
                    });
                  if (
                    account.account?.type === "chatgpt" &&
                    autoPoolAccountKey(observed) === autoPoolAccountKey(member.snapshot) &&
                    (rateLimits.ordinaryUsageAllowed === false ||
                      usageLimits.windows.some(
                        (window) =>
                          window.usedPercent >= 100 &&
                          (window.model === undefined || window.model === modelSelection.model),
                      ))
                  )
                    return yield* codexAutoAdmissionQuotaError(input.instanceId);
                  if (
                    account.account?.type !== "chatgpt" ||
                    rateLimits.ordinaryUsageAllowed === false ||
                    rateLimits.rateLimits.spendControlReached === true ||
                    autoPoolAccountKey(observed) !== autoPoolAccountKey(member.snapshot) ||
                    !codexAutoHeadroom(observed, modelSelection, DateTime.toEpochMillis(now))
                  )
                    return yield* failure(
                      "Codex Auto could not verify the selected subscription account and unused allowance without paid credits. No inference was started.",
                    );
                }),
            ),
          },
        );
        return yield* adapter.openSession(session);
      },
      (effect, _member, session) =>
        effect.pipe(
          Effect.provideContext(context),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: ProviderDriverKind.make("codex"),
                providerSessionId: session.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
  return {
    instanceId: input.instanceId,
    driverKind: ProviderDriverKind.make("codex"),
    continuationIdentity: codexContinuationIdentity(defaultLayout),
    displayName: input.displayName ?? "Codex Auto",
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
