import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../../config.ts";
import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  ClaudeSdkFrames as Frames,
  makeFakeClaudeQueryRunner,
} from "../../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import { ProviderInstanceLookup } from "../ProviderInstanceLookup.ts";
import * as ProviderInstallationGate from "../ProviderInstallationGate.ts";
import {
  autoPoolAccountKey,
  autoPoolAuthStatus,
  autoPoolChoose,
  autoPoolHeadroom,
} from "../autoPoolPolicy.ts";
import {
  AutoPoolRoutingHintsStore,
  makeAutoPoolRoutingHintsStore,
} from "../AutoPoolRoutingHintsStore.ts";
import { providerUsageReport } from "../providerUsageReport.ts";
import { codexAutoFixture } from "../testUtils/codexAuto.ts";
import {
  claudeAutoHasUnresolvedSecretHome,
  claudeAutoHeadroom,
  claudeAutoSessionSources,
  makeClaudeAutoAdapter,
  makeClaudeAutoProvider,
  makeClaudeAutoRouter,
} from "./ClaudeAutoProvider.ts";

const poolId = ProviderInstanceId.make("claude_auto");
const DRIVER = ProviderDriverKind.make("claudeAgent");
const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-4-7";
const SONNET = "claude-sonnet-4-6";
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const iso = (offsetHours: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetHours * 3_600_000));
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const window = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  usedPercent: number,
  resetInHours?: number,
): ServerProviderUsageWindow => ({
  id,
  kind,
  label: id,
  usedPercent,
  ...(resetInHours === undefined ? {} : { resetsAt: iso(resetInHours) }),
});

/** A Claude subscription account as its snapshot reports it. */
function claudeMember(id: string, windows: readonly ServerProviderUsageWindow[]) {
  const fixture = codexAutoFixture(id, iso(0));
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: ["low", "high"].map((value) => ({
      id: value,
      label: value,
      isDefault: value === "high",
    })),
  };
  fixture.set({
    ...fixture.read(),
    driver: DRIVER,
    auth: { status: "authenticated", type: "max", email: `${id}@example.test`, workspaceId: id },
    models: [FABLE, OPUS, SONNET].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { optionDescriptors: [effort] },
    })),
    usageLimits: { checkedAt: iso(0), windows: [...windows] },
  });
  return fixture;
}

