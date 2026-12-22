import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenance";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

type ProviderModel = ServerProvider["models"][number];
type UpdateRequiredModel = NonNullable<ServerProvider["updateRequiredModels"]>[number];
type VersionAdvisory = NonNullable<ServerProvider["versionAdvisory"]>;
type MaintenanceMember = { readonly instance: ProviderInstance };
type SnapshotMember = MaintenanceMember & { readonly snapshot: ServerProvider };
type MaintenanceOptions = Parameters<ProviderInstance["snapshot"]["resolveMaintenance"]>[0];

const SEPARATE_INSTALLATIONS_MESSAGE =
  "Accounts in this Auto pool use separate CLI installations. Update each installation individually.";

/** The lowest member version, so one lagging account keeps the pool marked as behind. */
export function autoPoolInstalledVersion(snapshots: ReadonlyArray<ServerProvider>): string | null {
  const versions = snapshots.flatMap((snapshot) => {
    const version = snapshot.installed ? snapshot.version?.trim() : undefined;
    return version ? [version] : [];
  });
  return versions.toSorted(compareSemverVersions)[0] ?? null;
}

export function autoPoolUpdateRequiredModels(
  snapshots: ReadonlyArray<ServerProvider>,
  poolModels: ReadonlyArray<ProviderModel>,
): ReadonlyArray<UpdateRequiredModel> | undefined {
  const offered = new Set(poolModels.map((model) => model.slug));
  const required = new Map<string, UpdateRequiredModel>();
  for (const model of snapshots.flatMap((snapshot) => snapshot.updateRequiredModels ?? [])) {
    if (!offered.has(model.slug) && !required.has(model.slug)) required.set(model.slug, model);
  }
  return required.size > 0 ? [...required.values()] : undefined;
}

function compareUrgency(left: VersionAdvisory, right: VersionAdvisory): number {
  if (left.currentVersion !== right.currentVersion) {
    if (left.currentVersion === null) return 1;
    if (right.currentVersion === null) return -1;
    const order = compareSemverVersions(left.currentVersion, right.currentVersion);
    if (order !== 0) return order;
  }
  return Number(right.canUpdate) - Number(left.canUpdate);
}

export function autoPoolVersionAdvisory(
  snapshots: ReadonlyArray<ServerProvider>,
  options: { readonly sharedInstallation: boolean },
): ServerProvider["versionAdvisory"] {
  const advisories = snapshots.flatMap((snapshot) =>
    snapshot.installed && snapshot.versionAdvisory ? [snapshot.versionAdvisory] : [],
  );
  const chosen =
    advisories
      .filter((advisory) => advisory.status === "behind_latest")
      .toSorted(compareUrgency)[0] ??
    advisories.find((advisory) => advisory.status === "current") ??
    advisories[0];
  if (chosen === undefined || options.sharedInstallation) return chosen;
  // One member's command cannot update several binaries, so the notice stays but the action goes.
  return {
    ...chosen,
    canUpdate: false,
    canInstallVersion: false,
    updateCommand: null,
    message: chosen.status === "behind_latest" ? SEPARATE_INSTALLATIONS_MESSAGE : null,
  };
}

const INSTALLATION_ENV_KEYS = [
  "BUN_INSTALL",
  "NPM_CONFIG_PREFIX",
  "PNPM_HOME",
  "VOLTA_HOME",
  "MISE_DATA_DIR",
  "VP_HOME",
] as const;

/**
 * Matches `installationTargetKey` in providerMaintenanceRunner.ts, which a driver cannot import
 * without a cycle, and also distinguishes installations selected by commandPath or package-manager env.
 */
function installationKey(capabilities: ProviderMaintenanceCapabilities): string | null {
  const { update, managedUpdate, installPath, commandPath, latestVersionCacheKey } = capabilities;
  const normalizedCommandPath = commandPath ?? "";
  const normalizedInstallPath = installPath ?? "";
  if (update) {
    const envScope = INSTALLATION_ENV_KEYS.map((key) => `${key}=${update.env?.[key] ?? ""}`);
    return [
      "update",
      update.lockKey,
      update.executable,
      ...update.args,
      normalizedCommandPath,
      normalizedInstallPath,
      latestVersionCacheKey ?? "",
      ...envScope,
    ].join("\0");
  }
  if (managedUpdate) {
    return ["managed", managedUpdate.lockKey, normalizedCommandPath, normalizedInstallPath].join(
      "\0",
    );
  }
  return normalizedCommandPath || normalizedInstallPath
    ? ["manual", normalizedCommandPath, normalizedInstallPath].join("\0")
    : null;
}

