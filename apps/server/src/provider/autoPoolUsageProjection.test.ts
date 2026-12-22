import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
} from "@t3tools/shared/usageLimits";
// oxlint-disable-next-line eslint/no-restricted-imports -- Checks what clients show for the projected source.
import { collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadDetailsLimits } from "../../../web/src/components/chat/ThreadDetailsUsage.logic.ts";
import {
  autoPoolUsageOrigin,
  autoPoolUsageSourceId,
  buildAutoPoolUsageLimitSources,
  hasReadableUsageLimits,
  parseAutoPoolUsageSourceId,
  projectStockAutoPoolProviders,
} from "./autoPoolUsageProjection.ts";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:58:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const poolId = ProviderInstanceId.make("claude_auto");
const workId = ProviderInstanceId.make("claude_work");
const homeId = ProviderInstanceId.make("claude_home");

const weekly = (usedPercent: number, at = checkedAt): ServerProviderUsageLimits => ({
  checkedAt: at,
  windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent }],
});
const probeFailed: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "probeFailed" },
};

const provider = (
  instanceId: ProviderInstanceId,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId,
  driver: claude,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [poolId]: { driver: claude, config: { autoPoolMemberIds: [workId, homeId] } },
    [workId]: { driver: claude },
    [homeId]: { driver: claude },
  },
};

const providersWith = (
  work: ServerProviderUsageLimits | undefined,
  home: ServerProviderUsageLimits | undefined,
) => [
  provider(poolId, { displayName: "Claude Auto" }),
  provider(homeId, home ? { usageLimits: home } : {}),
  provider(workId, {
    auth: { status: "authenticated", email: "work@example.com", label: " ", workspaceId: "ws" },
    ...(work ? { usageLimits: work } : {}),
  }),
];

const stockPayload = (providers: ReadonlyArray<ServerProvider>) => ({
  providers: projectStockAutoPoolProviders(providers, settings, {
    attachSyntheticUsageSources: true,
  }),
  usageLimitSources: buildAutoPoolUsageLimitSources(providers, settings),
});

const presentations = (serverConfig: ReturnType<typeof stockPayload>) =>
  new Map([[EnvironmentId.make("env"), { entry: { target: { label: "Env" } }, serverConfig }]]);