it.layer(NodeServices.layer)("Claude Auto routing policy", (it) => {
  it("includes the implicit Claude home for the previous default instance", () => {
    const current = ProviderInstanceId.make("current");
    const previous = defaultInstanceIdForDriver(DRIVER);
    const { sourceIds, requireTranscript } = claudeAutoSessionSources([current], {}, previous);
    expect([...sourceIds]).toEqual([current, previous]);
    expect(requireTranscript).toBe(false);
  });

  it("treats a secret-backed CLAUDE_CONFIG_DIR as unresolved only when homePath is empty", () => {
    const secretEnv = [
      {
        name: "CLAUDE_CONFIG_DIR",
        value: { provider: SecretProviderId.make("vault"), reference: "claude/home" },
        sensitive: true,
      },
    ] as const;
    expect(claudeAutoHasUnresolvedSecretHome({ homePath: "" }, secretEnv, [])).toBe(true);
    expect(claudeAutoHasUnresolvedSecretHome({ homePath: "/custom/claude" }, secretEnv, [])).toBe(
      false,
    );
    expect(
      claudeAutoHasUnresolvedSecretHome({ homePath: "" }, secretEnv, [
        { name: "CLAUDE_CONFIG_DIR" },
      ]),
    ).toBe(false);
  });

  it("binds a Fable request to its own weekly window and an Opus request to the account window", () => {
    const provider = claudeMember("alice", [
      window("five_hour", "session", 30, 2),
      window("seven_day", "weekly", 40, 24),
      window("seven_day_fable", "weekly", 90, 96),
      window("monthly_spend", "monthly", 100),
    ]).read();

    const fable = autoPoolHeadroom(provider, FABLE, NOW);
    expect(fable?.binding).toEqual({
      kind: "weekly",
      remaining: 10,
      resetsAt: Date.parse(iso(96)),
    });
    const opus = autoPoolHeadroom(provider, OPUS, NOW);
    // Paid extra usage does not limit the subscription, and the Fable window does not limit Opus.
    expect(opus).toEqual({
      remaining: 60,
      binding: { kind: "weekly", remaining: 60, resetsAt: Date.parse(iso(24)) },
    });
  });

  it("reports Auto as signed in only while a member account is", () => {
    const signedIn = claudeMember("alice", []).read();
    const signedOut = { ...signedIn, auth: { status: "unauthenticated" as const } };
    const unknown = { ...signedIn, auth: { status: "unknown" as const } };
    expect(autoPoolAuthStatus([signedOut, signedIn])).toBe("authenticated");
    expect(autoPoolAuthStatus([signedOut, signedOut])).toBe("unauthenticated");
    expect(autoPoolAuthStatus([signedOut, unknown])).toBe("unknown");
  });

  it("filters on a spent session window without ordering by it", () => {
    const spent = claudeMember("alice", [
      window("five_hour", "session", 100, 1),
      window("seven_day", "weekly", 10, 24),
    ]).read();
    expect(autoPoolHeadroom(spent, OPUS, NOW)).toBeUndefined();

    const busy = claudeMember("busy", [
      window("five_hour", "session", 95, 1),
      window("seven_day", "weekly", 50, 24),
    ]).read();
    expect(autoPoolHeadroom(busy, OPUS, NOW)?.binding.kind).toBe("weekly");
  });

  it("admits a new Claude subscription with a successful probe and no windows observed", () => {
    const account = claudeMember("unused", []).read();
    expect(claudeAutoHeadroom(account, selection, NOW)?.remaining).toBe(100);
  });

  it("routes Fable away from an account whose Fable allowance is spent, but keeps Opus there", () => {
    const alice = claudeMember("alice", [
      window("seven_day", "weekly", 20, 24),
      window("seven_day_fable", "weekly", 100, 24),
    ]).read();
    const bob = claudeMember("bob", [window("seven_day", "weekly", 20, 72)]).read();
    const choose = (model: string) =>
      autoPoolChoose(
        [alice, bob].flatMap((snapshot, order) => {
          const headroom = claudeAutoHeadroom(snapshot, { instanceId: poolId, model }, NOW);
          return headroom === undefined ? [] : [{ snapshot, headroom, running: 0, order }];
        }),
        { maxRunningTurns: 3 },
      )?.snapshot.instanceId;
    expect(choose(FABLE)).toBe("bob");
    expect(choose(OPUS)).toBe("alice");
    expect(
      claudeAutoHeadroom(
        { ...alice, auth: { ...alice.auth, type: "apiKey" } },
        { instanceId: poolId, model: OPUS },
        NOW,
      ),
    ).toBeUndefined();
  });

  it("starts a new thread on an account above the floor before an earlier reset below it", () => {
    const low = claudeMember("low", [window("seven_day", "weekly", 96, 24)]).read();
    const open = claudeMember("open", [window("seven_day", "weekly", 3, 72)]).read();
    const choose = (members: ReadonlyArray<typeof low>) =>
      autoPoolChoose(
        members.flatMap((snapshot, order) => {
          const headroom = claudeAutoHeadroom(snapshot, { instanceId: poolId, model: OPUS }, NOW);
          return headroom === undefined ? [] : [{ snapshot, headroom, running: 0, order }];
        }),
        { maxRunningTurns: 3 },
      )?.snapshot.instanceId;
    expect(choose([low, open])).toBe("open");
    expect(choose([low])).toBe("low");
  });

  it("reports the pool's account and Fable weekly windows as separate rows", () => {
    const members = [
      claudeMember("alice", [
        window("seven_day", "weekly", 80, 24),
        window("seven_day_fable", "weekly", 100, 24),
        window("monthly_spend", "monthly", 50),
      ]).read(),
      claudeMember("bob", [
        window("seven_day", "weekly", 30, 72),
        window("seven_day_fable", "weekly", 40, 72),
      ]).read(),
    ];
    const auto: ServerProvider = { ...members[0]!, instanceId: poolId };
    const report = providerUsageReport([auto, ...members], "2026-11-20T12:17:00.000Z", {
      pools: [
        { instanceId: poolId, memberIds: members.map((m) => m.instanceId), maxRunningTurns: 3 },
      ],
    });
    const [entry] = report.instances;
    expect(report.instances).toHaveLength(1);
    expect(
      entry!.windows.map(({ id, remainingPercent, resetsAt }) => ({
        id,
        remainingPercent,
        resetsAt,
      })),
    ).toEqual([
      { id: "pool:weekly:seven_day", remainingPercent: 70, resetsAt: iso(24) },
      { id: "pool:weekly:seven_day_fable", remainingPercent: 60, resetsAt: iso(24) },
    ]);
    expect(entry!.members?.map((member) => member.instanceId)).toEqual(["alice", "bob"]);
    expect(entry!.members?.map((member) => member.status)).toEqual(["available", "available"]);
  });
});

