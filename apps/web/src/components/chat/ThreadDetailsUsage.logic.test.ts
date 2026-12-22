import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import { poolSources, resolveThreadDetailsLimits } from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });

  it("pools an Auto pool's member accounts from the environment's settings", () => {
    const poolId = ProviderInstanceId.make("claude_auto");
    const workId = ProviderInstanceId.make("claude_work");
    const homeId = ProviderInstanceId.make("claude_home");
    const native = (id: ProviderInstanceId, usageLimits?: ServerProviderUsageLimits) => {
      const { usageLimits: _usageLimits, ...rest } = claudeInstance(unsupported);
      return {
        ...rest,
        instanceId: id,
        displayName: "Claude",
        auth: {
          status: "authenticated" as const,
          ...(id === workId ? { email: "work@example.com" } : {}),
        },
        ...(usageLimits ? { usageLimits } : {}),
      };
    };
    const resolve = (
      work: ServerProviderUsageLimits | undefined,
      home: ServerProviderUsageLimits | undefined,
      enabled = true,
      uninstalled: readonly ProviderInstanceId[] = [],
    ) =>
      resolveThreadDetailsLimits(
        poolId,
        "opus",
        [
          native(poolId),
          native(workId, work),
          native(homeId, home),
          claudeInstance(limitsAt(90)),
        ].map((entry) =>
          uninstalled.includes(entry.instanceId) ? { ...entry, installed: false } : entry,
        ),
        [],
        now,
        {
          [poolId]: { driver: claude, enabled, config: { autoPoolMemberIds: [workId, homeId] } },
        },
      );

    const pooled = resolve(limitsAt(10), limitsAt(30));
    if (pooled?.kind !== "pool") throw new Error("Expected pooled limits");
    expect(pooled.windows).toHaveLength(1);
    expect(pooled.windows[0]?.remainingPercent).toBe(80);
    expect(poolSources(pooled.windows[0]!)).toEqual({ hubs: [], signedIn: true });
    expect(
      pooled.windows[0]?.members.map(({ account }) => account.displayName ?? account.email).sort(),
    ).toEqual(["claude_home", "work@example.com"]);

    const failed: ServerProviderUsageLimits = {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed" },
    };
    expect(resolve(failed, undefined)).toEqual({ kind: "instance", limits: failed });
    const blocked = { checkedAt, windows: [], needsUsageAccess: true as const };
    expect(resolve(blocked, failed)).toEqual({ kind: "usageAccess", instanceIds: [workId] });
    expect(resolve(blocked, blocked)).toEqual({
      kind: "usageAccess",
      instanceIds: [workId, homeId],
    });
    expect(resolve(blocked, limitsAt(30))?.kind).toBe("pool");
    const partial = resolve(limitsAt(10), limitsAt(30), true, [poolId, homeId]);
    if (partial?.kind !== "pool") throw new Error("Expected the installed member's limits");
    expect(partial.windows[0]?.remainingPercent).toBe(90);
    expect(resolve(undefined, undefined)).toBeNull();
    expect(resolve(limitsAt(10), limitsAt(30), false)).toBeNull();
  });

  it("keeps Codex model-scoped buckets separate from general weekly and session pool totals", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const poolId = ProviderInstanceId.make("codex_auto");
    const firstId = ProviderInstanceId.make("codex_a");
    const secondId = ProviderInstanceId.make("codex_b");
    const providerInstances = {
      [firstId]: { driver: codexDriver, enabled: true },
      [secondId]: { driver: codexDriver, enabled: true },
      [poolId]: {
        driver: codexDriver,
        enabled: true,
        config: { autoPoolMemberIds: [firstId, secondId] },
      },
    };
    const codexMember = (
      instanceId: ProviderInstanceId,
      email: string,
      withExhaustedSpark: boolean,
    ): ServerProvider => ({
      ...claudeInstance(limitsAt(0)),
      instanceId,
      driver: codexDriver,
      displayName: "Codex",
      auth: { status: "authenticated", email },
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5-hour limit",
            usedPercent: 10,
            resetsAt: "2026-10-20T05:00:00.000Z",
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly limit",
            usedPercent: 5,
            resetsAt: "2026-10-25T00:00:00.000Z",
          },
          ...(withExhaustedSpark
            ? [
                {
                  id: "codex_spark:secondary",
                  limitId: "codex_spark",
                  model: "gpt-5.3-codex-spark",
                  kind: "weekly" as const,
                  label: "Weekly limit",
                  usedPercent: 100,
                  resetsAt: "2026-10-25T00:00:00.000Z",
                },
              ]
            : []),
        ],
      },
    });
    const { usageLimits: _unused, ...codexPoolBase } = claudeInstance(limitsAt(0));
    const providers: ServerProvider[] = [
      { ...codexPoolBase, instanceId: poolId, driver: codexDriver },
      codexMember(firstId, "a@example.com", true),
      codexMember(secondId, "b@example.com", false),
    ];

    const general = resolveThreadDetailsLimits(
      poolId,
      "gpt-6.3-astra",
      providers,
      [],
      now,
      providerInstances,
    );
    expect(general?.kind).toBe("pool");
    if (general?.kind !== "pool") throw new Error("Expected pooled limits");
    expect(general.windows.find((window) => window.kind === "weekly")?.remainingPercent).toBe(95);
    expect(general.windows.find((window) => window.kind === "session")?.remainingPercent).toBe(90);

    const spark = resolveThreadDetailsLimits(
      poolId,
      "gpt-5.3-codex-spark",
      providers,
      [],
      now,
      providerInstances,
    );
    expect(spark?.kind).toBe("pool");
    if (spark?.kind !== "pool") throw new Error("Expected pooled limits");
    expect(spark.windows.find((window) => window.id === "weekly")?.remainingPercent).toBe(95);
    expect(
      spark.windows.find((window) => window.id === "weekly:codex_spark")?.remainingPercent,
    ).toBe(0);
    expect(spark.windows.find((window) => window.kind === "session")?.remainingPercent).toBe(90);
  });
});
