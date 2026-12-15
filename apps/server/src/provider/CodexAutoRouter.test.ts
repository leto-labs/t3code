import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { makeCodexAutoRouter } from "./Drivers/CodexAutoProvider.ts";
import { AutoPoolRoutingStates } from "./AutoPoolRouter.ts";
import { makeAutoPoolAccountLoad, AutoPoolAccountLoad } from "./AutoPoolAccountLoad.ts";
import {
  makeAutoPoolRoutingHintsStore,
  AutoPoolRoutingHintsStore,
} from "./AutoPoolRoutingHintsStore.ts";
import { autoPoolAccountKey } from "./autoPoolPolicy.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { CODEX_AUTO_MODEL, codexAutoFixture } from "./testUtils/codexAuto.ts";

const poolId = ProviderInstanceId.make("codex_auto");
const selection = { instanceId: poolId, model: CODEX_AUTO_MODEL };

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-auto-" });
  const now = DateTime.formatIso(yield* DateTime.now);
  const accounts = ["alice", "bob", "carol"].map((id) => codexAutoFixture(id, now));
  const routingStates = new Map();
  const hints = makeAutoPoolRoutingHintsStore();
  const load = makeAutoPoolAccountLoad();
  const make = (
    members: Parameters<typeof makeCodexAutoRouter>[0]["members"] = () =>
      Effect.succeed(accounts.map((account) => account.member())),
    states = routingStates,
  ) =>
    makeCodexAutoRouter({
      instanceId: poolId,
      members,
    }).pipe(
      Effect.provideService(AutoPoolRoutingStates, states),
      Effect.provideService(AutoPoolRoutingHintsStore, hints),
      Effect.provideService(AutoPoolAccountLoad, load),
      Effect.provide(ServerConfig.layerTest(stateDir, stateDir)),
    );
  return { accounts, hints, make, stateDir };
});