const SESSION = "5d3c1f0e-0b7a-4c55-9a1e-3f2d6c8b9a10";
const PROJECT = "-workspace";
const cwd = "/workspace";
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd,
});
const selection = { instanceId: poolId, model: SONNET, options: [{ id: "effort", value: "high" }] };

type Turn = "limit" | "pause" | "done";
type Record =
  | { readonly type: "open"; readonly member: string; readonly resume: string | undefined }
  | { readonly type: "offer"; readonly member: string; readonly text: string }
  | { readonly type: "interrupt"; readonly member: string }
  | { readonly type: "close"; readonly member: string };

const promptText = (message: SDKUserMessage) => {
  const content = message.message.content;
  return typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};

const harness = Effect.fn("ClaudeAutoProvider.test.harness")(function* (turns: {
  readonly alice: readonly Turn[];
  readonly bob: readonly Turn[];
  readonly failedProbe?: boolean;
  readonly requireTranscript?: boolean;
  readonly rotateIdentity?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-auto-" });
  const homes = { alice: path.join(root, "alice"), bob: path.join(root, "bob") };
  const transcript = (member: keyof typeof homes) =>
    path.join(homes[member], "projects", PROJECT, `${SESSION}.jsonl`);
  const records: Record[] = [];
  const identityTokens: Array<string | undefined> = [];
  const threadId = ThreadId.make("claude-auto-thread");
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const setIdentity = (token: string) =>
    mcpSessions.set({
      environmentId: EnvironmentId.make("claude-auto-test"),
      threadId,
      providerInstanceId: poolId,
      providerSessionId: token,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: `Bearer mcp-${token}`,
      browserToolsAvailable: true,
      identityAssertion: {
        url: "http://127.0.0.1:43123/api/managed-launches/identity-assertion",
        token,
      },
    });
  if (turns.rotateIdentity) yield* setIdentity("t3id_initial");
  const hints = makeAutoPoolRoutingHintsStore();
  const accounts = {
    // Alice's weekly allowance resets first, so new threads start there.
    alice: claudeMember("alice", [window("seven_day", "weekly", 20, 24)]),
    bob: claudeMember("bob", [window("seven_day", "weekly", 20, 72)]),
  };
  accounts.alice.onRefresh((current) => ({
    ...current,
    usageLimits: turns.failedProbe
      ? { ...current.usageLimits!, lastAttemptFailed: true }
      : { checkedAt: iso(1), windows: [window("seven_day", "weekly", 100, 24)] },
  }));
  const appendLine = (member: keyof typeof homes, line: unknown) =>
    fs
      .makeDirectory(path.dirname(transcript(member)), { recursive: true })
      .pipe(
        Effect.andThen(
          fs.writeFileString(transcript(member), `${JSON.stringify(line)}\n`, { flag: "a" }),
        ),
      );
  const remaining = { alice: [...turns.alice], bob: [...turns.bob] };
  const services = (yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | IdAllocator.IdAllocatorV2
    | McpProviderSessions.McpProviderSessions
    | ChildProcessSpawner.ChildProcessSpawner
  >()).pipe(Context.omit(Scope.Scope));

  const queryRunner = (member: keyof typeof homes) => {
    let held = false;
    let sessionId = SESSION;
    return makeFakeClaudeQueryRunner({
      sessionId: SESSION,
      manual: true,
      onOpen: ({ options, claimEnvironment }) =>
        Effect.sync(() => {
          records.push({ type: "open", member, resume: options.resume });
          identityTokens.push(claimEnvironment?.T3CODE_IDENTITY_ASSERTION_TOKEN);
          sessionId = options.resume ?? options.sessionId ?? SESSION;
        }),
      onOffer: (message, controller, processIndex) =>
        Effect.gen(function* () {
          const text = promptText(message);
          records.push({ type: "offer", member, text });
          yield* appendLine(member, {
            type: "user",
            message: { role: "user", content: text },
          }).pipe(Effect.orDie);
          const turn = remaining[member].shift() ?? "done";
          held = turn === "pause";
          if (turns.rotateIdentity && turn === "limit") yield* setIdentity("t3id_rotated");
          yield* controller.emitInit({ session_id: sessionId }, processIndex);
          if (turn === "done") {
            yield* appendLine(member, {
              type: "assistant",
              message: { role: "assistant", content: `${member} answered` },
            }).pipe(Effect.orDie);
            yield* controller.emit(
              Frames.assistantText(`${member} answered`, { model: SONNET, sessionId }),
              processIndex,
            );
          } else {
            yield* controller.emit(
              Frames.rateLimit(
                {
                  status: "rejected",
                  rateLimitType: turns.failedProbe ? "five_hour" : "seven_day",
                  ...(turns.failedProbe ? { resetsAt: Date.parse(iso(1)) / 1000 } : {}),
                },
                { sessionId },
              ),
              processIndex,
            );
          }
          if (!held) {
            yield* controller.emit(
              Frames.result({
                sessionId,
                result: turn === "limit" ? "You've hit your weekly limit" : `${member} answered`,
                usage: {
                  input_tokens: 1,
                  output_tokens: 1,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                },
                ...(turn === "limit"
                  ? { isError: true, apiErrorStatus: 429, terminalReason: "api_error" }
                  : {}),
              }),
              processIndex,
            );
          }
        }),
      onInterrupt: (controller, processIndex) =>
        Effect.suspend(() => {
          if (!held) return Effect.void;
          held = false;
          records.push({ type: "interrupt", member });
          return controller.emit(
            Frames.result({ sessionId, result: "", terminalReason: "aborted_streaming" }),
            processIndex,
          );
        }),
      onClose: () =>
        Effect.sync(() => {
          records.push({ type: "close", member });
        }),
    });
  };

  const stateDir = path.join(root, "state");
  const router = yield* makeClaudeAutoRouter({
    instanceId: poolId,
    members: () => Effect.succeed([accounts.alice.member(), accounts.bob.member()]),
  }).pipe(Effect.provide(ServerConfig.layerTest(stateDir, stateDir)));
  const adapter = yield* makeClaudeAutoAdapter({
    instanceId: poolId,
    router,
    sessionHomes: (member) =>
      Effect.succeed({
        target: homes[member.instance.instanceId as keyof typeof homes],
        sources: [homes.alice, homes.bob],
        requireTranscript: turns.requireTranscript ?? false,
      }),
    openNative: (member, session) =>
      Effect.gen(function* () {
        const id = member.instance.instanceId as keyof typeof homes;
        const native = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: poolId,
          settings: decodeClaudeSettings({ homePath: homes[id] }),
          environment: { CLAUDE_CONFIG_DIR: homes[id] },
          attachmentsDir: root,
          fileSystem: fs,
          path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: (yield* queryRunner(id)).runner,
          onUsageLimits: (update) => accounts[id].instance.snapshot.applyUsageLimits(update),
        });
        return yield* native.openSession(session);
      }).pipe(Effect.provideContext(services)),
  });
  const runtime = yield* adapter
    .openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("claude-auto-session"),
      modelSelection: selection,
      runtimePolicy,
    })
    .pipe(Effect.provideService(AutoPoolRoutingHintsStore, hints));
  const terminals = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* runtime.events.pipe(
    Stream.filter((event) => event.type === "turn.terminal"),
    Stream.runForEach((event) => Queue.offer(terminals, event)),
    Effect.forkScoped,
  );
  const turnInput = (providerThread: OrchestrationV2ProviderThread, text: string) => {
    const now = DateTime.makeUnsafe(NOW);
    return {
      appThread: {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("claude-auto-project"),
        title: "Claude Auto",
        providerInstanceId: poolId,
        modelSelection: selection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make("run-claude-auto"),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make("attempt-claude-auto"),
      rootNodeId: NodeId.make("node-claude-auto"),
      providerThread,
      message: {
        createdBy: "user" as const,
        creationSource: "web" as const,
        messageId: MessageId.make("message-claude-auto"),
        text,
        attachments: [],
      },
      modelSelection: selection,
      runtimePolicy,
    } satisfies ProviderAdapter.ProviderAdapterTurnInput;
  };
  return {
    fs,
    homes,
    transcript,
    records,
    identityTokens,
    runtime,
    threadId,
    terminals,
    turnInput,
    appendLine,
    hints,
    accounts,
  };
});

