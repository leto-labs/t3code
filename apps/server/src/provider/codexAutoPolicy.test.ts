import { describe, expect, it } from "vite-plus/test";
import {
  ProviderInstanceId,
  type AutoPoolAccountHint,
  type AutoPoolThreadClass,
  type AutoPoolThreadPreference,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  autoPoolAccountHintFor,
  autoPoolChoose,
  autoPoolChooseWithHints,
  autoPoolEffectiveScore,
  autoPoolRankWithHints,
  autoPoolHeadroom,
  autoPoolMatchModelScope,
  autoPoolResetAt,
  autoPoolSelectionAllowed,
} from "./autoPoolPolicy.ts";
import { codexAutoHeadroom, codexAutoModels } from "./codexAutoPolicy.ts";
import { mergeProviderSnapshot } from "./ProviderRegistry.ts";
import { providerUsageReport } from "./providerUsageReport.ts";
import { CODEX_AUTO_MODEL, CODEX_AUTO_NOW, codexAutoFixture } from "./testUtils/codexAuto.ts";

const selection = { instanceId: ProviderInstanceId.make("codex_auto"), model: CODEX_AUTO_MODEL };

describe("Codex Auto catalog and usage", () => {
  it("defaults to Sol only when every member advertises it", () => {
    const first = codexAutoFixture("first").read();
    const second = codexAutoFixture("second").read();
    const astra = { ...first.models[0]!, slug: "gpt-6.3-astra", isDefault: true };
    const sol = { ...first.models[0]!, slug: "gpt-6.2-sol" };
    const firstMember = { ...first, models: [astra, sol] };

    const models = codexAutoModels([firstMember, { ...second, models: [astra, sol] }]);
    expect(models.map((model) => [model.slug, model.isDefault])).toEqual([
      ["gpt-6.3-astra", undefined],
      ["gpt-6.2-sol", true],
    ]);
    expect(codexAutoModels([firstMember, { ...second, models: [astra] }])).toMatchObject([
      { slug: "gpt-6.3-astra", isDefault: true },
    ]);
  });

  it("advertises the configured intersection even when the standard-tier account is exhausted", () => {
    const fast = codexAutoFixture("fast", CODEX_AUTO_NOW, ["default", "priority", "ultrafast"]);
    const standard = codexAutoFixture("standard");
    standard.set({
      ...standard.read(),
      usageLimits: {
        ...standard.read().usageLimits!,
        windows: standard
          .read()
          .usageLimits!.windows.map((window) => ({ ...window, usedPercent: 100 })),
      },
    });
    const models = codexAutoModels([fast.read(), standard.read()]);
    expect(
      autoPoolSelectionAllowed(models, {
        ...selection,
        options: [{ id: "serviceTier", value: "ultrafast" }],
      }),
    ).toBe(false);
    expect(
      autoPoolSelectionAllowed(models, {
        ...selection,
        options: [
          { id: "serviceTier", value: "priority" },
          { id: "reasoningEffort", value: "high" },
        ],
      }),
    ).toBe(true);
    const before = { ...fast.read(), authoritativeModels: true };
    expect(mergeProviderSnapshot(before, { ...before, models }).models).toEqual(models);
    expect(
      mergeProviderSnapshot(before, { ...before, status: "error", models: [] }).models,
    ).toEqual([]);
  });

  it("rejects unsupported models, unknown or duplicate options, and unverifiable capabilities", () => {
    const member = codexAutoFixture("one");
    const models = codexAutoModels([member.read()]);
    expect(autoPoolSelectionAllowed(models, { ...selection, model: "unknown" })).toBe(false);
    expect(
      autoPoolSelectionAllowed(models, {
        ...selection,
        options: [{ id: "unknown", value: true }],
      }),
    ).toBe(false);
    expect(
      autoPoolSelectionAllowed(models, {
        ...selection,
        options: [
          { id: "serviceTier", value: "default" },
          { id: "serviceTier", value: "default" },
        ],
      }),
    ).toBe(false);
    expect(codexAutoModels([member.read(), { ...member.read(), models: [] }])).toEqual([]);
  });

  it("limits members without a tier selector to explicit Standard and excludes unknown capabilities", () => {
    const fast = codexAutoFixture("fast", CODEX_AUTO_NOW, ["default", "ultrafast"]).read();
    const standard = {
      ...fast,
      models: fast.models.map((model) => ({
        ...model,
        capabilities: {
          ...model.capabilities!,
          optionDescriptors: model.capabilities!.optionDescriptors!.filter(
            (option) => option.id !== "serviceTier",
          ),
        },
      })),
    };
    const models = codexAutoModels([fast, standard]);
    expect(
      autoPoolSelectionAllowed(models, {
        ...selection,
        options: [{ id: "serviceTier", value: "default" }],
      }),
    ).toBe(true);
    expect(
      autoPoolSelectionAllowed(models, {
        ...selection,
        options: [{ id: "serviceTier", value: "ultrafast" }],
      }),
    ).toBe(false);
    expect(
      codexAutoModels([
        { ...fast, models: fast.models.map((model) => ({ ...model, capabilities: {} })) },
      ]),
    ).toEqual([]);
  });

  it("uses every applicable cached quota window, whatever its age or paid-credit state", () => {
    const provider = codexAutoFixture("one").read();
    const now = Date.parse(CODEX_AUTO_NOW);
    expect(
      codexAutoHeadroom(
        {
          ...provider,
          usageLimits: {
            ...provider.usageLimits!,
            windows: provider.usageLimits!.windows.filter((window) => window.kind === "weekly"),
          },
        },
        selection,
        now,
      ),
    ).toBeDefined();
    expect(codexAutoHeadroom(provider, selection, now)).toBeDefined();
    for (const id of ["primary", "secondary"])
      expect(
        codexAutoHeadroom(
          {
            ...provider,
            usageLimits: {
              ...provider.usageLimits!,
              windows: provider.usageLimits!.windows.map((window) => ({
                ...window,
                usedPercent: window.id === id ? 100 : 0,
              })),
            },
          },
          selection,
          now,
        ),
      ).toBeUndefined();
    expect(
      codexAutoHeadroom(
        { ...provider, usageLimits: { ...provider.usageLimits!, paidCreditsAvailable: true } },
        selection,
        now,
      ),
    ).toBeDefined();
    const {
      paidCreditsAvailable: _credits,
      paidCreditsCheckedAt: _creditsCheckedAt,
      ...withoutCredits
    } = provider.usageLimits!;
    expect(
      codexAutoHeadroom({ ...provider, usageLimits: withoutCredits }, selection, now),
    ).toBeDefined();
    expect(codexAutoHeadroom(provider, selection, now + 61_000)).toBeDefined();
    const spentSession = {
      ...provider,
      usageLimits: {
        ...provider.usageLimits!,
        windows: provider.usageLimits!.windows.map((window) =>
          window.id === "primary" ? { ...window, usedPercent: 100 } : window,
        ),
      },
    };
    expect(codexAutoHeadroom(spentSession, selection, now)).toBeUndefined();
    expect(codexAutoHeadroom(spentSession, selection, now + 3_600_001)).toBeDefined();
    expect(
      codexAutoHeadroom(
        {
          ...provider,
          usageLimits: {
            ...provider.usageLimits!,
            windows: [
              ...provider.usageLimits!.windows,
              {
                id: "model:primary",
                limitId: "model",
                model: selection.model,
                kind: "session",
                label: "Model",
                usedPercent: 100,
              },
            ],
          },
        },
        selection,
        now,
      ),
    ).toBeUndefined();
  });

  it("waits for all exhausted windows and reports unknown reset times honestly", () => {
    const provider = codexAutoFixture("one").read();
    const exhausted = {
      ...provider,
      usageLimits: {
        ...provider.usageLimits!,
        windows: provider.usageLimits!.windows.map((window) => ({ ...window, usedPercent: 100 })),
      },
    };
    expect(autoPoolResetAt(exhausted, selection.model, Date.parse(CODEX_AUTO_NOW))).toBe(
      "2026-10-18T12:00:00.000Z",
    );
    expect(
      autoPoolResetAt(
        {
          ...exhausted,
          usageLimits: {
            ...exhausted.usageLimits,
            windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
          },
        },
        selection.model,
        Date.parse(CODEX_AUTO_NOW),
      ),
    ).toBeNull();
  });

  it("reports freshness and probe failure without returning identity credentials", () => {
    const provider = codexAutoFixture("one").read();
    const report = providerUsageReport(
      [
        {
          ...provider,
          usageLimits: {
            ...provider.usageLimits!,
            credentialFingerprint: "private-fingerprint",
            lastAttemptFailed: true,
            lastAttemptAt: "2026-10-17T12:02:00.000Z",
          },
        },
      ],
      "2026-10-17T12:02:01.000Z",
    );
    expect(report.instances[0]).toMatchObject({
      status: "probeFailed",
      stale: false,
      checkedAt: CODEX_AUTO_NOW,
      windows: [
        expect.objectContaining({ remainingPercent: 90 }),
        expect.objectContaining({ remainingPercent: 80 }),
      ],
    });
    expect(JSON.stringify(report)).not.toContain("private-fingerprint");
    expect(JSON.stringify(report)).not.toContain("example.test");
    expect(
      providerUsageReport([{ ...provider, status: "error" }], CODEX_AUTO_NOW).instances[0]!.status,
    ).toBe("probeFailed");
    expect(
      codexAutoHeadroom({ ...provider, status: "error" }, selection, Date.parse(CODEX_AUTO_NOW)),
    ).toBeUndefined();
  });
});

