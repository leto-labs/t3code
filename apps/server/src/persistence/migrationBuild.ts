export const MANAGED_LAUNCH_MIGRATION_ID = 5;

export const forkMigrationManifest = [
  [1, "MessageAndRunOrigins"],
  [2, "TurnItemsUpdatedAtIndex"],
  [3, "DelegatedBeadProjection"],
  [4, "DelegationExitFence"],
  [MANAGED_LAUNCH_MIGRATION_ID, "ManagedLaunch"],
] as const;

export const BUILD_FORK_MIGRATION_HEAD = Math.max(...forkMigrationManifest.map(([id]) => id));

// The public scalar keeps the compatibility floor established by the combined v0.1.16 ledger.
const FORK_COMPATIBILITY_BASE = 135;

export function migrationCompatibility(upstreamHead: number, forkHead: number): number {
  return Math.max(upstreamHead, FORK_COMPATIBILITY_BASE + forkHead);
}