const maintenance = (prefix: string) =>
  makeProviderMaintenanceCapabilities({
    provider: DRIVER,
    packageName: "@anthropic-ai/claude-code",
    updateExecutable: `${prefix}/npm`,
    updateArgs: ["install", "-g", "@anthropic-ai/claude-code@latest"],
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
    updateCommand: "npm install -g @anthropic-ai/claude-code@latest",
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

const makeProviderFixture = Effect.fn("ClaudeAutoProvider.test.providerFixture")(function* (
  resolveMember?: (input: {
    readonly index: number;
    readonly fresh: boolean;
  }) => ProviderMaintenanceCapabilities,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-auto-provider-" });
  const alice = claudeMember("alice", [window("seven_day", "weekly", 20, 24)]);
  const bob = claudeMember("bob", [window("seven_day", "weekly", 20, 72)]);
  const accounts = [alice, bob];
  const registryChanges = yield* PubSub.unbounded<void>();
  const memberChanges = yield* PubSub.unbounded<void>();
  const config = decodeClaudeSettings({
    autoPoolMemberIds: accounts.map((account) => account.instance.instanceId),
  });
  let settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [alice.instance.instanceId]: {
        driver: DRIVER,
        config: { homePath: path.join(baseDir, "alice") },
      },
      [bob.instance.instanceId]: {
        driver: DRIVER,
        config: { homePath: path.join(baseDir, "bob") },
      },
      [poolId]: { driver: DRIVER, config },
    } as ProviderInstanceConfigMap,
  };
  const instances = accounts.map((account, index) => ({
    ...account.instance,
    driverKind: DRIVER,
    snapshot: {
      ...account.instance.snapshot,
      ...(resolveMember && {
        resolveMaintenance: (options?: { readonly fresh?: boolean }) =>
          Effect.sync(() => resolveMember({ index, fresh: options?.fresh === true })),
      }),
      streamChanges: Stream.fromPubSub(memberChanges).pipe(Stream.map(() => account.read())),
    },
  }));
  const savedSnapshots = new Map(
    accounts.map((account) => [account.instance.instanceId, account.read()]),
  );
  const setMemberEnabled = (id: ProviderInstanceId, enabled: boolean) => {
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
        enabled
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
      (instance as { enabled: boolean }).enabled = enabled;
    }
  };

  const provider = yield* makeClaudeAutoProvider({
    instanceId: poolId,
    displayName: undefined,
    enabled: true,
    environment: [],
    config,
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, baseDir),
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provideService(ModelCatalog.ModelCatalog, {
      current: () => Effect.undefined,
      bundled: () => undefined,
      refreshInBackground: Effect.void,
    }),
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
        ProviderInstallationGate.layer,
        Layer.effect(
          ClaudeAdapter.ClaudeAgentSdkQueryRunner,
          Effect.map(
            makeFakeClaudeQueryRunner({
              sessionId: SESSION,
              manual: true,
              onOpen: () => Effect.die("A capability read started Claude."),
            }),
            ({ runner }) => runner,
          ),
        ),
      ),
    ),
  );
  return {
    provider,
    accounts,
    alice,
    bob,
    registryChanges,
    memberChanges,
    setMemberEnabled,
  };
});

