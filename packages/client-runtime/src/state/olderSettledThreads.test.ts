import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { countProjectRemoval } from "./projectRemoval.ts";
import { mapAtomCommandResult, squashAtomCommandFailure } from "./runtime.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import { applyShellStreamEvent, type ShellStreamEvent } from "./shellReducer.ts";
import {
  createOlderSettledThreadAtoms,
  isListedSettledThread,
  settledShelfFrontier,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledPages,
} from "./olderSettledThreads.ts";

const DAY = 24 * 60 * 60 * 1000;
const environmentId = EnvironmentId.make("env-a");
const project = ProjectId.make("project-a");
const before = DateTime.formatIso(DateTime.makeUnsafe(50 * DAY));
const older: OlderSettled = {
  before,
  beforeMs: 50 * DAY,
  counts: new Map([[project, 3]]),
  delegatedCounts: new Map(),
};

const row = (
  id: string,
  input: {
    readonly settledDay?: number;
    readonly createdDay?: number;
    readonly subagent?: boolean;
    readonly task?: boolean;
  },
) =>
  ({
    id: ThreadId.make(id),
    projectId: project,
    lineage: {
      parentThreadId: input.subagent === true ? ThreadId.make("parent") : null,
      relationshipToParent: input.subagent === true ? "subagent" : null,
      rootThreadId: ThreadId.make(id),
    },
    settledOverride: input.settledDay === undefined ? null : "settled",
    settledAt: input.settledDay === undefined ? null : DateTime.makeUnsafe(input.settledDay * DAY),
    createdAt: DateTime.makeUnsafe((input.createdDay ?? 1) * DAY),
    ...(input.task === true && {
      delegatedFrom: { environmentId: "env-b", threadId: "parent", title: "Parent" },
    }),
  }) as unknown as OrchestrationV2ThreadShell;

describe("settled shelf listing", () => {
  const pages = (frontier: OlderSettledPages["frontier"]): OlderSettledPages => ({
    reads: [],
    frontier,
    status: "ready",
  });
  const at = (day: number) => DateTime.formatIso(DateTime.makeUnsafe(day * DAY));

  it("lists rows at or above the highest frontier still loading", () => {
    // No page yet: the cut is the frontier, so only rows newer than it list.
    const one = settledShelfFrontier([{ older, pages: pages({ settledAt: before }) }]);
    expect(isListedSettledThread(row("recent", { settledDay: 60 }), one)).toBe(true);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), one)).toBe(false);
    // A row that became older inside the loaded range lists at its place.
    const loaded = settledShelfFrontier([{ older, pages: pages({ settledAt: at(20) }) }]);
    expect(isListedSettledThread(row("old", { settledDay: 30 }), loaded)).toBe(true);
    expect(isListedSettledThread(row("older", { settledDay: 10 }), loaded)).toBe(false);
    // All loaded, or a shell that keeps every settled thread: everything lists.
    expect(settledShelfFrontier([{ older, pages: pages(null) }])).toBeNull();
    expect(settledShelfFrontier([{ older: null, pages: pages(null) }])).toBeNull();
  });
});

it("counts older threads the client does not hold, once", () => {
  const local = [
    // Kept by the snapshot (snoozed) and loaded by a page: the server counts both.
    { source: row("snoozed-old", { settledDay: 10 }), environmentId },
    { source: row("paged-old", { settledDay: 20 }), environmentId },
    { source: row("recent", { settledDay: 60 }), environmentId },
  ];
  const olderSettled = () => older;
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: null }],
      threads: local,
    }),
  ).toBe(1);
  expect(
    unloadedOlderSettledCount({
      olderSettled,
      scopes: [{ environmentId, projectIds: [ProjectId.make("other")] }],
      threads: local,
    }),
  ).toBe(0);
  // Two projects in one environment: each subtracts only its own loaded rows.
  const other = ProjectId.make("project-b");
  const twoProjects = (): OlderSettled => ({
    ...older,
    counts: new Map([
      [project, 10],
      [other, 10],
    ]),
  });
  expect(
    unloadedOlderSettledCount({
      olderSettled: twoProjects,
      scopes: [{ environmentId, projectIds: [project, other] }],
      threads: [
        { source: row("a-old", { settledDay: 10 }), environmentId },
        { source: { ...row("b-old", { settledDay: 10 }), projectId: other }, environmentId },
      ],
    }),
  ).toBe(18);
});

