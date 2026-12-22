import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CodexSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { CodexAppServerClientFactory } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderInstallationGate from "../ProviderInstallationGate.ts";
import { ProviderInstanceLookup } from "../ProviderInstanceLookup.ts";
import { codexAutoFixture } from "../testUtils/codexAuto.ts";
import { makeCodexAutoProvider } from "./CodexAutoProvider.ts";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as PortScanner from "../../preview/PortScanner.ts";

const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

const poolId = ProviderInstanceId.make("codex_auto");
const DRIVER = ProviderDriverKind.make("codex");

const maintenance = (prefix: string) =>
  makeProviderMaintenanceCapabilities({
    provider: DRIVER,
    packageName: "@openai/codex",
    updateExecutable: `${prefix}/npm`,
    updateArgs: ["install", "-g", "@openai/codex@latest"],
    updateLockKey: `npm-global:${prefix}`,
  });

const versioned = (
  snapshot: ServerProvider,
  version: string,
  status: "current" | "behind_latest",
): ServerProvider => ({
  ...snapshot,
  version,
  versionAdvisory: {
    status,
    currentVersion: version,
    latestVersion: "2.1.355",
    updateCommand: "npm install -g @openai/codex@latest",
    canUpdate: true,
    canInstallVersion: true,
    checkedAt: null,
    message: null,
  },
  ...(status === "behind_latest"
    ? { updateRequiredModels: [{ slug: "next", name: "Next", minVersion: "2.1.355" }] }
    : {}),
});

const withoutUpdateRequiredModels = ({ updateRequiredModels: _, ...snapshot }: ServerProvider) =>
  snapshot;