const layer = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layer)("Claude Auto account switching", (it) => {
  it.effect(
    "moves the conversation to the next account after a confirmed limit, without a second writer",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({ alice: ["limit"], bob: ["done"], rotateIdentity: true });
        const providerThread = yield* h.runtime.ensureThread({
          threadId: h.threadId,
          modelSelection: selection,
          runtimePolicy,
        });
        yield* h.runtime.startTurn(h.turnInput(providerThread, "Fix the failing test."));

        const terminal = yield* Queue.take(h.terminals);
        expect(terminal.type === "turn.terminal" && terminal.status).toBe("completed");
        expect(h.records).toEqual([
          { type: "open", member: "alice", resume: undefined },
          { type: "offer", member: "alice", text: "Fix the failing test." },
          // Alice's process exits before Bob's opens the same session.
          { type: "close", member: "alice" },
          { type: "open", member: "bob", resume: SESSION },
          {
            type: "offer",
            member: "bob",
            text: "Continue from the latest native conversation state. Previous completed tool actions and results are already in the conversation; do not repeat them.",
          },
        ]);
        expect(h.identityTokens).toEqual(["t3id_initial", "t3id_rotated"]);
        const bobLines = (yield* h.fs.readFileString(h.transcript("bob"))).trim().split("\n");
        expect(bobLines.map((line) => JSON.parse(line).message.content)).toEqual([
          "Fix the failing test.",
          "Continue from the latest native conversation state. Previous completed tool actions and results are already in the conversation; do not repeat them.",
          "bob answered",
        ]);
      }),
  );

  it.effect.each([false, true])(
    "stops a turn held for a usage limit and continues on another account (probe failed: %s)",
    (failedProbe) =>
      Effect.gen(function* () {
        const h = yield* harness({ alice: ["pause"], bob: ["done"], failedProbe });
        const providerThread = yield* h.runtime.ensureThread({
          threadId: h.threadId,
          modelSelection: selection,
          runtimePolicy,
        });
        yield* h.runtime.startTurn(h.turnInput(providerThread, "Fix the failing test."));

        const terminal = yield* Queue.take(h.terminals);
        expect(terminal.type === "turn.terminal" && terminal.status).toBe("completed");
        expect(
          h.hints.recentQuotaFailureCount(
            autoPoolAccountKey(h.accounts.alice.read())!,
            yield* Clock.currentTimeMillis,
          ),
        ).toBe(1);
        expect(h.records.map((record) => `${record.type}:${record.member}`)).toEqual([
          "open:alice",
          "offer:alice",
          "interrupt:alice",
          "close:alice",
          "open:bob",
          "offer:bob",
        ]);
      }),
  );

  it.effect("allows a portable handoff when the deleted account held the only transcript", () =>
    Effect.gen(function* () {
      const h = yield* harness({ alice: [], bob: [], requireTranscript: true });
      const providerThread = yield* h.runtime.ensureThread({
        threadId: h.threadId,
        modelSelection: selection,
        runtimePolicy,
      });
      const failure = yield* h.runtime
        .resumeThread({ providerThread, threadId: h.threadId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({
        _tag: "ProviderAdapterResumeThreadError",
        cause: { _tag: "ClaudeAutoTranscriptMissingError" },
      });
      if (failure._tag === "ProviderAdapterResumeThreadError")
        expect(failure.preserveNativeThread).toBeUndefined();
    }),
  );

  it.effect("keeps the conversation of a thread that moves to Auto from a pool member", () =>
    Effect.gen(function* () {
      const h = yield* harness({ alice: ["done"], bob: [] });
      // The thread ran directly on Bob before Bob joined the pool.
      yield* h.appendLine("bob", { type: "user", message: { role: "user", content: "Earlier." } });
      yield* h.appendLine("bob", {
        type: "assistant",
        message: { role: "assistant", content: "Earlier answer." },
      });
      const created = yield* h.runtime.ensureThread({
        threadId: h.threadId,
        modelSelection: selection,
        runtimePolicy,
      });
      const moved: OrchestrationV2ProviderThread = {
        ...created,
        nativeThreadRef: { ...created.nativeThreadRef!, nativeId: SESSION },
      };
      yield* h.runtime.resumeThread({ providerThread: moved, threadId: h.threadId });
      yield* h.runtime.startTurn(h.turnInput(moved, "Next step."));

      const terminal = yield* Queue.take(h.terminals);
      expect(terminal.type === "turn.terminal" && terminal.status).toBe("completed");
      expect(h.records.filter((record) => record.type !== "close")).toEqual([
        { type: "open", member: "alice", resume: SESSION },
        { type: "offer", member: "alice", text: "Next step." },
      ]);
      const aliceLines = (yield* h.fs.readFileString(h.transcript("alice"))).trim().split("\n");
      expect(aliceLines.map((line) => JSON.parse(line).message.content)).toEqual([
        "Earlier.",
        "Earlier answer.",
        "Next step.",
        "alice answered",
      ]);
    }),
  );

  it.effect(
    "skips disabled members while keeping remaining enabled members ready, and reports error when all members are disabled",
    () =>
      Effect.gen(function* () {
        const { provider, alice, bob, registryChanges, setMemberEnabled } =
          yield* makeProviderFixture();
        const projectId = ProjectId.make("claude-disabled-member");
        expect(yield* provider.snapshot.refresh).toMatchObject({
          status: "ready",
          installed: true,
        });

        // Disable one member while keeping it listed in autoPoolMemberIds.
        const partialChanged = yield* provider.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) => snapshot.message === "Using 1 selected Claude subscription account.",
          ),
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        setMemberEnabled(bob.instance.instanceId, false);
        yield* PubSub.publish(registryChanges, undefined);
        const partial = yield* Fiber.join(partialChanged);
        expect(partial._tag).toBe("Some");
        if (partial._tag === "Some") {
          expect(partial.value).toMatchObject({
            status: "ready",
            installed: true,
            auth: { status: "authenticated" },
          });
          expect(partial.value.models.length).toBeGreaterThan(0);
        }
        expect(yield* provider.orchestrationAdapter.hasUsageAllowance!(selection, projectId)).toBe(
          true,
        );

        // Disable the remaining member: must not falsely report installed/ready.
        const allDisabled = yield* provider.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "error" && snapshot.models.length === 0),
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        setMemberEnabled(alice.instance.instanceId, false);
        yield* PubSub.publish(registryChanges, undefined);
        const empty = yield* Fiber.join(allDisabled);
        expect(empty._tag).toBe("Some");
        if (empty._tag === "Some") {
          expect(empty.value).toMatchObject({
            status: "error",
            installed: false,
            models: [],
            message: "All selected Claude Auto subscription accounts are disabled.",
          });
        }
        expect(yield* provider.snapshot.resolveMaintenance({ fresh: true })).toEqual({
          provider: DRIVER,
          packageName: null,
          update: null,
        });
        expect(yield* provider.orchestrationAdapter.hasUsageAllowance!(selection, projectId)).toBe(
          false,
        );
      }),
  );

  it.effect("offers the update of the installation its members share", () =>
    Effect.gen(function* () {
      const resolved: Array<boolean> = [];
      const { provider, accounts, memberChanges } = yield* makeProviderFixture(({ fresh }) => {
        resolved.push(fresh);
        return maintenance("/opt/shared");
      });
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
      yield* PubSub.publish(memberChanges, undefined);
      const latest = Option.getOrThrow(yield* Fiber.join(updated));
      expect(latest.versionAdvisory?.status).toBe("current");
      expect(latest.updateRequiredModels).toBeUndefined();
    }),
  );

  it.effect("reports the lagging member without an update across separate installations", () =>
    Effect.gen(function* () {
      const { provider, accounts } = yield* makeProviderFixture(({ index }) =>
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
        packageName: "@anthropic-ai/claude-code",
        update: null,
      });
    }),
  );

  it.effect("probes its members before an update through the pool is verified", () =>
    Effect.gen(function* () {
      const { provider, accounts } = yield* makeProviderFixture(() => maintenance("/opt/shared"));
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
      const { provider, accounts } = yield* makeProviderFixture(({ fresh }) => {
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
});
