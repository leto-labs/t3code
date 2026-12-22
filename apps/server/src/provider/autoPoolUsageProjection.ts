import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { readAutoPools, type ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { providersWithLimits } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";

const AUTO_POOL_USAGE_SOURCE_PREFIX = "auto-pool:";

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

export function autoPoolUsageSourceId(poolInstanceId: ProviderInstanceId): UsageLimitSourceId {
  return UsageLimitSourceId.make(`${AUTO_POOL_USAGE_SOURCE_PREFIX}${poolInstanceId}`);
}

export function parseAutoPoolUsageSourceId(
  sourceId: UsageLimitSourceId,
): ProviderInstanceId | null {
  if (!sourceId.startsWith(AUTO_POOL_USAGE_SOURCE_PREFIX)) return null;
  return Option.getOrNull(
    decodeProviderInstanceId(sourceId.slice(AUTO_POOL_USAGE_SOURCE_PREFIX.length)),
  );
}

export function autoPoolUsageOrigin(poolInstanceId: ProviderInstanceId): string {
  return `auto-pool://${poolInstanceId}`;
}

/** `limitsNotice` returns client copy, and its translation runtime throws on the server. */
export function hasReadableUsageLimits(limits: ServerProviderUsageLimits): boolean {
  return !limits.needsUsageAccess && limits.unavailable === undefined && limits.windows.length > 0;
}

function stockWindow({
  limitId: _limitId,
  model: _model,
  observedAt: _observedAt,
  ...window
}: ServerProviderUsageWindow): ServerProviderUsageWindow {
  return window;
}

/** Stock clients confirm a hub reset without naming what it refills, so typed resets stay unredeemable. */
function stockResetCredits({
  nextCreditId,
  options,
  ...credits
}: ServerProviderResetCredits): ServerProviderResetCredits {
  return options === undefined && nextCreditId !== undefined
    ? { ...credits, nextCreditId }
    : credits;
}

function isModelScopedCodexWindow(
  driver: ServerProvider["driver"],
  window: ServerProviderUsageWindow,
): boolean {
  if (driver !== "codex") return false;
  return (
    (window.limitId !== undefined && window.limitId !== "codex") ||
    window.model !== undefined ||
    window.id.includes(":")
  );
}

/** Fork-only read times advance on every probe, which would resend unchanged sources in full. */
function stockUsageLimits(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const {
    paidCreditsAvailable,
    zeroSpendCap,
    credentialFingerprint,
    resetCredits,
    externalUsage,
    needsUsageAccess,
    unavailable,
  } = limits;
  return {
    checkedAt: limits.checkedAt,
    // Shipped v0.1.17 clients pool every Codex weekly window together, so omit model-scoped buckets.
    windows: limits.windows
      .filter((window) => !isModelScopedCodexWindow(driver, window))
      .map(stockWindow),
    ...(paidCreditsAvailable === undefined ? {} : { paidCreditsAvailable }),
    ...(zeroSpendCap === undefined ? {} : { zeroSpendCap }),
    ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
    ...(resetCredits === undefined ? {} : { resetCredits: stockResetCredits(resetCredits) }),
    ...(externalUsage === undefined ? {} : { externalUsage }),
    ...(needsUsageAccess === undefined ? {} : { needsUsageAccess }),
    ...(unavailable === undefined ? {} : { unavailable }),
  };
}

function usageAccount(
  member: ServerProvider,
  usageLimits: ServerProviderUsageLimits,
): UsageLimitSourceAccount {
  const email = member.auth.email?.trim();
  const plan = member.auth.label?.trim();
  const workspaceId = member.auth.workspaceId?.trim();
  return {
    id: member.instanceId,
    driver: member.driver,
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    usageLimits: stockUsageLimits(member.driver, usageLimits),
  };
}

function freshestCheckedAt(accounts: ReadonlyArray<UsageLimitSourceAccount>, fallback: string) {
  let freshest: string | undefined;
  for (const { usageLimits } of accounts) {
    const at = Date.parse(usageLimits.checkedAt);
    if (Number.isFinite(at) && (freshest === undefined || at > Date.parse(freshest))) {
      freshest = usageLimits.checkedAt;
    }
  }
  return freshest ?? fallback;
}

/**
 * Presents each Auto pool as a usage hub, because stock clients cannot see pool members but
 * already know how to pool the accounts behind a hub. A user's own source keeps a contested id;
 * `realSourceIds` names the published ones, which can be ahead of or behind settings.
 */
export function buildAutoPoolUsageLimitSources(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerInstances"> &
    Partial<Pick<ServerSettings, "usageLimitSources">>,
  realSourceIds?: ReadonlySet<UsageLimitSourceId>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  const byInstanceId = new Map(providers.map((provider) => [provider.instanceId, provider]));
  return readAutoPools(settings.providerInstances).flatMap((pool) => {
    const id = autoPoolUsageSourceId(pool.instanceId);
    const poolProvider = byInstanceId.get(pool.instanceId);
    if (
      !poolProvider?.enabled ||
      !isProviderAvailable(poolProvider) ||
      Object.hasOwn(settings.usageLimitSources ?? {}, id) ||
      realSourceIds?.has(id)
    ) {
      return [];
    }
    const members = [...new Set(pool.memberIds)].flatMap((memberId) => {
      const member = byInstanceId.get(memberId);
      return member ? [member] : [];
    });
    const accounts = providersWithLimits(members).flatMap((member) =>
      member.usageLimits ? [usageAccount(member, member.usageLimits)] : [],
    );
    if (accounts.length === 0) return [];
    return [
      {
        id,
        // Shipped clients reject any other kind.
        kind: "cliproxy" as const,
        label:
          poolProvider.displayName?.trim() ||
          (poolProvider.driver === "codex" ? "Codex Auto" : "Claude Auto"),
        origin: autoPoolUsageOrigin(pool.instanceId),
        checkedAt: freshestCheckedAt(accounts, poolProvider.checkedAt),
        accounts,
      },
    ];
  });
}

export function autoPoolMemberIds(
  pools: ReturnType<typeof readAutoPools>,
): ReadonlySet<ProviderInstanceId> {
  return new Set(pools.flatMap((pool) => pool.memberIds));
}

export function withoutAutoPoolMembers(
  providers: ReadonlyArray<ServerProvider>,
  members: ReadonlySet<ProviderInstanceId>,
  configured?: ReturnType<typeof deriveProviderInstanceConfigMap>,
): ReadonlyArray<ServerProvider> {
  return members.size === 0 && configured === undefined
    ? providers
    : providers.filter(
        ({ instanceId }) =>
          !members.has(instanceId) &&
          (configured === undefined || Object.hasOwn(configured, instanceId)),
      );
}

/** The provider list for clients that do not know Auto pools have members. */
export function projectStockAutoPoolProviders(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  options?: {
    readonly attachSyntheticUsageSources?: boolean;
    readonly realSourceIds?: ReadonlySet<UsageLimitSourceId>;
  },
): ReadonlyArray<ServerProvider> {
  // Registry reconciliation can lag settings, including when a client reconnects.
  const visible = withoutAutoPoolMembers(
    providers,
    autoPoolMemberIds(readAutoPools(settings.providerInstances)),
    deriveProviderInstanceConfigMap(settings),
  );
  if (options?.attachSyntheticUsageSources !== true) return visible;
  const readable = new Map(
    buildAutoPoolUsageLimitSources(providers, settings, options.realSourceIds)
      .filter((source) =>
        source.accounts.some((account) => hasReadableUsageLimits(account.usageLimits)),
      )
      .map((source) => [source.id, source]),
  );
  if (readable.size === 0) return visible;
  return visible.map((provider) => {
    const source = readable.get(autoPoolUsageSourceId(provider.instanceId));
    if (source === undefined) return provider;
    return {
      ...provider,
      auth: { ...provider.auth, endpoint: autoPoolUsageOrigin(provider.instanceId) },
      // Without a message, clients skip this reading and show the matching source's accounts.
      usageLimits: {
        checkedAt: source.checkedAt,
        windows: [],
        unavailable: { reason: "unsupported" as const },
      },
    };
  });
}