describe("Auto pool usage projection", () => {
  it("lets a stock client show every member once, with no notice for the pool", () => {
    const payload = stockPayload(providersWith(weekly(20), weekly(60, "2026-10-30T11:59:00.000Z")));
    const { providers, usageLimitSources } = payload;

    expect(usageLimitSources).toEqual([
      {
        id: "auto-pool:claude_auto",
        kind: "cliproxy",
        label: "Claude Auto",
        origin: "auto-pool://claude_auto",
        checkedAt: "2026-10-30T11:59:00.000Z",
        accounts: [
          {
            id: workId,
            driver: claude,
            email: "work@example.com",
            workspaceId: "ws",
            usageLimits: weekly(20),
          },
          { id: homeId, driver: claude, usageLimits: weekly(60, "2026-10-30T11:59:00.000Z") },
        ],
      },
    ]);
    expect(providers.map(({ instanceId }) => instanceId)).toEqual([poolId]);
    expect(providers[0]?.auth.endpoint).toBe(autoPoolUsageOrigin(poolId));
    expect(providers[0]?.usageLimits).toEqual({
      checkedAt: "2026-10-30T11:59:00.000Z",
      windows: [],
      unavailable: { reason: "unsupported" },
    });

    const accounts = collectLimitAccounts(presentations(payload));
    expect(accounts).toHaveLength(2);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.remainingPercent).toBe(60);
    expect(collectLimitNotices(presentations(payload))).toEqual([]);

    const details = resolveThreadDetailsLimits(poolId, "opus", providers, usageLimitSources, now);
    if (details?.kind !== "pool") throw new Error("Expected pooled limits");
    expect(details.windows.map((window) => window.members.length)).toEqual([2]);

    const report = collectProviderUsageLimits(poolId, providers, usageLimitSources, now, "opus");
    expect(report?.accounts.map(({ id }) => id)).toEqual([
      "auto-pool:claude_auto:claude_work",
      "auto-pool:claude_auto:claude_home",
    ]);
    expect(report?.notices).toEqual([]);
  });

  it("reports failed members without claiming the pool has no limits", () => {
    const payload = stockPayload(providersWith(probeFailed, probeFailed));
    expect(payload.usageLimitSources[0]?.accounts).toHaveLength(2);
    expect(payload.providers[0]?.usageLimits).toBeUndefined();
    expect(payload.providers[0]?.auth.endpoint).toBeUndefined();
    expect(collectLimitNotices(presentations(payload))).toEqual([
      "Claude Auto · work@example.com: Could not read limits.",
      "Claude Auto · claude_home: Could not read limits.",
    ]);
  });

  it("judges readable limits without the client's translated notices", () => {
    expect(hasReadableUsageLimits(weekly(20))).toBe(true);
    for (const limits of [
      probeFailed,
      { ...weekly(20), needsUsageAccess: true as const },
      { checkedAt, windows: [] },
    ]) {
      expect(hasReadableUsageLimits(limits)).toBe(false);
    }
  });

  it("offers a stock client only resets it can describe", () => {
    const redemption = (resetCredits: ServerProviderResetCredits) => {
      const payload = stockPayload(providersWith({ ...weekly(20), resetCredits }, undefined));
      return {
        credits: payload.usageLimitSources[0]?.accounts[0]?.usageLimits.resetCredits,
        redeem: collectLimitAccounts(presentations(payload))[0]?.redeem?.input,
        report: collectProviderUsageLimits(
          poolId,
          payload.providers,
          payload.usageLimitSources,
          now,
        )?.accounts[0]?.resetCreditInput,
      };
    };
    const untyped = { availableCount: 2, nextExpiresAt: checkedAt, nextCreditId: "next" };
    const input = {
      sourceId: autoPoolUsageSourceId(poolId),
      accountId: workId,
      creditId: "next",
    };
    expect(redemption(untyped)).toEqual({ credits: untyped, redeem: input, report: input });
    expect(
      redemption({
        ...untyped,
        options: [
          { creditId: "next", label: "Fable", description: "Fable only.", availableCount: 2 },
        ],
      }),
    ).toEqual({ credits: { availableCount: 2, nextExpiresAt: checkedAt } });
  });

  it("keeps installed members' readings when another member is not installed", () => {
    const providers = providersWith(weekly(20), weekly(60)).map((entry) =>
      entry.instanceId === workId ? entry : { ...entry, installed: false },
    );
    const { usageLimitSources, providers: visible } = stockPayload(providers);
    expect(usageLimitSources[0]?.accounts.map(({ id }) => id)).toEqual([workId]);
    expect(resolveThreadDetailsLimits(poolId, "opus", visible, usageLimitSources, now)?.kind).toBe(
      "pool",
    );
  });

  it("skips pools that are off, unread, or whose id a configured source owns", () => {
    const providers = providersWith(weekly(20), undefined);
    const off = providers.map((entry) =>
      entry.instanceId === poolId ? { ...entry, enabled: false } : entry,
    );
    const taken: ServerSettings = {
      ...settings,
      usageLimitSources: {
        [autoPoolUsageSourceId(poolId)]: {
          kind: "cliproxy",
          enabled: true,
          url: "http://hub.test",
          managementKey: "",
        },
      },
    };
    expect(buildAutoPoolUsageLimitSources(off, settings)).toEqual([]);
    expect(buildAutoPoolUsageLimitSources(providersWith(undefined, undefined), settings)).toEqual(
      [],
    );
    expect(buildAutoPoolUsageLimitSources(providers, taken)).toEqual([]);
    expect(
      projectStockAutoPoolProviders(providers, taken, { attachSyntheticUsageSources: true })[0]
        ?.usageLimits,
    ).toBeUndefined();
  });

  it("excludes model-scoped Codex windows so exhausted model buckets do not corrupt stock pool totals", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const codexPoolId = ProviderInstanceId.make("codex_auto");
    const codexFirstId = ProviderInstanceId.make("codex_a");
    const codexSecondId = ProviderInstanceId.make("codex_b");
    const resetsAt = "2026-10-25T00:00:00.000Z";
    const codexSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexFirstId]: { driver: codexDriver, enabled: true },
        [codexSecondId]: { driver: codexDriver, enabled: true },
        [codexPoolId]: {
          driver: codexDriver,
          enabled: true,
          config: { autoPoolMemberIds: [codexFirstId, codexSecondId] },
        },
      },
    };
    const codexMember = (
      instanceId: ProviderInstanceId,
      email: string,
      includeExhaustedSpark: boolean,
    ): ServerProvider => ({
      ...provider(instanceId, undefined),
      driver: codexDriver,
      auth: { status: "authenticated", email },
      usageLimits: {
        checkedAt,
        windows: [
          { id: "primary", kind: "session", label: "5-hour limit", usedPercent: 10, resetsAt },
          { id: "secondary", kind: "weekly", label: "Weekly limit", usedPercent: 5, resetsAt },
          ...(includeExhaustedSpark
            ? [
                {
                  id: "codex_spark:secondary",
                  limitId: "codex_spark",
                  model: "gpt-5.3-codex-spark",
                  kind: "weekly" as const,
                  label: "Weekly limit",
                  usedPercent: 100,
                  resetsAt,
                },
              ]
            : []),
        ],
      },
    });
    const providers = [
      { ...provider(codexPoolId, undefined), driver: codexDriver },
      codexMember(codexFirstId, "a@example.com", true),
      codexMember(codexSecondId, "b@example.com", false),
    ];
    const sources = buildAutoPoolUsageLimitSources(providers, codexSettings);
    const visible = projectStockAutoPoolProviders(providers, codexSettings, {
      attachSyntheticUsageSources: true,
    });
    const resolved = resolveThreadDetailsLimits(
      codexPoolId,
      "gpt-6.3-astra",
      visible,
      sources,
      now,
    );
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind !== "pool") throw new Error("Expected pooled limits");
    expect(resolved.windows.find((window) => window.kind === "weekly")?.remainingPercent).toBe(95);
    expect(resolved.windows.find((window) => window.kind === "session")?.remainingPercent).toBe(90);
  });

  it("parses only its own source ids", () => {
    expect(parseAutoPoolUsageSourceId(autoPoolUsageSourceId(poolId))).toBe(poolId);
    for (const id of ["auto-pool:", "auto-pool:not a slug", "hub"]) {
      expect(parseAutoPoolUsageSourceId(UsageLimitSourceId.make(id))).toBeNull();
    }
  });
});