export const resolveAutoPoolMaintenanceCapabilities = Effect.fn(
  "resolveAutoPoolMaintenanceCapabilities",
)(function* (
  driver: ProviderDriverKind,
  members: ReadonlyArray<MaintenanceMember>,
  options?: MaintenanceOptions,
) {
  const resolved = yield* Effect.forEach(
    members,
    (member) => member.instance.snapshot.resolveMaintenance(options),
    { concurrency: "unbounded" },
  );
  const primary = resolved[0];
  const key = primary === undefined ? null : installationKey(primary);
  if (
    primary !== undefined &&
    // A lone member shares with nobody, even when its executable is unknown.
    (resolved.length === 1 ||
      (key !== null && resolved.every((candidate) => installationKey(candidate) === key)))
  ) {
    return { capabilities: primary, sharedInstallation: true };
  }
  const capabilities: ProviderMaintenanceCapabilities = {
    provider: driver,
    packageName: resolved.find((candidate) => candidate.packageName !== null)?.packageName ?? null,
    update: null,
  };
  return { capabilities, sharedInstallation: false };
});

interface MaintenanceCacheEntry {
  readonly key: string;
  readonly instances: ReadonlyArray<ProviderInstance>;
  readonly result: Effect.Success<ReturnType<typeof resolveAutoPoolMaintenanceCapabilities>>;
}

/** Snapshot fields that can signal a changed installation. Usage, auth and models cannot. */
const maintenanceCacheKey = (members: ReadonlyArray<SnapshotMember>) =>
  JSON.stringify(
    members.map(({ snapshot: { installed, version, versionAdvisory } }) => [
      installed,
      version,
      versionAdvisory?.status,
      versionAdvisory?.currentVersion,
      versionAdvisory?.canUpdate,
      versionAdvisory?.updateCommand,
    ]),
  );

/**
 * Remembers how a pool's members are installed. Members publish on every usage tick, and even a
 * member's cached resolution can spawn installer lookups or read settings files.
 */
export const makeAutoPoolMaintenanceTracker = Effect.fn("makeAutoPoolMaintenanceTracker")(
  function* (driver: ProviderDriverKind) {
    const cache = yield* Ref.make<MaintenanceCacheEntry | undefined>(undefined);
    // A slow lookup must not store its answer over a newer one or after an invalidation.
    const lock = yield* Semaphore.make(1);

    const resolve = Effect.fn("AutoPoolMaintenanceTracker.resolve")(function* (
      members: ReadonlyArray<SnapshotMember>,
      options?: MaintenanceOptions,
    ) {
      const key = maintenanceCacheKey(members);
      const cached = yield* Ref.get(cache);
      if (
        options?.fresh !== true &&
        cached?.key === key &&
        // Changed member settings replace the instance, which can move it to another binary.
        cached.instances.length === members.length &&
        members.every((member, index) => member.instance === cached.instances[index])
      ) {
        return cached.result;
      }
      const result = yield* resolveAutoPoolMaintenanceCapabilities(driver, members, options);
      yield* Ref.set(cache, {
        key,
        instances: members.map((member) => member.instance),
        result,
      });
      return result;
    }, lock.withPermit);

    return {
      resolveMaintenance: (members: ReadonlyArray<SnapshotMember>, options?: MaintenanceOptions) =>
        resolve(members, options).pipe(Effect.map(({ capabilities }) => capabilities)),
      /** The version fields a pool snapshot takes from its members. */
      versionStatus: Effect.fn("AutoPoolMaintenanceTracker.versionStatus")(function* (
        members: ReadonlyArray<SnapshotMember>,
        poolModels: ReadonlyArray<ProviderModel>,
      ) {
        const { sharedInstallation } = yield* resolve(members);
        const snapshots = members.map((member) => member.snapshot);
        const versionAdvisory = autoPoolVersionAdvisory(snapshots, { sharedInstallation });
        const updateRequiredModels = autoPoolUpdateRequiredModels(snapshots, poolModels);
        return {
          version: autoPoolInstalledVersion(snapshots),
          ...(versionAdvisory ? { versionAdvisory } : {}),
          ...(updateRequiredModels ? { updateRequiredModels } : {}),
        };
      }),
      invalidate: lock.withPermit(Ref.set(cache, undefined)),
    };
  },
);