it("counts each project on its own, so rows one server never counted hide no other's threads", () => {
  const recounting = EnvironmentId.make("env-recounting");
  const other = ProjectId.make("project-b");
  const old = (id: string, projectId = project) => ({
    ...row(id, { settledDay: 10 }),
    projectId,
  });
  expect(
    unloadedOlderSettledCount({
      olderSettled: (id) => ({
        ...older,
        counts: new Map(
          id === recounting
            ? []
            : [
                [project, 2],
                [other, 1],
              ],
        ),
      }),
      scopes: [
        { environmentId, projectIds: [project, other] },
        { environmentId: recounting, projectIds: [project] },
      ],
      threads: [
        { source: old("not-counted-yet"), environmentId: recounting },
        { source: old("held", other), environmentId },
        // Settled after the count of its project.
        { source: old("arrived", other), environmentId },
      ],
    }),
  ).toBe(2);
});

describe("wantedOlderSettledPages", () => {
  const otherEnvironment = EnvironmentId.make("env-b");
  const full = (settledAt: string): OlderSettledPages => ({
    reads: [],
    frontier: { settledAt, threadId: ThreadId.make("t") },
    status: "ready",
  });
  const wanted = (input: {
    readonly requested?: ReadonlyMap<EnvironmentId, number>;
    readonly environments: ReadonlyMap<EnvironmentId, { readonly pages: OlderSettledPages }>;
    readonly listed: number;
    readonly visible: number;
  }) =>
    wantedOlderSettledPages({
      requested: input.requested ?? new Map(),
      environments: new Map(
        [...input.environments].map(([id, { pages }]) => [id, { older, pages }] as const),
      ),
      listedCount: input.listed,
      visibleCount: input.visible,
    });

  it("reads the next page of the environment holding the shelf back", () => {
    const environments = new Map([
      [environmentId, { pages: full("2026-01-10T00:00:00.000Z") }],
      [otherEnvironment, { pages: full("2026-01-20T00:00:00.000Z") }],
    ]);
    expect(wanted({ environments, listed: 9, visible: 10 })).toEqual(
      new Map([[otherEnvironment, 1]]),
    );
    // A deleted row drops the listed count again.
    expect(
      wanted({ requested: new Map([[environmentId, 1]]), environments, listed: 34, visible: 35 }),
    ).toEqual(
      new Map([
        [environmentId, 1],
        [otherEnvironment, 1],
      ]),
    );
  });

  it("waits for pending pages and stops at a short page or a closed shelf", () => {
    const one = (pages: OlderSettledPages) => new Map([[environmentId, { pages }]]);
    const pending = { ...full(before), status: "pending" as const };
    const requested = new Map([[environmentId, 1]]);
    expect(wanted({ requested, environments: one(pending), listed: 0, visible: 10 })).toBe(
      requested,
    );
    const done = { ...full(before), frontier: null };
    expect(wanted({ requested, environments: one(done), listed: 3, visible: 10 })).toBe(requested);
    expect(wanted({ requested, environments: one(full(before)), listed: 10, visible: 10 })).toBe(
      requested,
    );
    expect(wanted({ requested, environments: one(full(before)), listed: 0, visible: 0 })).toBe(
      requested,
    );
  });
});

const TARGET = new PrimaryConnectionTarget({
  environmentId,
  label: "Older settled environment",
  httpBaseUrl: "https://older.example.test",
  wsBaseUrl: "wss://older.example.test",
});

