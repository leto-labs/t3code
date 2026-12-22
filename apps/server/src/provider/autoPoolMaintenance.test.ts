import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as Effect from "effect/Effect";
import {
  autoPoolInstalledVersion,
  autoPoolUpdateRequiredModels,
  autoPoolVersionAdvisory,
  makeAutoPoolMaintenanceTracker,
  resolveAutoPoolMaintenanceCapabilities,
} from "./autoPoolMaintenance.ts";
import { codexAutoFixture } from "./testUtils/codexAuto.ts";

const DRIVER = ProviderDriverKind.make("codex");
type Advisory = NonNullable<ServerProvider["versionAdvisory"]>;

const snapshot = (overrides: Partial<ServerProvider>): ServerProvider => ({
  ...codexAutoFixture("member").read(),
  ...overrides,
});
const advisory = (status: Advisory["status"], overrides: Partial<Advisory> = {}): Advisory => ({
  status,
  currentVersion: "2.1.351",
  latestVersion: "2.1.355",
  updateCommand: "codex update",
  canUpdate: true,
  canInstallVersion: true,
  checkedAt: null,
  message: null,
  ...overrides,
});
const updatable = (executable = "/opt/a/npm", lockKey = "npm-global:/opt/a") =>
  makeProviderMaintenanceCapabilities({
    provider: DRIVER,
    packageName: "@openai/codex",
    updateExecutable: executable,
    updateArgs: ["install", "-g", "@openai/codex@latest"],
    updateLockKey: lockKey,
  });
const manual = (installPath?: string) =>
  makeManualOnlyProviderMaintenanceCapabilities({
    provider: DRIVER,
    packageName: "@openai/codex",
    ...(installPath ? { installPath } : {}),
  });
const member = (capabilities: ProviderMaintenanceCapabilities, seen: unknown[] = []) => {
  const { instance } = codexAutoFixture("member");
  return {
    instance: {
      ...instance,
      snapshot: {
        ...instance.snapshot,
        resolveMaintenance: (options?: { readonly fresh?: boolean }) =>
          Effect.sync(() => {
            seen.push(options);
            return capabilities;
          }),
      },
    },
  };
};

describe("autoPoolInstalledVersion", () => {
  it.each([
    [["2.1.355", "2.1.351"], "2.1.351"],
    [["2.1.10", "2.1.9"], "2.1.9"],
    [["1.0.0", "1.0.0-beta.2"], "1.0.0-beta.2"],
    [[" 2.1.351 ", "", null], "2.1.351"],
    [[null, " "], null],
    [[], null],
  ])("reports the lowest of %j", (versions, expected) => {
    expect(autoPoolInstalledVersion(versions.map((version) => snapshot({ version })))).toBe(
      expected,
    );
  });

  it("ignores members without an installed CLI", () => {
    expect(
      autoPoolInstalledVersion([
        snapshot({ version: "1.0.0", installed: false }),
        snapshot({ version: "2.0.0" }),
      ]),
    ).toBe("2.0.0");
  });
});

describe("autoPoolUpdateRequiredModels", () => {
  const model = (slug: string) => ({ slug, name: slug, minVersion: "2.1.355" });

  it("drops models the pool offers and lists each other model once", () => {
    const members = [
      snapshot({ updateRequiredModels: [model("offered"), model("new")] }),
      snapshot({ updateRequiredModels: [model("new"), model("newer")] }),
    ];
    const offered = { slug: "offered", name: "offered", isCustom: false, capabilities: null };
    expect(autoPoolUpdateRequiredModels(members, [offered])).toEqual([
      model("new"),
      model("newer"),
    ]);
    expect(autoPoolUpdateRequiredModels([snapshot({})], [])).toBeUndefined();
  });
});