const HOUR = 3_600_000;
const iso = (offset: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse(CODEX_AUTO_NOW) + offset));

/** An account whose weekly windows have `used` percent spent; `inHours` omitted means no reset. */
function account(
  id: string,
  weekly: ReadonlyArray<{ used: number; inHours?: number; model?: string }>,
): ServerProvider {
  const provider = codexAutoFixture(id).read();
  return {
    ...provider,
    usageLimits: {
      ...provider.usageLimits!,
      windows: [
        provider.usageLimits!.windows[0]!,
        ...weekly.map((window, index) => ({
          id: window.model ? `model:${index}` : `weekly:${index}`,
          kind: "weekly" as const,
          label: "Weekly",
          usedPercent: window.used,
          ...(window.model ? { limitId: "model", model: window.model } : {}),
          ...(window.inHours === undefined ? {} : { resetsAt: iso(window.inHours * HOUR) }),
        })),
      ],
    },
  };
}

describe("Auto pool order", () => {
  const candidate = (provider: ServerProvider, running = 0) => ({
    id: provider.instanceId,
    headroom: autoPoolHeadroom(provider, CODEX_AUTO_MODEL, Date.parse(CODEX_AUTO_NOW))!,
    running,
  });
  it.each([
    {
      name: "spends the allowance that resets first, however small",
      accounts: [
        candidate(account("late", [{ used: 2, inHours: 144 }])),
        candidate(account("soon", [{ used: 92, inHours: 32 }])),
      ],
      expected: "soon",
    },
    {
      name: "binds on a model-specific weekly window",
      accounts: [
        candidate(account("general", [{ used: 50, inHours: 96 }])),
        candidate(
          account("model", [
            { used: 10, inHours: 144 },
            { used: 90, inHours: 48, model: CODEX_AUTO_MODEL },
          ]),
        ),
      ],
      expected: "model",
    },
    {
      name: "breaks equal resets by fewer running turns",
      accounts: [
        candidate(account("busy", [{ used: 10, inHours: 32 }]), 2),
        candidate(account("idle", [{ used: 60, inHours: 32 }]), 1),
      ],
      expected: "idle",
    },
    {
      name: "spills past an account at the running-turn cap",
      accounts: [
        candidate(account("soon", [{ used: 50, inHours: 32 }]), 3),
        candidate(account("late", [{ used: 50, inHours: 144 }]), 0),
      ],
      expected: "late",
    },
    {
      name: "uses the earliest reset when every account is at the cap",
      accounts: [
        candidate(account("late", [{ used: 50, inHours: 144 }]), 3),
        candidate(account("soon", [{ used: 50, inHours: 32 }]), 4),
      ],
      expected: "soon",
    },
    {
      name: "falls back to remaining percent without reset data",
      accounts: [
        candidate(account("low", [{ used: 70 }])),
        candidate(account("high", [{ used: 30 }])),
      ],
      expected: "high",
    },
    {
      name: "prefers a known reset over an unknown one",
      accounts: [
        candidate(account("unknown", [{ used: 0 }])),
        candidate(account("known", [{ used: 80, inHours: 100 }])),
      ],
      expected: "known",
    },
    {
      name: "starts a new thread above the floor, past an earlier reset below it",
      accounts: [
        candidate(account("soon", [{ used: 96, inHours: 32 }])),
        candidate(account("late", [{ used: 40, inHours: 144 }])),
      ],
      expected: "late",
    },
    {
      name: "starts a new thread below the floor only when every account is",
      accounts: [
        candidate(account("late", [{ used: 96, inHours: 144 }])),
        candidate(account("soon", [{ used: 97, inHours: 32 }])),
      ],
      expected: "soon",
    },
    {
      name: "keeps a thread on its account above the floor",
      accounts: [
        candidate(account("current", [{ used: 90, inHours: 144 }])),
        candidate(account("soon", [{ used: 10, inHours: 32 }])),
      ],
      current: "current",
      expected: "current",
    },
    {
      name: "moves a thread off an account below the floor",
      accounts: [
        candidate(account("current", [{ used: 96, inHours: 32 }])),
        candidate(account("other", [{ used: 40, inHours: 144 }])),
      ],
      current: "current",
      expected: "other",
    },
    {
      name: "stays below the floor when no other account is above it",
      accounts: [
        candidate(account("current", [{ used: 96, inHours: 144 }])),
        candidate(account("other", [{ used: 97, inHours: 32 }])),
      ],
      current: "current",
      expected: "current",
    },
  ])("$name", ({ accounts, current, expected }) => {
    const order = accounts.map((entry, index) => ({ ...entry, order: index }));
    expect(
      autoPoolChoose(order, {
        current: order.find((entry) => entry.id === current),
        maxRunningTurns: 3,
      })?.id,
    ).toBe(expected);
  });

  it("pools usage for agents while members stay out of the top-level list", () => {
    const direct = codexAutoFixture("codex").read();
    const { usageLimits: _none, ...auto } = codexAutoFixture("codex_auto").read();
    const spent = account("spent", [{ used: 100, inHours: 2 }]);
    const open = account("open", [{ used: 40, inHours: 120 }]);
    const pools = [
      {
        instanceId: auto.instanceId,
        memberIds: [spent.instanceId, open.instanceId],
        maxRunningTurns: 3,
      },
    ];
    const report = providerUsageReport([direct, auto, spent, open], CODEX_AUTO_NOW, {
      pools,
      runningTurns: (key) => (key === "open:open@example.test" ? 2 : 0),
    });
    expect(report.instances.map((entry) => entry.instanceId)).toEqual(["codex", "codex_auto"]);
    const pooled = report.instances[1]!;
    expect(pooled).toMatchObject({ status: "available", stale: false });
    expect(pooled.windows).toEqual([
      expect.objectContaining({ kind: "session", remainingPercent: 90 }),
      expect.objectContaining({ kind: "weekly", remainingPercent: 60, resetsAt: iso(2 * HOUR) }),
    ]);
    expect(pooled.members).toEqual([
      expect.objectContaining({
        instanceId: "spent",
        runningTurns: 0,
        note: expect.stringMatching(/^Not used/),
      }),
      expect.objectContaining({
        instanceId: "open",
        runningTurns: 2,
        note: expect.stringMatching(/^First choice for new threads; weekly window 60% left/),
      }),
    ]);
    const low = account("low", [{ used: 97, inHours: 1 }]);
    const floored = providerUsageReport([auto, low, open], CODEX_AUTO_NOW, {
      pools: [{ ...pools[0]!, memberIds: [low.instanceId, open.instanceId] }],
    });
    expect(floored.instances[0]!.members).toEqual([
      expect.objectContaining({
        instanceId: "low",
        note: expect.stringMatching(/^Choice 2 for new threads; .*below 5%/),
      }),
      expect.objectContaining({
        instanceId: "open",
        note: expect.stringMatching(/^First choice for new threads/),
      }),
    ]);
    const exhausted = providerUsageReport([auto, spent], CODEX_AUTO_NOW, {
      pools: [{ ...pools[0]!, memberIds: [spent.instanceId] }],
    });
    expect(exhausted.instances[0]).toMatchObject({
      status: "unavailable",
      windows: expect.arrayContaining([
        expect.objectContaining({ kind: "weekly", remainingPercent: 0, resetsAt: iso(2 * HOUR) }),
      ]),
    });
  });
});