// The atoms over a fake connected environment whose `getOlderSettledThreads` and `searchThreads`
// take their replies, in order, from `replies`.
const makeAtoms = Effect.fn(function* () {
  const replies =
    yield* Queue.unbounded<
      Effect.Effect<
        OrchestrationV2OlderSettledThreadsPage | OrchestrationV2SearchThreadsResult,
        OrchestrationV2GetShellSnapshotError
      >
    >();
  const requests: unknown[] = [];
  // Each request, with a signal for when its read is stopped.
  const requestLog = yield* Queue.unbounded<{
    readonly input: unknown;
    readonly stopped: Deferred.Deferred<void>;
  }>();
  const reply = (input: unknown) =>
    Effect.gen(function* () {
      requests.push(input);
      const stopped = yield* Deferred.make<void>();
      yield* Queue.offer(requestLog, { input, stopped });
      return yield* Effect.flatten(Queue.take(replies)).pipe(
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
    });
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: reply,
    [ORCHESTRATION_V2_WS_METHODS.searchThreads]: reply,
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed({} as never),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      // The test's clock, so the count re-read's wait moves with `TestClock.adjust`.
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
    AsyncResult.success(EMPTY_SHELL_STATE),
  ).pipe(Atom.keepAlive);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return {
    replies,
    requests,
    requestLog,
    atoms: createOlderSettledThreadAtoms(runtime, () => shellState),
    registry,
    setShell: (state: Partial<EnvironmentShellState>) =>
      registry.set(shellState, AsyncResult.success({ ...EMPTY_SHELL_STATE, ...state })),
    // The first value that passes, from a subscription.
    until: <A>(atom: Atom.Atom<A>, done: (value: A) => boolean) =>
      AtomRegistry.toStream(registry, atom).pipe(
        Stream.filter(done),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
  };
});

const shellSnapshot = (input: {
  readonly sequence: number;
  readonly asOfSequence: number;
  readonly count: number;
  readonly tasks?: number;
  readonly held?: ReadonlyArray<OrchestrationV2ThreadShell>;
}) =>
  Option.some({
    schemaVersion: 1,
    snapshotSequence: input.sequence,
    projects: [],
    threads: [row("recent", { settledDay: 60 }), ...(input.held ?? [])],
    archivedThreads: [],
    olderSettled: {
      before,
      asOfSequence: input.asOfSequence,
      counts: [{ projectId: project, count: input.count }],
      ...(input.tasks !== undefined && {
        delegatedCounts: [{ projectId: project, count: input.tasks }],
      }),
    },
  } as unknown as OrchestrationV2ShellSnapshot);

// A live shell over `threads`, cut at day 50 with the snapshot's count of 30.
const liveSnapshot = (threads: ReadonlyArray<OrchestrationV2ThreadShell>, sequence = 3) =>
  ({
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects: [],
    threads,
    archivedThreads: [],
    olderSettled: { before, asOfSequence: 3, counts: [{ projectId: project, count: 30 }] },
  }) as unknown as OrchestrationV2ShellSnapshot;

const patched = (
  threadId: string,
  sequence: number,
  patch: Record<string, unknown>,
): ShellStreamEvent =>
  ({
    kind: "thread.patched",
    sequence,
    location: "active",
    threadId: ThreadId.make(threadId),
    patch,
  }) as unknown as ShellStreamEvent;

describe("createOlderSettledThreadAtoms", () => {
  it.effect("reads pages in order until a short one, and retries a failed page", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const scope = { environmentId, projectIds: null };
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 });

      // A cached shell holds no other environment back: nothing can load yet.
      setShell({ snapshot });
      expect(registry.get(atoms.pagesAtom(scope, 1))).toEqual({
        reads: [],
        frontier: null,
        status: "ready",
      });

      setShell({ snapshot, generation: 1 });
      expect(registry.get(atoms.pagesAtom(scope, 0)).frontier).toEqual({ settledAt: before });
      const full = Array.from({ length: 25 }, (_, index) =>
        row(`full-${String(index).padStart(2, "0")}`, { settledDay: 40 - index }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full, counts: [] }),
      );
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 3,
          threads: [row("short", { settledDay: 10 })],
          counts: [],
        }),
      );
      const twoPages = atoms.pagesAtom(scope, 2);
      registry.mount(twoPages);
      const done = yield* until(twoPages, (pages) => pages.reads.length === 2);
      expect(done.frontier).toBeNull();
      expect(done.status).toBe("ready");
      // The second page continues from the first page's last row.
      expect(requests).toEqual([
        { before: { settledAt: before }, limit: 25, compactShell: true, compactIds: true },
        {
          before: { settledAt: DateTime.formatIso(full[24]!.settledAt!), threadId: full[24]!.id },
          limit: 25,
          compactShell: true,
          compactIds: true,
        },
      ]);

      // A new snapshot reads again; a failed page shows until a retry reads it.
      const onePage = atoms.pagesAtom(scope, 1);
      registry.mount(onePage);
      setShell({ snapshot, generation: 2 });
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      expect((yield* until(onePage, (pages) => pages.status === "failed")).frontier).toEqual({
        settledAt: before,
      });
      atoms.retryPages(registry, scope, 1);
      expect(registry.get(onePage).status).toBe("pending");
      yield* Queue.offer(
        replies,
        Effect.succeed({ snapshotSequence: 3, threads: full.slice(0, 3), counts: [] }),
      );
      const retried = yield* until(onePage, (pages) => pages.status === "ready");
      expect(retried.reads).toHaveLength(1);
      expect(retried.frontier).toBeNull();
    }),
  );

  const makeRemoval = Effect.fnUntraced(function* () {
    const harness = yield* makeAtoms();
    let shell = { sequence: 3, held: [] as ReadonlyArray<OrchestrationV2ThreadShell> };
    const show = (next: Partial<typeof shell>) => {
      shell = { ...shell, ...next };
      harness.setShell({
        snapshot: shellSnapshot({ ...shell, asOfSequence: 3, count: 0, tasks: 2 }),
        generation: 1,
      });
    };
    show({});
    // As a client's Remove button does: rows and cursor first, then the count.
    const remove = Effect.suspend(() => {
      const threads = [row("recent", { settledDay: 60 }), ...shell.held].map((source) => ({
        ...source,
        environmentId,
        source,
      }));
      const member = { id: project, environmentId, title: "Repo", workspaceRoot: "/work/repo" };
      return Effect.promise(() =>
        countProjectRemoval(
          {
            members: [member],
            groupMemberCount: 1,
            hasOtherMembers: false,
            displayName: "Repo",
            threads,
            snapshotSequence: () => shell.sequence,
          },
          () => harness.atoms.countThreads(harness.registry, [member], threads),
        ),
      ).pipe(
        Effect.map((result) =>
          mapAtomCommandResult(result, (plan) => ({
            asks: /delete its \d+ threads?/.exec(plan.confirmationMessage)?.[0],
            ...plan.deletions[0]!.input,
          })),
        ),
      );
    });
    /** A count with this many older settled threads and, from a current server, this many in all. */
    const answer = (olderSettled: number, all?: number) =>
      Queue.offer(
        harness.replies,
        Effect.succeed({
          snapshotSequence: 9,
          threads: [],
          counts: [{ projectId: project, count: olderSettled }],
          ...(all !== undefined && { threadCounts: [{ projectId: project, count: all }] }),
        }),
      );
    return { ...harness, show, remove, answer };
  });
  const asks = (count: number) => ({ value: { asks: `delete its ${count} threads` } });

  it.effect("a project removal counts a delegated task that came back without its row", () =>
    Effect.gen(function* () {
      const { show, remove, answer, requests } = yield* makeRemoval();
      yield* answer(0, 3);
      expect(yield* remove).toMatchObject(asks(3));
      // Unarchived at rest, a task reaches this client as a cursor alone.
      show({ sequence: 9 });
      yield* answer(0, 4);
      const pending = yield* Effect.forkChild(remove, { startImmediately: true });
      // A row that arrives during the count is not one the server may take as confirmed.
      show({ sequence: 12, held: [row("late", { task: true })] });
      expect(yield* Fiber.join(pending)).toMatchObject({
        value: { ...asks(4).value, expectedThreadIds: ["recent"], snapshotSequence: 9 },
      });
      expect(requests).toEqual(
        Array.from({ length: 2 }, () => ({
          before: { settledAt: before },
          projectIds: [project],
          limit: 0,
        })),
      );
    }),
  );

  it.effect("a project removal confirms the server's total, whatever state its rows had here", () =>
    Effect.gen(function* () {
      const { show, remove, answer } = yield* makeRemoval();
      // Held with "recent", as an older settled thread. Two more are older settled and not held.
      show({ held: [row("reopened", { settledDay: 10 })] });
      // It became active during the count, so the older settled ones are down to those two. Less the
      // one held here they would make 3, and the delete would take 4.
      yield* answer(2, 4);
      expect(yield* remove).toMatchObject(asks(4));
      // A server that counts only older settled threads still answers with what it knows.
      yield* answer(3);
      expect(yield* remove).toMatchObject(asks(4));
    }),
  );

  it.effect(
    "counts each environment as its server can, and rows of one never against another",
    () =>
      Effect.gen(function* () {
        const { answer, atoms, registry } = yield* makeRemoval();
        const legacy = EnvironmentId.make("env-legacy");
        const held = (id: string, on: EnvironmentId, input: Parameters<typeof row>[1]) => ({
          environmentId: on,
          source: row(id, input),
        });
        // Two of the first environment's threads, then the other's three older settled ones.
        yield* answer(0, 2);
        yield* answer(3);
        const counted = yield* Effect.promise(() =>
          atoms.countThreads(
            registry,
            [
              { environmentId, id: project },
              { environmentId: legacy, id: project },
            ],
            [
              ...["a", "b", "c"].map((id) => held(id, environmentId, { task: true })),
              held("legacy-task", legacy, { task: true }),
              held("legacy-old", legacy, { settledDay: 10 }),
              held("legacy-child", legacy, { subagent: true }),
            ],
          ),
        );
        // 2 there, and here the 2 held rows with a list entry plus 2 older settled ones not held.
        expect(counted).toMatchObject({ value: 6 });
      }),
  );

  it.effect("a project removal asks nothing when the server cannot count its threads", () =>
    Effect.gen(function* () {
      const { show, remove, answer, replies, setShell } = yield* makeRemoval();
      const failsWith = Effect.fnUntraced(function* (message: string) {
        const failed = yield* remove;
        expect(failed._tag === "Failure" && squashAtomCommandFailure(failed)).toMatchObject({
          message,
        });
      });
      show({
        sequence: 5,
        held: [row("woken", { task: true }), row("started", { task: true, createdDay: 90 })],
      });
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "count failed" })),
      );
      yield* failsWith("count failed");
      // Callers report no interrupt, so a session that closes under the count must not end as one.
      yield* Queue.offer(replies, Effect.interrupt);
      yield* failsWith("Check the connection and try again.");

      const waiting = yield* Effect.forkChild(failsWith(`${TARGET.label} did not answer in time`), {
        startImmediately: true,
      });
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(waiting);

      yield* answer(0, 4);
      expect(yield* remove).toMatchObject(asks(4));
      // Nothing loaded says nothing about what the shell left out.
      setShell({});
      yield* failsWith("The environment is not connected.");
    }),
  );

  it.effect("searches read once per generation, and nothing before the first snapshot", () =>
    Effect.gen(function* () {
      const { replies, requests, atoms, registry, setShell, until } = yield* makeAtoms();
      const snapshot = shellSnapshot({ sequence: 3, asOfSequence: 3, count: 30 });
      const input = { query: "old", olderSettledBefore: before, titlesOnly: true };
      const search = atoms.searchAtom(environmentId, input);

      // That snapshot would drop the rows: loading while it is on its way, idle while offline.
      setShell({ snapshot, status: "synchronizing" });
      registry.mount(search);
      expect(registry.get(search).waiting).toBe(true);
      setShell({ snapshot, status: "cached" });
      expect(registry.get(search).waiting).toBe(false);

      const found = { matches: [], snapshotSequence: 3, threads: [row("old", { settledDay: 9 })] };
      setShell({ snapshot, status: "live", generation: 1 });
      yield* Queue.offer(replies, Effect.succeed(found));
      yield* until(search, AsyncResult.isSuccess);
      // A new snapshot reads the rows again.
      setShell({ snapshot, status: "live", generation: 2 });
      yield* Queue.offer(replies, Effect.succeed({ ...found, snapshotSequence: 8 }));
      yield* until(
        search,
        (result) => AsyncResult.getOrElse(result, () => null)?.snapshotSequence === 8,
      );
      expect(requests).toEqual([input, input]);
    }),
  );

  it.effect("re-reads counts when a single-row patch moves a thread into the older set", () =>
    Effect.gen(function* () {
      const { atoms, registry, setShell, requests } = yield* makeAtoms();
      let snapshot = liveSnapshot([
        row("running", { createdDay: 60 }),
        row("pre-cut", { createdDay: 10 }),
      ]);
      const patch = (threadId: string, sequence: number, fields: Record<string, unknown>) => {
        snapshot = applyShellStreamEvent(snapshot, patched(threadId, sequence, fields));
        setShell({ snapshot: Option.some(snapshot), generation: 1 });
      };
      setShell({ snapshot: Option.some(snapshot), generation: 1 });
      const olderSettled = atoms.olderSettledAtom(environmentId);
      registry.mount(olderSettled);
      const fromSnapshot = registry.get(olderSettled);

      patch("running", 4, { itemCount: 1 });
      patch("pre-cut", 5, { itemCount: 1 });
      yield* TestClock.adjust("500 millis");
      expect(registry.get(olderSettled)).toBe(fromSnapshot);
      expect(requests).toHaveLength(0);

      patch("pre-cut", 6, { settledOverride: "settled", settledAt: DateTime.makeUnsafe(20 * DAY) });
      yield* TestClock.adjust("500 millis");
      expect(requests).toHaveLength(1);
    }),
  );
});