const makeFixture = Effect.fn("CodexAutoProvider.test.fixture")(function* (
  mode: "valid" | "other-home" | "recursive" | "managed" | "empty" = "valid",
  open: CodexAppServerClientFactory["Service"]["open"] = () =>
    Effect.die("This test must never start a provider process."),
  resolveMember?: (input: {
    readonly index: number;
    readonly fresh: boolean;
  }) => ProviderMaintenanceCapabilities,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-provider-" });
  const sharedHome = path.join(baseDir, ".codex");
  yield* fs.makeDirectory(sharedHome);
  const accounts = [
    codexAutoFixture("a", DateTime.formatIso(yield* DateTime.now), [
      "default",
      "priority",
      "ultrafast",
    ]),
    codexAutoFixture("b", DateTime.formatIso(yield* DateTime.now)),
  ];
  const registryChanges = yield* PubSub.unbounded<void>();
  const physicalChanges = yield* PubSub.unbounded<void>();
  const configs: ProviderInstanceConfigMap = Object.fromEntries(
    accounts.map((account, index) => [
      account.instance.instanceId,
      {
        driver: ProviderDriverKind.make("codex"),
        config: {
          homePath:
            mode === "other-home" && index === 1
              ? path.join(baseDir, "different-home")
              : sharedHome,
          shadowHomePath: path.join(baseDir, `auth-${index}`),
          ...(mode === "recursive" && index === 1 ? { autoPoolMemberIds: [poolId] } : {}),
          ...(mode === "managed" && index === 1 ? { setupMode: "managed" } : {}),
        },
      },
    ]),
  );

  const config = yield* decodeCodexSettings({
    autoPoolMemberIds:
      mode === "empty" ? [] : accounts.map((account) => account.instance.instanceId),
  });
  let settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      ...configs,
      [poolId]: { driver: ProviderDriverKind.make("codex"), config },
    } as ProviderInstanceConfigMap,
  };
  const setMembers = (ids: readonly ProviderInstanceId[], enabled = true) => {
    settings = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [poolId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled,
          config: { autoPoolMemberIds: ids },
        },
      },
    };
  };
  const instances = accounts.map((account, index) => ({
    ...account.instance,
    continuationIdentity: {
      driverKind: ProviderDriverKind.make("codex"),
      continuationKey: `codex:home:${sharedHome}`,
    },
    snapshot: {
      ...account.instance.snapshot,
      ...(resolveMember && {
        resolveMaintenance: (options?: { readonly fresh?: boolean }) =>
          Effect.sync(() => resolveMember({ index, fresh: options?.fresh === true })),
      }),
      streamChanges: Stream.fromPubSub(physicalChanges).pipe(Stream.map(() => account.read())),
    },
  }));
  const savedSnapshots = new Map(
    accounts.map((account) => [account.instance.instanceId, account.read()]),
  );
  const setProjectMemberEnabled = (
    projectId: ProjectId,
    id: ProviderInstanceId,
    enabled: boolean | undefined,
  ) => {
    const existing = settings.projectSettingsOverrides[projectId];
    const nextOverrides = { ...existing?.providerInstances };
    if (enabled === undefined) {
      delete nextOverrides[id];
    } else {
      nextOverrides[id] = { enabled };
    }
    settings = {
      ...settings,
      projectSettingsOverrides: {
        ...settings.projectSettingsOverrides,
        [projectId]: { ...existing, providerInstances: nextOverrides },
      },
    };
  };
  const setMemberEnabled = (
    id: ProviderInstanceId,
    enabled: boolean,
    registryEnabled = enabled,
  ) => {
    const existing = settings.providerInstances[id];
    if (existing !== undefined) {
      settings = {
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [id]: { ...existing, enabled },
        },
      };
    }
    const account = accounts.find((candidate) => candidate.instance.instanceId === id);
    const instance = instances.find((candidate) => candidate.instanceId === id);
    if (account !== undefined) {
      account.set(
        registryEnabled
          ? savedSnapshots.get(id)!
          : {
              ...savedSnapshots.get(id)!,
              enabled: false,
              installed: false,
              status: "disabled",
              auth: { status: "unknown" },
              models: [],
            },
      );
    }
    if (instance !== undefined) {
      (instance as { enabled: boolean }).enabled = registryEnabled;
    }
  };
  const provider = yield* makeCodexAutoProvider({
    instanceId: poolId,
    displayName: undefined,
    enabled: true,
    environment: [],
    config,
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, baseDir),
    Effect.provideService(ProviderInstanceLookup, {
      get: (id) => Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      environment: () => Effect.succeed([]),
      changes: Stream.fromPubSub(registryChanges),
      subscribe: PubSub.subscribe(registryChanges).pipe(Effect.map(Stream.fromSubscription)),
    }),
    Effect.provideService(ProviderHost.ProviderHost, {
      paths: {
        baseDir,
        stateDir: baseDir,
        cwd: baseDir,
        attachmentsDir: baseDir,
        providerStatusCacheDir: baseDir,
      },
      settings: {
        get: Effect.sync(() => settings),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
        withSnapshot: (use) => use(settings),
      },
      shouldRunBackgroundWork: () => Effect.succeed(false),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("Unused fixture credentials"),
      compatibility: noCompatibilityPolicy,
    }),
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(baseDir, baseDir),
        ServerSettings.layerTest({ providerInstances: configs }),
        Layer.succeed(CodexAppServerClientFactory, CodexAppServerClientFactory.of({ open })),
        IdAllocator.layer,
        McpProviderSessions.layer,
        PortScanner.layerTest,
      ),
    ),
  );
  return {
    provider,
    accounts,
    registryChanges,
    physicalChanges,
    setMembers,
    setMemberEnabled,
    setProjectMemberEnabled,
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Codex Auto instance", (it) => {
  it.effect("releases native resources with the session while the provider stays alive", () =>
    Effect.gen(function* () {
      let opened = false;
      let closed = false;
      const { provider } = yield* makeFixture("valid", () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            opened = true;
          }),
          () =>
            Effect.sync(() => {
              closed = true;
            }),
        ).pipe(Effect.andThen(Effect.die("Session initialization refused"))),
      );
      const sessionScope = yield* Scope.make();
      const result = yield* provider.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("scope-test-thread"),
          providerSessionId: ProviderSessionId.make("scope-test-session"),
          modelSelection: { instanceId: poolId, model: "gpt-test" },
          runtimePolicy: {
            cwd: "/test-workspace",
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope), Effect.exit);
      yield* Scope.close(sessionScope, Exit.void);
      expect(Exit.isFailure(result)).toBe(true);
      expect(opened).toBe(true);
      expect(closed).toBe(true);
      expect((yield* provider.snapshot.refresh).status).toBe("ready");
    }),
  );

  it.effect(
    "accepts separate authentication overlays and publishes a normal authoritative Codex entry",
    () =>
      Effect.gen(function* () {
        const { provider } = yield* makeFixture();
        const snapshot = yield* provider.snapshot.refresh;
        expect(snapshot).toMatchObject({
          instanceId: poolId,
          driver: "codex",
          displayName: "Codex Auto",
          authoritativeModels: true,
          status: "ready",
        });
        expect(snapshot.models).toHaveLength(1);
        expect(
          snapshot.models[0]!.capabilities?.optionDescriptors?.find(
            (option) => option.id === "serviceTier",
          ),
        ).toMatchObject({ options: [{ id: "default" }, { id: "priority" }] });
        expect(
          (yield* provider.orchestrationAdapter.getCapabilities()).sessions
            .supportsMultipleProviderThreadsPerSession,
        ).toBe(false);
      }),
  );

  it.effect("keeps an empty pool disabled without starting a harness or advertising models", () =>
    Effect.gen(function* () {
      const { provider } = yield* makeFixture("empty");
      const snapshot = yield* provider.snapshot.refresh;
      expect(snapshot).toMatchObject({
        enabled: false,
        authoritativeModels: true,
        models: [],
        supportsTextGeneration: false,
      });
      expect(snapshot.message).toContain("Select Codex subscription accounts");
      expect(yield* provider.snapshot.resolveMaintenance({ fresh: true })).toEqual({
        provider: DRIVER,
        packageName: null,
        update: null,
      });
    }),
  );

  it.effect.each(["other-home", "recursive", "managed"] as const)(
    "rejects %s members without advertising capabilities",
    (mode) =>
      Effect.gen(function* () {
        const { provider } = yield* makeFixture(mode);
        expect(yield* provider.snapshot.refresh).toMatchObject({ status: "error", models: [] });
      }),
  );

  it.effect("uses the current membership through an existing Auto adapter", () =>
    Effect.gen(function* () {
      const { provider, accounts, setMembers } = yield* makeFixture();
      const adapter = provider.orchestrationAdapter;
      const selection = { instanceId: poolId, model: "gpt-test" };
      const projectId = ProjectId.make("pool-member-change");
      const [open, spent] = accounts;
      const snapshot = spent!.read();
      spent!.set({
        ...snapshot,
        usageLimits: {
          ...snapshot.usageLimits!,
          windows: snapshot.usageLimits!.windows.map((window) => ({ ...window, usedPercent: 100 })),
        },
      });
      setMembers([spent!.instance.instanceId]);
      expect(yield* adapter.hasUsageAllowance!(selection, projectId)).toBe(false);
      setMembers([spent!.instance.instanceId, open!.instance.instanceId]);
      expect(yield* adapter.hasUsageAllowance!(selection, projectId)).toBe(true);
      setMembers([open!.instance.instanceId]);
      yield* adapter.validateModelSelection!({
        ...selection,
        options: [{ id: "serviceTier", value: "ultrafast" }],
      });
      setMembers([ProviderInstanceId.make("deleted-account"), open!.instance.instanceId]);
      expect(yield* adapter.hasUsageAllowance!(selection, projectId)).toBe(true);
      setMembers([open!.instance.instanceId], false);
      expect(yield* adapter.hasUsageAllowance!(selection, projectId)).toBe(false);
    }),
  );

  it.effect("rechecks configured membership and narrows capabilities after reconciliation", () =>
    Effect.gen(function* () {
      const { provider, accounts, registryChanges } = yield* makeFixture();
      yield* provider.snapshot.refresh;
      const changed = yield* provider.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.models.length === 0),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      accounts[1]!.set({ ...accounts[1]!.read(), models: [] });
      yield* PubSub.publish(registryChanges, undefined);
      yield* Fiber.join(changed);
    }),
  );

  it.effect(
    "skips disabled members while keeping remaining enabled members ready, and reports error when all members are disabled",
    () =>
      Effect.gen(function* () {
        const { provider, accounts, registryChanges, setMemberEnabled } = yield* makeFixture();
        const projectId = ProjectId.make("disabled-member-project");
        const selection = { instanceId: poolId, model: "gpt-test" };

        const initial = yield* provider.snapshot.refresh;
        expect(initial).toMatchObject({ status: "ready", installed: true });

        // Disable one member while keeping it listed in autoPoolMemberIds.
        const widened = yield* provider.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) =>
              snapshot.status === "ready" &&
              snapshot.installed === true &&
              snapshot.models[0]?.capabilities?.optionDescriptors?.some(
                (option) =>
                  option.id === "serviceTier" &&
                  option.type === "select" &&
                  option.options.some((choice) => choice.id === "ultrafast"),
              ) === true,
          ),
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        setMemberEnabled(accounts[1]!.instance.instanceId, false);
        yield* PubSub.publish(registryChanges, undefined);
        const partial = yield* Fiber.join(widened);
        expect(partial._tag).toBe("Some");
        if (partial._tag === "Some") {
          expect(partial.value).toMatchObject({
            status: "ready",
            installed: true,
            auth: { status: "authenticated", type: "chatgpt" },
            message: "Using 1 selected Codex subscription account.",
          });
        }
        expect(yield* provider.orchestrationAdapter.hasUsageAllowance!(selection, projectId)).toBe(
          true,
        );

        // Disable the last remaining member: must not falsely report installed/ready.
        const allDisabled = yield* provider.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "error" && snapshot.models.length === 0),
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        setMemberEnabled(accounts[0]!.instance.instanceId, false);
        yield* PubSub.publish(registryChanges, undefined);
        const empty = yield* Fiber.join(allDisabled);
        expect(empty._tag).toBe("Some");
        if (empty._tag === "Some") {
          expect(empty.value).toMatchObject({
            status: "error",
            installed: false,
            models: [],
            message: "All selected Codex Auto subscription accounts are disabled.",
          });
        }
        expect(yield* provider.orchestrationAdapter.hasUsageAllowance!(selection, projectId)).toBe(
          false,
        );

        // Re-enable one member and verify live recovery without restart.
        const recovered = yield* provider.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "ready" && snapshot.installed === true),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        setMemberEnabled(accounts[0]!.instance.instanceId, true);
        yield* PubSub.publish(registryChanges, undefined);
        yield* Fiber.join(recovered);
      }),
  );

  it.effect(
    "keeps a globally disabled seat routable for projects that explicitly enable it, while denying other projects",
    () =>
      Effect.gen(function* () {
        const { provider, accounts, setMemberEnabled, setProjectMemberEnabled } =
          yield* makeFixture();
        const enabledProject = ProjectId.make("project-with-override");
        const otherProject = ProjectId.make("project-without-override");
        const selection = { instanceId: poolId, model: "gpt-test" };

        // Exhaust seat A so only seat B has allowance.
        const [spent, projectOnly] = accounts;
        spent!.set({
          ...spent!.read(),
          usageLimits: {
            ...spent!.read().usageLimits!,
            windows: spent!.read().usageLimits!.windows.map((window) => ({
              ...window,
              usedPercent: 100,
            })),
          },
        });
        // Disable seat B globally, but explicitly enable it for enabledProject (so the registry keeps it probed).
        setProjectMemberEnabled(enabledProject, projectOnly!.instance.instanceId, true);
        setMemberEnabled(projectOnly!.instance.instanceId, false, true);

        expect(yield* provider.snapshot.refresh).toMatchObject({
          status: "ready",
          installed: true,
        });
        expect(
          yield* provider.orchestrationAdapter.hasUsageAllowance!(selection, enabledProject),
        ).toBe(true);
        expect(
          yield* provider.orchestrationAdapter.hasUsageAllowance!(selection, otherProject),
        ).toBe(false);
      }),
  );

  it.effect("offers the update of the installation its members share", () =>
    Effect.gen(function* () {
      const resolved: Array<boolean> = [];
      const { provider, accounts, physicalChanges } = yield* makeFixture(
        "valid",
        undefined,
        ({ fresh }) => {
          resolved.push(fresh);
          return maintenance("/opt/shared");
        },
      );
      const [first, second] = accounts;
      first!.set(versioned(first!.read(), "2.1.351", "behind_latest"));
      second!.set(versioned(second!.read(), "2.1.351", "behind_latest"));
      expect(yield* provider.snapshot.refresh).toMatchObject({
        version: "2.1.351",
        versionAdvisory: { status: "behind_latest", canUpdate: true, canInstallVersion: true },
        updateRequiredModels: [{ slug: "next" }],
      });
      // Members publish on every usage tick, so following them must not rerun installer lookups.
      expect(resolved).not.toContain(true);
      expect(yield* provider.snapshot.resolveMaintenance({ fresh: true })).toEqual(
        maintenance("/opt/shared"),
      );
      expect(resolved).toContain(true);

      const updated = yield* provider.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.version === "2.1.355"),
        Stream.take(1),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      for (const account of accounts)
        account.set(versioned(withoutUpdateRequiredModels(account.read()), "2.1.355", "current"));
      yield* PubSub.publish(physicalChanges, undefined);
      const latest = Option.getOrThrow(yield* Fiber.join(updated));
      expect(latest.versionAdvisory?.status).toBe("current");
      expect(latest.updateRequiredModels).toBeUndefined();
    }),
  );

  it.effect("reports the lagging member without an update across separate installations", () =>
    Effect.gen(function* () {
      const { provider, accounts } = yield* makeFixture("valid", undefined, ({ index }) =>
        maintenance(`/opt/${index}`),
      );
      const [first, second] = accounts;
      first!.set(versioned(first!.read(), "2.1.355", "current"));
      second!.set(versioned(second!.read(), "2.1.351", "behind_latest"));
      expect(yield* provider.snapshot.refresh).toMatchObject({
        version: "2.1.351",
        versionAdvisory: {
          status: "behind_latest",
          canUpdate: false,
          canInstallVersion: false,
          updateCommand: null,
          message: expect.stringContaining("separate CLI installations"),
        },
      });
      expect(yield* provider.snapshot.resolveMaintenance()).toEqual({
        provider: DRIVER,
        packageName: "@openai/codex",
        update: null,
      });
    }),
  );

  it.effect("probes its members before an update through the pool is verified", () =>
    Effect.gen(function* () {
      const { provider, accounts } = yield* makeFixture("valid", undefined, () =>
        maintenance("/opt/shared"),
      );
      for (const account of accounts) {
        account.set(versioned(account.read(), "2.1.351", "behind_latest"));
        account.onRefresh((current) => versioned(current, "2.1.355", "current"));
      }
      expect((yield* provider.snapshot.refresh).version).toBe("2.1.351");
      yield* provider.afterUpdate;
      expect(yield* provider.snapshot.refresh).toMatchObject({
        version: "2.1.355",
        versionAdvisory: { status: "current" },
      });
    }),
  );

  it.effect("resolves member installations again only when they can have changed", () =>
    Effect.gen(function* () {
      const resolved: Array<boolean> = [];
      const { provider, accounts } = yield* makeFixture("valid", undefined, ({ fresh }) => {
        resolved.push(fresh);
        return maintenance("/opt/shared");
      });
      for (const account of accounts)
        account.set(versioned(account.read(), "2.1.351", "behind_latest"));
      yield* provider.snapshot.refresh;
      resolved.length = 0;

      const [first] = accounts;
      for (const usedPercent of [30, 40, 50]) {
        const current = first!.read();
        first!.set({
          ...current,
          usageLimits: {
            ...current.usageLimits!,
            windows: current.usageLimits!.windows.map((window) => ({ ...window, usedPercent })),
          },
        });
        yield* provider.snapshot.refresh;
      }
      yield* provider.snapshot.resolveMaintenance();
      expect(resolved).toEqual([]);

      first!.set(versioned(first!.read(), "2.1.353", "behind_latest"));
      yield* provider.snapshot.refresh;
      expect(resolved).toEqual([false, false]);
      yield* provider.snapshot.resolveMaintenance({ fresh: true });
      expect(resolved).toEqual([false, false, true, true]);
      yield* provider.afterUpdate;
      yield* provider.snapshot.refresh;
      expect(resolved).toEqual([false, false, true, true, false, false]);
    }),
  );

  it.effect("holds an update of its installation until a running session closes", () =>
    Effect.gen(function* () {
      const { provider } = yield* makeFixture();
      const adapter = provider.orchestrationAdapter;
      expect(adapter.requiresInstallationWhileRunning).toBe(true);

      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const scope = yield* Scope.make();
      const requestIdleRelease = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      yield* Scope.addFinalizer(scope, Deferred.succeed(closed, undefined));
      // ProviderSessionManager registers a session only for adapters that set this flag.
      yield* gate.execute(
        poolId,
        Effect.void,
        adapter.requiresInstallationWhileRunning
          ? { scope, requestIdleRelease, closed }
          : undefined,
      );
      let updated = false;
      const update = yield* gate
        .update(
          [poolId],
          Effect.sync(() => {
            updated = true;
          }),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(requestIdleRelease);
      expect(updated).toBe(false);
      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(update);
      expect(updated).toBe(true);
    }).pipe(Effect.provide(ProviderInstallationGate.layer)),
  );
});
