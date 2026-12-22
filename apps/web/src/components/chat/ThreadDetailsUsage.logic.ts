import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  readAutoPools,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  providersWithLimits,
  sortUsageWindows,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] }
  /** An Auto pool with nothing to show until the user answers for these members. */
  | { readonly kind: "usageAccess"; readonly instanceIds: readonly ProviderInstanceId[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  providerInstances?: ServerSettings["providerInstances"],
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const pooled = providerInstances && autoPool(provider, model, providers, providerInstances, now);
  if (pooled) return pooled;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

/** An Auto pool reads no limits of its own; its member accounts do. */
function autoPool(
  provider: ServerProvider,
  model: string | null,
  providers: readonly ServerProvider[],
  providerInstances: ServerSettings["providerInstances"],
  now: number,
): ThreadDetailsLimits | null {
  const pool = readAutoPools(providerInstances).find(
    (candidate) => candidate.instanceId === provider.instanceId,
  );
  const config = providerInstances[provider.instanceId];
  if (!pool || !config || !resolveProviderInstanceEnabled(config)) return null;
  const memberIds = new Set(pool.memberIds);
  const members = providersWithLimits(providers).filter((member) =>
    memberIds.has(member.instanceId),
  );
  const pools = collectLimitPools(
    collectLimitAccounts(
      new Map([
        [
          CARD_ENVIRONMENT,
          {
            entry: { target: { label: "" } },
            serverConfig: {
              providers: members.map((member) => withModelWindows(withAccountName(member), model)),
              usageLimitSources: [],
            },
          },
        ],
      ]),
    ),
    now,
  );
  if (pools.length > 0) return { kind: "pool", windows: pools.flatMap(displayLimitWindows) };
  const instanceIds = members
    .filter((member) => member.usageLimits?.needsUsageAccess)
    .map((member) => member.instanceId);
  if (instanceIds.length > 0) return { kind: "usageAccess", instanceIds };
  const failed = members.find(
    (member) => member.usageLimits?.unavailable?.reason === "probeFailed",
  );
  return failed?.usageLimits ? { kind: "instance", limits: failed.usageLimits } : null;
}

function withModelWindows(member: ServerProvider, model: string | null): ServerProvider {
  if (member.driver !== "codex" || !member.usageLimits) return member;
  const windows = member.usageLimits.windows.filter((window) => {
    const modelScoped =
      (window.limitId !== undefined && window.limitId !== "codex") ||
      window.model !== undefined ||
      window.id.includes(":");
    if (!modelScoped) return true;
    return model !== null && window.model === model;
  });
  return windows.length === member.usageLimits.windows.length
    ? member
    : { ...member, usageLimits: { ...member.usageLimits, windows } };
}

// Members often keep their driver's default name, which would label every row the same.
function withAccountName(member: ServerProvider): ServerProvider {
  const name = member.displayName?.trim();
  if (name && name.toLowerCase() !== PROVIDER_DISPLAY_NAMES[member.driver]?.toLowerCase()) {
    return member;
  }
  const { displayName: _displayName, ...rest } = member;
  return member.auth.email ? rest : { ...rest, displayName: member.instanceId };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