it.layer(NodeServices.layer)("Codex Auto durable admission", (it) => {
  it.effect(
    "persists near-eviction sticky touches across restart, skips writes for warm touches, and evicts the LRU worker",
    () =>
      Effect.gen(function* () {
        const { accounts, make, stateDir } = yield* setup;
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* ServerConfig.deriveServerPaths(stateDir, undefined);
        const directory = `${paths.stateDir}/codex-auto`;
        const file = `${directory}/${poolId}.json`;
        const pinned = ThreadId.make("42");
        const assignment = {
          memberId: accounts[1]!.instance.instanceId,
          accountKey: autoPoolAccountKey(accounts[1]!.read()),
        };
        const workers = Array.from({ length: 3999 }, (_, i) => [`worker-${i}`, assignment]);
        const seeded = JSON.stringify({
          assignments: Object.fromEntries([[pinned, assignment], ...workers]),
          order: [pinned, ...workers.map(([id]) => id)],
        });
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(file, seeded);
        const router = yield* make();

        // Touching a sticky entry at the eviction edge persists its updated MRU order.
        expect((yield* router.reserve(pinned, selection)).instance.instanceId).toBe("bob");
        yield* router.release(pinned);
        const afterFirstTouch = yield* fs.readFileString(file);
        expect(afterFirstTouch).not.toBe(seeded);

        // Once near MRU, repeated sticky touches stay in memory without rewriting the file.
        yield* fs.writeFileString(file, "sentinel");
        expect((yield* router.reserve(pinned, selection)).instance.instanceId).toBe("bob");
        yield* router.release(pinned);
        expect(yield* fs.readFileString(file)).toBe("sentinel");
        yield* fs.writeFileString(file, afterFirstTouch);

        // Reload with a fresh routing map so assignments and order are read back from disk.
        const reloaded = yield* make(undefined, new Map());
        const worker = ThreadId.make("new-worker");
        expect((yield* reloaded.reserve(worker, selection)).instance.instanceId).toBe("alice");
        yield* reloaded.release(worker);

        const persisted = JSON.parse(yield* fs.readFileString(file));
        expect(Object.keys(persisted.assignments)).toHaveLength(4000);
        expect(persisted.assignments["worker-0"]).toBeUndefined();
        expect(persisted.assignments[pinned]).toEqual(assignment);
        expect(persisted.order.slice(-2)).toEqual([pinned, worker]);
      }),
  );

  it.effect(
    "leaves pools omitted from an active or shadow envelope on native ranking without shadow stats",
    () =>
      Effect.gen(function* () {
        const { hints, make } = yield* setup;
        const router = yield* make();
        const now = yield* Clock.currentTimeMillis;
        const otherPool = ProviderInstanceId.make("claude_auto");
        for (const mode of ["shadow", "active"] as const) {
          hints.replace(
            {
              schemaVersion: 1,
              mode,
              revision: mode === "shadow" ? 1 : 2,
              emittedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
              ttlSeconds: 60,
              pools: { [otherPool]: { accounts: {} } },
            },
            now,
          );
          const thread = ThreadId.make(`untargeted-${mode}`);
          expect((yield* router.reserve(thread, selection)).instance.instanceId).toBe("alice");
          yield* router.release(thread);
          expect(hints.getEffective(now).shadow.totalDecisions).toBe(0);
        }
      }),
  );

  it.effect("routes by model scope and labels matching shadow divergences", () =>
    Effect.gen(function* () {
      const { accounts, hints, make } = yield* setup;
      const otherModel = "gpt-other";
      for (const account of accounts) {
        const provider = account.read();
        account.set({
          ...provider,
          models: [...provider.models, { ...provider.models[0]!, slug: otherModel }],
        });
      }
      const router = yield* make();
      const now = yield* Clock.currentTimeMillis;
      const envelope = {
        schemaVersion: 1 as const,
        emittedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        pools: {
          [poolId]: {
            accounts: { [accounts[1]!.instance.instanceId]: { score: 1 } },
            byModelScope: {
              test: { [accounts[2]!.instance.instanceId]: { score: 2 } },
            },
          },
        },
      };
      const route = Effect.fnUntraced(function* (id: string, model: string) {
        const thread = ThreadId.make(id);
        const choice = yield* router.reserve(thread, { instanceId: poolId, model });
        yield* router.release(thread);
        return choice.instance.instanceId;
      });

      hints.replace({ ...envelope, mode: "shadow", revision: 1 }, now);
      expect(yield* route("scoped-shadow", CODEX_AUTO_MODEL)).toBe("alice");
      expect(yield* route("unscoped-shadow", otherModel)).toBe("alice");
      const [scoped, unscoped] = hints.getEffective(now).shadow.recentDivergences;
      expect(scoped).toMatchObject({ modelScope: "test", hintedAccountId: "carol" });
      expect(unscoped).toMatchObject({ hintedAccountId: "bob" });
      expect(unscoped).not.toHaveProperty("modelScope");

      hints.replace({ ...envelope, mode: "active", revision: 2 }, now);
      expect(yield* route("scoped-active", CODEX_AUTO_MODEL)).toBe("carol");
      expect(yield* route("unscoped-active", otherModel)).toBe("bob");
    }),
  );

  it.effect(
    "compares choices in shadow, applies class-specific hints in active, then expires to native",
    () =>
      Effect.gen(function* () {
        const { accounts, hints, make } = yield* setup;
        const router = yield* make();
        const now = yield* Clock.currentTimeMillis;
        const common = {
          schemaVersion: 1 as const,
          emittedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          ttlSeconds: 10,
          pools: {
            [poolId]: {
              accounts: { [accounts[1]!.instance.instanceId]: { classScores: { ephemeral: 4 } } },
            },
          },
        };
        const route = Effect.fnUntraced(function* (id: string, ephemeral = false) {
          const thread = ThreadId.make(id);
          const choice = yield* router.reserve(
            thread,
            selection,
            undefined,
            undefined,
            ephemeral ? "ephemeral" : "long_lived",
          );
          yield* router.release(thread);
          return choice.instance.instanceId;
        });
        hints.replace({ ...common, mode: "shadow", revision: 1 }, now);
        const projectId = ProjectId.make("example-project");
        expect(
          (yield* router.preview(selection, projectId, "ephemeral"))?.instance.instanceId,
        ).toBe("alice");
        expect(hints.getEffective(now).shadow.totalDecisions).toBe(0);
        expect(yield* route("agrees")).toBe("alice");
        expect(yield* route("diverges", true)).toBe("alice");
        expect(hints.getEffective(now).shadow).toMatchObject({
          totalDecisions: 2,
          agreements: 1,
          divergences: 1,
          recentDivergences: [
            {
              threadId: "diverges",
              threadClass: "ephemeral",
              stickyAccountId: null,
              nativeAccountId: "alice",
              hintedAccountId: "bob",
            },
          ],
        });

        hints.replace({ ...common, mode: "shadow", revision: 2 }, now);
        expect(yield* route("still-shadow", true)).toBe("alice");
        expect(hints.getEffective(now).shadow.totalDecisions).toBe(3);
        hints.replace({ ...common, mode: "active", revision: 3 }, now);
        expect(hints.getEffective(now).shadow.totalDecisions).toBe(0);
        expect(
          (yield* router.preview(selection, projectId, "ephemeral"))?.instance.instanceId,
        ).toBe("bob");
        expect(
          (yield* router.preview(selection, projectId, "long_lived"))?.instance.instanceId,
        ).toBe("alice");
        expect(yield* route("new-ephemeral", true)).toBe("bob");
        expect(yield* route("new-long-lived")).toBe("alice");
        expect(yield* route("diverges", true)).toBe("alice");

        yield* TestClock.adjust("10 seconds");
        expect(yield* route("expired", true)).toBe("alice");
        const expired = hints.getEffective(yield* Clock.currentTimeMillis);
        expect(expired).toMatchObject({ expired: true, effectiveMode: "native_fallback" });
      }),
  );

  it.effect(
    "evicts sticky threads from a quarantined seat in active mode, allows canary probes, and auto-recovers on TTL expiry",
    () =>
      Effect.gen(function* () {
        const { accounts, hints, make } = yield* setup;
        const router = yield* make();
        const now = yield* Clock.currentTimeMillis;
        const aliceId = accounts[0]!.instance.instanceId;
        const stickyThread = ThreadId.make("sticky-on-alice");
        const probeThread = ThreadId.make("canary-probe-alice");
        const freshThread = ThreadId.make("fresh-after-quarantine");

        // Establish sticky assignment on alice (native first choice).
        expect((yield* router.reserve(stickyThread, selection)).instance.instanceId).toBe("alice");
        yield* router.release(stickyThread);

        const quarantineEnvelope = (mode: "shadow" | "active", revision: number) => ({
          schemaVersion: 1 as const,
          mode,
          revision,
          emittedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          ttlSeconds: 10,
          pools: {
            [poolId]: {
              accounts: {
                [aliceId]: {
                  quarantined: true,
                  drain: true,
                  reason: "canary-detected-degradation",
                },
              },
              threadPreferences: {
                [probeThread]: { preferredAccountId: aliceId, allowQuarantinedProbe: true },
              },
            },
          },
        });

        // In shadow mode, sticky thread stays on alice while divergence is recorded.
        hints.replace(quarantineEnvelope("shadow", 1), now);
        expect((yield* router.reserve(stickyThread, selection)).instance.instanceId).toBe("alice");
        yield* router.release(stickyThread);
        expect(hints.getEffective(now).shadow).toMatchObject({
          totalDecisions: 1,
          divergences: 1,
          recentDivergences: [
            {
              threadId: stickyThread,
              stickyAccountId: "alice",
              nativeAccountId: "alice",
              hintedAccountId: "bob",
            },
          ],
        });

        // In active mode, sticky and new threads route away from alice, while the explicit probe hits alice.
        hints.replace(quarantineEnvelope("active", 2), now);
        expect((yield* router.reserve(stickyThread, selection)).instance.instanceId).toBe("bob");
        yield* router.release(stickyThread);
        expect((yield* router.reserve(freshThread, selection)).instance.instanceId).toBe("bob");
        yield* router.release(freshThread);
        expect(
          (yield* router.reserve(probeThread, selection, undefined, undefined, "ephemeral"))
            .instance.instanceId,
        ).toBe("alice");
        yield* router.release(probeThread);

        // After TTL expires, hints fail open to native ranking and re-admit alice automatically.
        yield* TestClock.adjust("10 seconds");
        const recoveredThread = ThreadId.make("after-ttl-expiry");
        expect((yield* router.reserve(recoveredThread, selection)).instance.instanceId).toBe(
          "alice",
        );
        yield* router.release(recoveredThread);
      }),
  );

  it("bounds divergence history, latches expiry across backward clock jumps, and resets shadow counters on expired refresh", () => {
    const store = makeAutoPoolRoutingHintsStore();
    const now = 1_760_000_000_000;
    const at = DateTime.formatIso(DateTime.makeUnsafe(now));
    const alice = ProviderInstanceId.make("alice");
    const bob = ProviderInstanceId.make("bob");
    const envelope = {
      schemaVersion: 1 as const,
      emittedAt: at,
      mode: "shadow" as const,
      revision: 1,
      ttlSeconds: 10,
      pools: { [poolId]: { accounts: { [bob]: { score: 1 } } } },
    };
    store.replace(envelope, now);
    for (let i = 0; i < 21; i++) {
      store.recordShadowDecision({
        at,
        poolId,
        threadId: ThreadId.make(`worker-${i}`),
        threadClass: "long_lived",
        stickyAccountId: null,
        nativeAccountId: alice,
        hintedAccountId: bob,
      });
    }
    const { shadow } = store.getEffective(now);
    expect(shadow.totalDecisions).toBe(21);
    expect(shadow.recentDivergences).toHaveLength(20);
    expect(shadow.recentDivergences[0]?.threadId).toBe("worker-1");
    expect(shadow.recentDivergences.at(-1)?.threadId).toBe("worker-20");

    // Refreshing shadow after expiry resets counters even when nobody read the expired store first.
    const unread = makeAutoPoolRoutingHintsStore();
    unread.replace(envelope, now);
    unread.recordShadowDecision({
      at,
      poolId,
      threadId: ThreadId.make("before-expiry"),
      threadClass: "long_lived",
      stickyAccountId: null,
      nativeAccountId: alice,
      hintedAccountId: bob,
    });
    expect(unread.replace({ ...envelope, revision: 2 }, now + 10_000).shadow).toEqual({
      totalDecisions: 0,
      agreements: 0,
      divergences: 0,
      recentDivergences: [],
    });

    // Once expired, a backward wall-clock jump must not reactivate stale hints.
    expect(store.getEffective(now + 10_000)).toMatchObject({
      expired: true,
      effectiveMode: "native_fallback",
    });
    expect(store.getEffective(now + 5_000)).toMatchObject({
      expired: true,
      effectiveMode: "native_fallback",
    });

    expect(store.replace({ ...envelope, revision: 2 }, now + 10_000).shadow).toEqual({
      totalDecisions: 0,
      agreements: 0,
      divergences: 0,
      recentDivergences: [],
    });
  });

  it.effect.each(["pending", "ready", "failed"] as const)(
    "validates a selection when the first catalog check is %s",
    (outcome) =>
      Effect.gen(function* () {
        const { make, accounts } = yield* setup;
        const cold = accounts[0]!;
        const warm = accounts[1]!;
        const ready = cold.read();
        cold.set({ ...ready, models: [] });
        const firstCheck = yield* Deferred.make<void>();
        const warmCheck = yield* Deferred.make<void>();
        if (outcome !== "ready") yield* Deferred.succeed(warmCheck, undefined);
        const members = [
          { account: cold, check: firstCheck },
          { account: warm, check: warmCheck },
        ].map(({ account, check }) => ({
          account,
          instance: {
            ...account.instance,
            snapshot: { ...account.instance.snapshot, awaitFirstCheck: Deferred.await(check) },
          },
        }));
        const router = yield* make(() =>
          Effect.sync(() =>
            members.map(({ account, instance }) => ({ instance, snapshot: account.read() })),
          ),
        );
        const validating = yield* router
          .normalizeSelection(selection)
          .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
        expect(validating.pollUnsafe()).toBeUndefined();

        if (outcome === "pending") {
          yield* TestClock.adjust("20 seconds");
          expect(yield* Fiber.join(validating)).toMatchObject({
            _tag: "Failure",
            failure: {
              detail: expect.stringContaining(
                "not supported by every configured Codex Auto account",
              ),
            },
          });
          return;
        }

        if (outcome === "ready") {
          cold.set(ready);
        } else {
          cold.set({ ...cold.read(), status: "error" });
          cold.onRefresh(() => ready);
        }
        yield* Deferred.succeed(firstCheck, undefined);
        yield* TestClock.adjust(0);
        expect(validating.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(validating)).toMatchObject({
          _tag: "Success",
          success: selection,
        });
        expect(cold.refreshes()).toBe(outcome === "failed" ? 1 : 0);
        expect(warm.refreshes()).toBe(0);
      }),
  );

  it.effect("reserves independent accounts atomically for simultaneous child launches", () =>
    Effect.gen(function* () {
      const { make } = yield* setup;
      const router = yield* make();
      const threads = ["child-a", "child-b", "child-c"].map((id) => ThreadId.make(id));
      const chosen = yield* Effect.forEach(threads, (thread) => router.reserve(thread, selection), {
        concurrency: "unbounded",
      });
      expect(new Set(chosen.map((member) => member.instance.instanceId)).size).toBe(3);
      yield* Effect.forEach(threads, router.release);
    }),
  );

  it.effect("shares atomic load reservations across separate Auto pools", () =>
    Effect.gen(function* () {
      const { accounts, stateDir } = yield* setup;
      const pools = yield* Effect.forEach(["pool-one", "pool-two"], (id) =>
        makeCodexAutoRouter({
          instanceId: ProviderInstanceId.make(id),
          members: () => Effect.succeed(accounts.map((account) => account.member())),
        }).pipe(Effect.provide(ServerConfig.layerTest(stateDir, stateDir))),
      );
      const chosen = yield* Effect.forEach(
        pools,
        (router, index) => router.reserve(ThreadId.make(`cross-pool-${index}`), selection),
        { concurrency: "unbounded" },
      );
      expect(new Set(chosen.map((member) => member.instance.instanceId)).size).toBe(2);
      yield* Effect.forEach(pools, (router, index) =>
        router.release(ThreadId.make(`cross-pool-${index}`)),
      );
    }),
  );

  it.effect(
    "keeps assignments across turns and restarts until the account drops below the floor",
    () =>
      Effect.gen(function* () {
        const { make, accounts } = yield* setup;
        const thread = ThreadId.make("sticky-thread");
        const first = yield* make();
        const chosen = yield* first.reserve(thread, selection);
        yield* first.release(thread);
        accounts[1]!.set({
          ...accounts[1]!.read(),
          usageLimits: {
            ...accounts[1]!.read().usageLimits!,
            windows: accounts[1]!
              .read()
              .usageLimits!.windows.map((window) => ({ ...window, usedPercent: 0 })),
          },
        });
        const restarted = yield* make();
        expect((yield* restarted.reserve(thread, selection)).instance.instanceId).toBe(
          chosen.instance.instanceId,
        );
        yield* restarted.release(thread);
        const current = accounts.find(
          (account) => account.instance.instanceId === chosen.instance.instanceId,
        )!;
        current.set({
          ...current.read(),
          usageLimits: {
            ...current.read().usageLimits!,
            windows: current
              .read()
              .usageLimits!.windows.map((window) =>
                window.kind === "weekly" ? { ...window, usedPercent: 96 } : window,
              ),
          },
        });
        expect((yield* restarted.reserve(thread, selection)).instance.instanceId).not.toBe(
          chosen.instance.instanceId,
        );
        yield* restarted.release(thread);
      }),
  );

  it.effect("preserves assignments written through both generations of a pool", () =>
    Effect.gen(function* () {
      const { make, stateDir } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const older = yield* make();
      const newer = yield* make();
      for (const [router, id] of [
        [older, "old-thread"],
        [newer, "new-thread"],
      ] as const) {
        const threadId = ThreadId.make(id);
        yield* router.reserve(threadId, selection);
        yield* router.release(threadId);
      }
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(stateDir, stateDir)),
      );
      const saved = JSON.parse(
        yield* fs.readFileString(`${config.stateDir}/codex-auto/codex_auto.json`),
      );
      expect(Object.keys(saved.assignments)).toEqual(["old-thread", "new-thread"]);
    }),
  );

  it.effect("rebalances a sticky thread away from an account without usage data", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      const router = yield* make();
      const thread = ThreadId.make("unavailable-thread");
      const selected = yield* router.reserve(thread, selection);
      yield* router.release(thread);
      const account = accounts.find(
        (candidate) => candidate.instance.instanceId === selected.instance.instanceId,
      )!;
      account.set({
        ...account.read(),
        usageLimits: {
          ...account.read().usageLimits!,
          windows: [],
          unavailable: { reason: "probeFailed" },
        },
      });
      const replacement = yield* router.reserve(thread, selection);
      expect(replacement.instance.instanceId).not.toBe(selected.instance.instanceId);
      yield* router.release(thread);
      expect((yield* router.reserve(thread, selection)).instance.instanceId).toBe(
        replacement.instance.instanceId,
      );
      yield* router.release(thread);
    }),
  );

  it.effect("uses recent cached windows when every usage refresh fails together", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      for (const [index, account] of accounts.entries()) {
        const snapshot = account.read();
        account.set({
          ...snapshot,
          usageLimits: {
            ...snapshot.usageLimits!,
            lastAttemptFailed: true,
            windows: snapshot.usageLimits!.windows.map((window) =>
              index === 1 ? window : { ...window, usedPercent: 100 },
            ),
          },
        });
      }
      const router = yield* make();
      const reservation = yield* router.reserve(ThreadId.make("cached-allowance"), selection);
      expect(reservation.instance.instanceId).toBe(accounts[1]!.instance.instanceId);
      yield* router.release(ThreadId.make("cached-allowance"));
    }),
  );

  it.effect("admits subscription windows when Codex reports no paid-credit state", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      for (const account of accounts) {
        const {
          paidCreditsAvailable: _credits,
          paidCreditsCheckedAt: _creditsCheckedAt,
          ...usageLimits
        } = account.read().usageLimits!;
        account.set({ ...account.read(), usageLimits });
      }
      const router = yield* make();
      const reservation = yield* router.reserve(ThreadId.make("no-credit-state"), selection);
      expect(accounts.map((account) => account.instance.instanceId)).toContain(
        reservation.instance.instanceId,
      );
      yield* router.release(ThreadId.make("no-credit-state"));
    }),
  );

  it.effect("keeps subscription allowance eligible when paid credits are also reported", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      for (const account of accounts) {
        account.set({
          ...account.read(),
          usageLimits: { ...account.read().usageLimits!, paidCreditsAvailable: true },
        });
      }
      const router = yield* make();
      const reservation = yield* router.reserve(
        ThreadId.make("subscription-with-credits"),
        selection,
      );
      expect(accounts.map((account) => account.instance.instanceId)).toContain(
        reservation.instance.instanceId,
      );
      yield* router.release(ThreadId.make("subscription-with-credits"));
    }),
  );

  it.effect("deduplicates account aliases for load and rejected accounts", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      accounts[1]!.set({ ...accounts[1]!.read(), auth: accounts[0]!.read().auth });
      const router = yield* make();
      const firstThread = ThreadId.make("alias-a");
      const secondThread = ThreadId.make("alias-b");
      const first = yield* router.reserve(firstThread, selection);
      const second = yield* router.reserve(secondThread, selection);
      expect(second.instance.instanceId).toBe(accounts[2]!.instance.instanceId);
      yield* router.release(firstThread);
      const rejected = new Set([autoPoolAccountKey(first.snapshot)!]);
      expect(
        (yield* router.reserve(firstThread, selection, undefined, rejected)).instance.instanceId,
      ).toBe(accounts[2]!.instance.instanceId);
      yield* router.release(firstThread);
      yield* router.release(secondThread);
    }),
  );

  it.effect("rejects stale-client options and stops when every account is exhausted", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      const router = yield* make();
      const thread = ThreadId.make("exhausted-thread");
      expect(
        (yield* router
          .reserve(thread, { ...selection, options: [{ id: "serviceTier", value: "ultrafast" }] })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      for (const account of accounts)
        account.set({
          ...account.read(),
          usageLimits: {
            ...account.read().usageLimits!,
            windows: account
              .read()
              .usageLimits!.windows.map((window) => ({ ...window, usedPercent: 100 })),
          },
        });
      const outcome = yield* router.reserve(thread, selection).pipe(Effect.result);
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure")
        expect(makeProviderFailure({ cause: outcome.failure })).toMatchObject({
          class: "usage_limit",
          resetAt: accounts[0]!.read().usageLimits!.windows[1]!.resetsAt,
        });
    }),
  );

  it.effect(
    "uses the earliest complete account reset despite another account with unknown allowance",
    () =>
      Effect.gen(function* () {
        const { make, accounts } = yield* setup;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        for (const [index, account] of accounts.entries()) {
          account.set({
            ...account.read(),
            usageLimits: {
              ...account.read().usageLimits!,
              windows: account.read().usageLimits!.windows.map((window) => ({
                ...window,
                usedPercent: 100,
                resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + (index + 1) * 3_600_000)),
              })),
            },
          });
        }
        const router = yield* make();
        const error = yield* router
          .reserve(ThreadId.make("first-reset"), selection)
          .pipe(Effect.flip);
        expect(makeProviderFailure({ cause: error })).toMatchObject({
          class: "usage_limit",
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
        });
        accounts[0]!.set({
          ...accounts[0]!.read(),
          usageLimits: {
            ...accounts[0]!.read().usageLimits!,
            windows: [],
            unavailable: { reason: "probeFailed" },
          },
        });
        const unavailable = yield* router
          .reserve(ThreadId.make("unknown-reset"), selection)
          .pipe(Effect.flip);
        expect(makeProviderFailure({ cause: unavailable })).toMatchObject({
          class: "usage_limit",
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(now + 2 * 3_600_000)),
        });
      }),
  );

  it.effect("routes on cached allowance without probing usage before the turn", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      const hourAgo = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) - 3_600_000),
      );
      for (const account of accounts)
        account.set({
          ...account.read(),
          usageLimits: { ...account.read().usageLimits!, checkedAt: hourAgo },
        });
      const router = yield* make();
      yield* router.reserve(ThreadId.make("cached-route"), selection);
      expect(accounts.map((account) => account.refreshes())).toEqual([0, 0, 0]);
      yield* router.release(ThreadId.make("cached-route"));
    }),
  );

  it.effect("rereads usage before failing so a banked reset is used immediately", () =>
    Effect.gen(function* () {
      const { make, accounts } = yield* setup;
      const exhaust = (account: (typeof accounts)[number], usedPercent: number) => ({
        ...account.read(),
        usageLimits: {
          ...account.read().usageLimits!,
          windows: account
            .read()
            .usageLimits!.windows.map((window) => ({ ...window, usedPercent })),
        },
      });
      for (const account of accounts) account.set(exhaust(account, 100));
      const router = yield* make();
      const thread = ThreadId.make("banked-reset");
      expect((yield* router.reserve(thread, selection).pipe(Effect.result))._tag).toBe("Failure");
      accounts[1]!.onRefresh(() => exhaust(accounts[1]!, 0));
      expect((yield* router.reserve(thread, selection)).instance.instanceId).toBe(
        accounts[1]!.instance.instanceId,
      );
      yield* router.release(thread);
    }),
  );

  it.effect("ignores cooldowns persisted by earlier versions", () =>
    Effect.gen(function* () {
      const { make, accounts, stateDir } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(stateDir, stateDir)),
      );
      yield* fs.makeDirectory(`${config.stateDir}/codex-auto`, { recursive: true });
      const cooldowns = Object.fromEntries(
        accounts.map((account) => [autoPoolAccountKey(account.read())!, "2099-01-01T00:00:00Z"]),
      );
      yield* fs.writeFileString(
        `${config.stateDir}/codex-auto/codex_auto.json`,
        JSON.stringify({ assignments: {}, cooldowns }),
      );
      const router = yield* make();
      yield* router.reserve(ThreadId.make("legacy-cooldown"), selection);
      yield* router.release(ThreadId.make("legacy-cooldown"));
    }),
  );
});