describe("Auto Pool hint ranking", () => {
  const preferred = ProviderInstanceId.make("preferred");
  const native = ProviderInstanceId.make("native");
  const candidate = (
    memberId: ProviderInstanceId,
    remaining: number,
    resetsAt: number,
    running = 0,
  ) => ({
    memberId,
    running,
    order: 0,
    headroom: { remaining, binding: { kind: "weekly" as const, remaining, resetsAt } },
  });
  const a = candidate(native, 25, 3);
  const b = candidate(preferred, 80, 9);
  const opts = (
    hintA: AutoPoolAccountHint,
    hintB: AutoPoolAccountHint,
    threadClass: AutoPoolThreadClass = "long_lived",
    threadPreference?: AutoPoolThreadPreference,
  ) => ({
    maxRunningTurns: 1,
    threadClass,
    threadPreference,
    poolHints: { accounts: { [native]: hintA, [preferred]: hintB } },
  });

  it.each([
    ["  FABLE  ", ["fable"], "fable"],
    ["claude-fable-5-2", ["fable"], "fable"],
    ["anthropic/claude-opus-5-5", ["opus"], "opus"],
    ["anthropic/opus-5-5", ["opus"], "opus"],
    ["claude-sonnet-4.5", ["sonnet-4"], undefined],
    ["unfabled", ["fable"], undefined],
    ["unfabled-fable-5", ["fable"], "fable"],
    ["claude-opus-5-5", ["opus", "opus-5"], "opus-5"],
    ["claude-opus-fabl", ["opus", "fabl"], "fabl"],
    ["claude-opus-fabl", ["fabl", "opus"], "fabl"],
    [" ", ["opus"], undefined],
    [undefined, ["opus"], undefined],
  ] as const)("matches model %s against %j", (model, scopes, expected) => {
    const byModelScope = Object.fromEntries(scopes.map((scope) => [scope, {}]));
    expect(autoPoolMatchModelScope({ accounts: {}, byModelScope }, model)).toBe(expected);
  });

  it("merges scoped hints while retaining pool-wide safety flags", () => {
    const base = {
      quarantined: true,
      drain: true,
      floorPercent: 6,
      score: 1,
      classScores: { ephemeral: 2, long_lived: 3 },
      reason: "pool",
    };
    const poolHints = {
      accounts: { [native]: base, [preferred]: { drain: false } },
      byModelScope: {
        fast: {
          [native]: {
            quarantined: false,
            drain: false,
            floorPercent: 8,
            score: 4,
            reason: "scope",
          },
          [preferred]: { drain: true },
        },
        balanced: { [native]: { classScores: { long_lived: 5 } } },
        mixed: { [native]: { score: 4, classScores: { ephemeral: 9 } } },
      },
    };
    expect(autoPoolAccountHintFor(poolHints, native, "fast")).toEqual({
      quarantined: true,
      drain: true,
      floorPercent: 8,
      score: 4,
      reason: "scope",
    });
    expect(autoPoolAccountHintFor(poolHints, native, "balanced")).toEqual({
      ...base,
      classScores: { ephemeral: 2, long_lived: 5 },
    });
    const mixed = autoPoolAccountHintFor(poolHints, native, "mixed");
    expect(mixed).toEqual({
      ...base,
      score: 4,
      classScores: { ephemeral: 9 },
    });
    expect(autoPoolEffectiveScore(mixed, "ephemeral")).toBe(9);
    expect(autoPoolEffectiveScore(mixed, "long_lived")).toBe(4);
    expect(autoPoolAccountHintFor(poolHints, native, "other")).toBe(base);
    expect(autoPoolAccountHintFor(poolHints, preferred, "fast")).toEqual({ drain: true });
    expect(autoPoolAccountHintFor(poolHints, preferred, "other")).toEqual({ drain: false });
  });

  it.each([{ quarantined: true }, { floorPercent: 26 }])(
    "moves a sticky thread only when its model matches %j",
    (hint) => {
      const input = {
        ...opts({}, {}),
        current: a,
        poolHints: { accounts: {}, byModelScope: { fast: { [native]: hint } } },
      };
      expect(autoPoolChooseWithHints([a, b], { ...input, model: "test-fast-v1" })).toBe(b);
      expect(autoPoolChooseWithHints([a, b], { ...input, model: "test-standard-v1" })).toBe(a);
    },
  );

  it("uses higher scores with a neutral zero, class overrides, and native tie-breaking", () => {
    expect(autoPoolRankWithHints([a, b], opts({}, { score: 0 }))).toEqual([a, b]);
    expect(autoPoolRankWithHints([a, b], opts({ score: -4 }, {}))).toEqual([b, a]);
    expect(
      autoPoolRankWithHints([a, b], opts({}, { score: 2, classScores: { long_lived: -1 } })),
    ).toEqual([a, b]);
    expect(
      autoPoolRankWithHints(
        [a, b],
        opts({}, { score: 2, classScores: { long_lived: -1 } }, "ephemeral"),
      ),
    ).toEqual([b, a]);
    expect(
      autoPoolRankWithHints(
        [a, b],
        opts({ score: 2 }, { score: -1, classScores: { ephemeral: 3 } }, "ephemeral"),
      ),
    ).toEqual([b, a]);
  });

  it("keeps eligible accounts ahead of soft-excluded fallbacks and sorts eligible by cap, preference, and score", () => {
    const fullB = { ...b, running: 1 };
    const drained = { drain: true };
    expect(autoPoolRankWithHints([a, fullB], opts(drained, { score: 10 }))).toEqual([fullB, a]);
    expect(autoPoolRankWithHints([a, b], opts(drained, { score: -10 }))).toEqual([b, a]);
    expect(autoPoolRankWithHints([a, b], opts({ floorPercent: 26, score: 10 }, {}))).toEqual([
      b,
      a,
    ]);
    expect(
      autoPoolRankWithHints(
        [a, b],
        opts({ score: 5 }, {}, "long_lived", { preferredAccountId: preferred }),
      ),
    ).toEqual([b, a]);
    expect(
      autoPoolRankWithHints(
        [a, b],
        opts(drained, drained, "long_lived", { preferredAccountId: preferred }),
      ),
    ).toEqual([a, b]);
    expect(
      autoPoolRankWithHints(
        [a, b],
        opts(drained, {}, "long_lived", {
          preferredAccountId: preferred,
          avoidAccountIds: [preferred],
        }),
      ),
    ).toEqual([a, b]);
    expect(
      autoPoolRankWithHints([a, b], { maxRunningTurns: 1, threadClass: "long_lived" }),
    ).toEqual([a, b]);
  });

  it("falls back to native ranking when every account is soft-excluded and keeps a warm sticky account", () => {
    const bothDrained = opts({ drain: true }, { drain: true, score: 5 });
    const bothBelow = opts({ floorPercent: 50 }, { floorPercent: 90, score: 5 });
    const bothAvoided = opts({}, { score: 5 }, "long_lived", {
      avoidAccountIds: [native, preferred],
    });
    for (const hints of [bothDrained, bothBelow, bothAvoided]) {
      expect(autoPoolChooseWithHints([a, b], hints)).toBe(a);
      expect(autoPoolChooseWithHints([a, b], { ...hints, current: a })).toBe(a);
      expect(autoPoolChooseWithHints([a, b], { ...hints, current: b })).toBe(b);
    }
    const switchHints = opts({ drain: true, floorPercent: 25 }, { score: 5 }, "long_lived", {
      preferredAccountId: preferred,
      avoidAccountIds: [native],
    });
    expect(autoPoolChooseWithHints([a, b], { ...switchHints, current: a })).toBe(a);
    const low = candidate(native, 24, 3);
    expect(autoPoolChooseWithHints([low, b], { ...switchHints, current: low })).toBe(b);
  });

  it("sidelines quarantined seats, evicts sticky threads, and ranks non-quarantined fallbacks ahead of quarantined", () => {
    const quarantinedA = opts({ quarantined: true, score: 100 }, { score: -10 });
    expect(autoPoolRankWithHints([a, b], quarantinedA)).toEqual([b, a]);
    expect(autoPoolChooseWithHints([a, b], quarantinedA)).toBe(b);
    expect(autoPoolChooseWithHints([a, b], { ...quarantinedA, current: a })).toBe(b);

    // Non-quarantined soft-excluded (draining) seats strictly beat quarantined seats in fallback,
    // and sticky threads on a quarantined seat evict to a draining healthy seat.
    const quarantinedVsDrain = opts(
      { quarantined: true, score: 100 },
      { drain: true, score: -100 },
    );
    expect(autoPoolRankWithHints([a, b], quarantinedVsDrain)).toEqual([b, a]);
    expect(autoPoolChooseWithHints([a, b], quarantinedVsDrain)).toBe(b);
    expect(autoPoolChooseWithHints([a, b], { ...quarantinedVsDrain, current: a })).toBe(b);

    // When every seat is quarantined, new threads pick highest score (respecting cap) without deadlock.
    const allQuarantined = opts({ quarantined: true, score: 1 }, { quarantined: true, score: 5 });
    expect(autoPoolRankWithHints([a, b], allQuarantined)).toEqual([b, a]);
    expect(autoPoolChooseWithHints([a, b], allQuarantined)).toBe(b);
    expect(autoPoolChooseWithHints([a, b], { ...allQuarantined, current: a })).toBe(a);
    const fullB = { ...b, running: 1 };
    expect(autoPoolRankWithHints([a, fullB], allQuarantined)).toEqual([a, fullB]);
  });

  it("allows an explicit canary probe thread to target a quarantined seat while respecting avoid and cap", () => {
    const probePref: AutoPoolThreadPreference = {
      preferredAccountId: native,
      allowQuarantinedProbe: true,
    };
    const probeHints = opts(
      { quarantined: true, drain: true, floorPercent: 95 },
      { score: 10 },
      "ephemeral",
      probePref,
    );
    expect(autoPoolRankWithHints([a, b], probeHints)).toEqual([a, b]);
    expect(autoPoolChooseWithHints([a, b], probeHints)).toBe(a);
    expect(autoPoolChooseWithHints([a, b], { ...probeHints, current: a })).toBe(a);
    // Reused probe thread switches from healthy seat onto the target quarantined seat.
    expect(autoPoolChooseWithHints([a, b], { ...probeHints, current: b })).toBe(a);

    // Avoid still wins over allowQuarantinedProbe.
    const avoidedProbe = opts({ quarantined: true }, {}, "ephemeral", {
      preferredAccountId: native,
      avoidAccountIds: [native],
      allowQuarantinedProbe: true,
    });
    expect(autoPoolChooseWithHints([a, b], avoidedProbe)).toBe(b);

    // Concurrency cap is still respected for probes even when alternatives are draining
    // or when the probe thread was previously sticky on the target seat.
    const fullA = { ...a, running: 1 };
    expect(autoPoolChooseWithHints([fullA, b], probeHints)).toBe(b);
    expect(autoPoolChooseWithHints([fullA, b], { ...probeHints, current: b })).toBe(b);
    const fullQuarantinedVsDraining = opts(
      { quarantined: true, drain: true },
      { drain: true },
      "ephemeral",
      probePref,
    );
    expect(autoPoolRankWithHints([fullA, b], fullQuarantinedVsDraining)).toEqual([b, fullA]);
    expect(autoPoolChooseWithHints([fullA, b], fullQuarantinedVsDraining)).toBe(b);
    expect(
      autoPoolChooseWithHints([fullA, b], { ...fullQuarantinedVsDraining, current: fullA }),
    ).toBe(b);
  });

  it("surfaces quarantined status in providerUsageReport member notes including unranked seats", () => {
    const { usageLimits: _none, ...auto } = codexAutoFixture("codex_auto").read();
    const degraded = account("degraded", [{ used: 20, inHours: 24 }]);
    const exhausted = account("exhausted", [{ used: 100, inHours: 24 }]);
    const { usageLimits: _missing, ...noUsage } = codexAutoFixture("no_usage").read();
    const disabled = { ...account("disabled", [{ used: 20, inHours: 24 }]), enabled: false };
    const healthy = account("healthy", [{ used: 20, inHours: 72 }]);
    const report = providerUsageReport(
      [auto, degraded, exhausted, noUsage, disabled, healthy],
      CODEX_AUTO_NOW,
      {
        pools: [
          {
            instanceId: auto.instanceId,
            memberIds: [
              degraded.instanceId,
              exhausted.instanceId,
              noUsage.instanceId,
              disabled.instanceId,
              healthy.instanceId,
            ],
            maxRunningTurns: 3,
          },
        ],
        activeHints: {
          [auto.instanceId]: {
            accounts: {
              [degraded.instanceId]: { quarantined: true, drain: true, reason: "anomaly" },
              [exhausted.instanceId]: { quarantined: true },
              [noUsage.instanceId]: { quarantined: true },
              [disabled.instanceId]: { quarantined: true },
            },
          },
        },
      },
    );
    expect(report.instances[0]!.members).toEqual([
      expect.objectContaining({
        instanceId: "degraded",
        note: expect.stringContaining("quarantined (routing sidelined)"),
      }),
      expect.objectContaining({
        instanceId: "exhausted",
        note: expect.stringContaining("quarantined (routing sidelined)"),
      }),
      expect.objectContaining({
        instanceId: "no_usage",
        note: expect.stringContaining("quarantined (routing sidelined)"),
      }),
      expect.objectContaining({
        instanceId: "disabled",
        note: expect.stringContaining("quarantined (routing sidelined)"),
      }),
      expect.objectContaining({
        instanceId: "healthy",
        note: expect.stringMatching(/^First choice for new threads/),
      }),
    ]);
  });
});