describe("autoPoolVersionAdvisory", () => {
  const choose = (advisories: readonly Advisory[], sharedInstallation = true) =>
    autoPoolVersionAdvisory(
      advisories.map((versionAdvisory) => snapshot({ versionAdvisory })),
      { sharedInstallation },
    );

  it("prefers an outdated member, then the lowest version, then an updatable one", () => {
    const current = advisory("current", { currentVersion: "2.1.355" });
    const unknown = advisory("unknown", { currentVersion: null });
    const newer = advisory("behind_latest", { currentVersion: "2.1.353" });
    const manualOldest = advisory("behind_latest", { canUpdate: false });
    const oldest = advisory("behind_latest");
    expect(choose([unknown, current, newer, manualOldest, oldest])).toBe(oldest);
    expect(choose([unknown, current])).toBe(current);
    expect(choose([unknown])).toBe(unknown);
    expect(choose([])).toBeUndefined();
  });

  it("keeps the notice but not the action for separate installations", () => {
    const inactive = { canUpdate: false, canInstallVersion: false, updateCommand: null };
    const behind = advisory("behind_latest", {
      message: "Install the update now or review provider settings.",
    });
    expect(choose([behind], false)).toEqual({
      ...behind,
      ...inactive,
      message:
        "Accounts in this Auto pool use separate CLI installations. Update each installation individually.",
    });
    const current = advisory("current");
    expect(choose([current], false)).toEqual({ ...current, ...inactive, message: null });
  });

  it("ignores members without an installed CLI", () => {
    const missing = snapshot({ installed: false, versionAdvisory: advisory("behind_latest") });
    expect(autoPoolVersionAdvisory([missing], { sharedInstallation: true })).toBeUndefined();
  });
});

describe("resolveAutoPoolMaintenanceCapabilities", () => {
  it.effect("passes the options on and returns the shared installation's capabilities", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const primary = updatable();
      const result = yield* resolveAutoPoolMaintenanceCapabilities(
        DRIVER,
        [member(primary, seen), member(updatable(), seen)],
        { fresh: true },
      );
      expect(result.sharedInstallation).toBe(true);
      expect(result.capabilities).toBe(primary);
      expect(seen).toEqual([{ fresh: true }, { fresh: true }]);
    }),
  );

  it.effect("treats one manual executable as a shared installation", () =>
    Effect.gen(function* () {
      const primary = manual("/opt/codex");
      const result = yield* resolveAutoPoolMaintenanceCapabilities(DRIVER, [
        member(primary),
        member(manual("/opt/codex")),
      ]);
      expect(result).toEqual({ capabilities: primary, sharedInstallation: true });
    }),
  );

  it.effect.each([
    ["lock keys", updatable(), updatable("/opt/a/npm", "npm-global:/opt/b")],
    ["update executables", updatable(), updatable("/opt/b/npm")],
    ["manual executables", manual("/opt/a"), manual("/opt/b")],
    ["update methods", updatable(), manual("/opt/a")],
    ["unknown executables", manual(), manual()],
    [
      "command paths",
      { ...updatable("bun", "bun-global"), commandPath: "/home/a/.bun/bin/codex" },
      { ...updatable("bun", "bun-global"), commandPath: "/home/b/.bun/bin/codex" },
    ],
    [
      "install paths with identical command paths",
      {
        ...updatable("bun", "bun-global"),
        commandPath: "/usr/local/bin/codex",
        installPath: "/opt/a/codex",
      },
      {
        ...updatable("bun", "bun-global"),
        commandPath: "/usr/local/bin/codex",
        installPath: "/opt/b/codex",
      },
    ],
    [
      "BUN_INSTALL environments",
      {
        ...updatable("bun", "bun-global"),
        update: { ...updatable("bun", "bun-global").update!, env: { BUN_INSTALL: "/home/a/.bun" } },
      },
      {
        ...updatable("bun", "bun-global"),
        update: { ...updatable("bun", "bun-global").update!, env: { BUN_INSTALL: "/home/b/.bun" } },
      },
    ],
  ] as const)("offers no update across different %s", ([, left, right]) =>
    Effect.gen(function* () {
      expect(
        yield* resolveAutoPoolMaintenanceCapabilities(DRIVER, [member(left), member(right)]),
      ).toEqual({
        capabilities: { provider: DRIVER, packageName: "@openai/codex", update: null },
        sharedInstallation: false,
      });
    }),
  );

  it.effect("keeps a lone member's capabilities when its executable is unknown", () =>
    Effect.gen(function* () {
      const only = manual();
      expect(yield* resolveAutoPoolMaintenanceCapabilities(DRIVER, [member(only)])).toEqual({
        capabilities: only,
        sharedInstallation: true,
      });
    }),
  );

  it.effect("offers no update without members", () =>
    Effect.gen(function* () {
      expect(yield* resolveAutoPoolMaintenanceCapabilities(DRIVER, [])).toEqual({
        capabilities: { provider: DRIVER, packageName: null, update: null },
        sharedInstallation: false,
      });
    }),
  );
});

describe("makeAutoPoolMaintenanceTracker", () => {
  const setup = Effect.gen(function* () {
    const seen: unknown[] = [];
    const tracker = yield* makeAutoPoolMaintenanceTracker(DRIVER);
    const base = snapshot({ versionAdvisory: advisory("behind_latest") });
    const first = { ...member(updatable(), seen), snapshot: base };
    const second = { ...member(updatable(), seen), snapshot: base };
    yield* tracker.versionStatus([first, second], []);
    expect(seen).toHaveLength(2);
    seen.length = 0;
    return { tracker, seen, base, first, second };
  });

  it.effect("does not resolve members again when only usage, auth or models change", () =>
    Effect.gen(function* () {
      const { tracker, seen, base, first, second } = yield* setup;
      for (const usedPercent of [30, 40, 50]) {
        const ticked = {
          ...base,
          checkedAt: `2026-10-17T12:${usedPercent}:00.000Z`,
          auth: { status: "unknown" as const },
          models: [],
          usageLimits: {
            ...base.usageLimits!,
            windows: base.usageLimits!.windows.map((window) => ({ ...window, usedPercent })),
          },
        };
        const status = yield* tracker.versionStatus([{ ...first, snapshot: ticked }, second], []);
        expect(status.versionAdvisory?.canUpdate).toBe(true);
      }
      yield* tracker.resolveMaintenance([first, second]);
      expect(seen).toEqual([]);
    }),
  );

  it.effect.each<readonly [string, Partial<ServerProvider>]>([
    ["version", { version: "9.9.9" }],
    ["installed state", { installed: false }],
    ["advisory status", { versionAdvisory: advisory("current") }],
    ["advisory command", { versionAdvisory: advisory("behind_latest", { updateCommand: "x" }) }],
    ["advisory action", { versionAdvisory: advisory("behind_latest", { canUpdate: false }) }],
  ])("resolves members once more after a changed %s", ([, change]) =>
    Effect.gen(function* () {
      const { tracker, seen, base, first, second } = yield* setup;
      const changed = [first, { ...second, snapshot: { ...base, ...change } }];
      yield* tracker.versionStatus(changed, []);
      yield* tracker.versionStatus(changed, []);
      expect(seen).toHaveLength(2);
    }),
  );

  it.effect("resolves members again when one is removed or its instance is replaced", () =>
    Effect.gen(function* () {
      const { tracker, seen, base, first, second } = yield* setup;
      yield* tracker.versionStatus([first], []);
      expect(seen).toHaveLength(1);
      yield* tracker.versionStatus([first, second], []);
      expect(seen).toHaveLength(3);
      const moved = { ...member(updatable("/opt/b/npm"), seen), snapshot: base };
      const status = yield* tracker.versionStatus([first, moved], []);
      expect(seen).toHaveLength(5);
      expect(status.versionAdvisory?.canUpdate).toBe(false);
    }),
  );

  it.effect("resolves members again when asked for a fresh answer or invalidated", () =>
    Effect.gen(function* () {
      const { tracker, seen, first, second } = yield* setup;
      const members = [first, second];
      yield* tracker.resolveMaintenance(members, { fresh: true });
      expect(seen).toEqual([{ fresh: true }, { fresh: true }]);
      yield* tracker.resolveMaintenance(members);
      expect(seen).toHaveLength(2);
      yield* tracker.invalidate;
      yield* tracker.versionStatus(members, []);
      expect(seen).toHaveLength(4);
    }),
  );
});
