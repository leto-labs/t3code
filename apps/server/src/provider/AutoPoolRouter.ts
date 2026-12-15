import type { AutoPoolThreadClass } from "@t3tools/contracts/autoPoolHints";
import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  readAutoPools,
  AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { AutoPoolAccountLoad } from "./AutoPoolAccountLoad.ts";
import { AutoPoolRoutingHintsStore } from "./AutoPoolRoutingHintsStore.ts";
import * as ProviderInstanceLookup from "./ProviderInstanceLookup.ts";
import {
  autoPoolAccountKey,
  autoPoolChoose,
  autoPoolChooseWithHints,
  autoPoolHintFor,
  autoPoolMatchModelScope,
  AUTO_POOL_USAGE_REFRESH_INTERVAL_MS,
  autoPoolSubscriptionEligible,
  autoPoolUsageIsStale,
  autoPoolExhausted,
  autoPoolNormalizeSelection,
  autoPoolResetAt,
  autoPoolSelectionAllowed,
  type AutoPoolHeadroom,
} from "./autoPoolPolicy.ts";
import { ProviderUsageLimitError } from "@t3tools/provider-core/server/failure";

const Assignment = Schema.Struct({ memberId: ProviderInstanceId, accountKey: Schema.String });
// Files written before cached routing also carry `cooldowns`; decoding ignores the key.
// `order` preserves LRU order for numeric thread IDs that JSON objects enumerate first.
const RoutingState = Schema.Struct({
  assignments: Schema.Record(ThreadId, Assignment),
  order: Schema.optionalKey(Schema.Array(ThreadId)),
});
type RoutingEntry = {
  readonly filePath: string;
  readonly lock: Semaphore.Semaphore;
  assignments?: Map<ThreadId, typeof Assignment.Type>;
};
// Assignments only carry stickiness; dropping the oldest just lets a thread rebalance.
const MAX_ASSIGNMENTS = 4_000;
const REFRESH_TIMEOUT = "20 seconds";

export class AutoPoolRoutingStates extends Context.Reference<
  Map<ProviderInstanceId, RoutingEntry> | undefined
>("t3/provider/AutoPoolRoutingStates", { defaultValue: () => undefined }) {}
export interface AutoPoolMember {
  readonly instance: ProviderInstance;
  readonly snapshot: ServerProvider;
  readonly allowed?: boolean;
}
export interface AutoPoolReservation extends AutoPoolMember {
  readonly modelSelection: ModelSelection;
}

/** A usage read that bypasses the member's probe cache. */
export const refreshAutoPoolMember = (member: AutoPoolMember) =>
  (member.instance.invalidateCaches ?? Effect.void).pipe(
    Effect.andThen(member.instance.snapshot.refresh),
  );

export class AutoPoolRouter extends Context.Service<
  AutoPoolRouter,
  {
    readonly normalizeSelection: (
      selection: ModelSelection,
      projectId?: ProjectId,
    ) => Effect.Effect<ModelSelection, ProviderSetupError>;
    readonly hasUsageAllowance: (
      selection: ModelSelection,
      projectId?: ProjectId,
      observedAfter?: number,
    ) => Effect.Effect<boolean>;
    readonly preview: (
      selection: ModelSelection,
      projectId: ProjectId,
      threadClass: AutoPoolThreadClass,
      settings?: ServerSettings,
    ) => Effect.Effect<AutoPoolReservation | undefined, ProviderSetupError>;
    /** `exclude` holds account keys that already rejected this request. */
    readonly reserve: (
      threadId: ThreadId,
      selection: ModelSelection,
      projectId?: ProjectId,
      exclude?: ReadonlySet<string>,
      threadClass?: AutoPoolThreadClass,
    ) => Effect.Effect<AutoPoolReservation, ProviderSetupError | ProviderUsageLimitError>;
    readonly reserveCurrent: (
      threadId: ThreadId,
      selection: ModelSelection,
      projectId: ProjectId | undefined,
      member: AutoPoolMember,
    ) => Effect.Effect<boolean, ProviderSetupError>;
    readonly release: (threadId: ThreadId) => Effect.Effect<void>;
    /** Re-reads one account's usage after it rejected a request for quota. */
    readonly refreshUsage: (member: AutoPoolMember) => Effect.Effect<void>;
    readonly refreshStale: (maxAgeMs: number, projectId?: ProjectId) => Effect.Effect<void>;
  }
>()("t3/provider/AutoPoolRouter") {}

export const makeAutoPoolRouter = Effect.fn("makeAutoPoolRouter")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  /** Product name for messages, such as "Codex Auto". */
  readonly label: string;
  /** Directory under the state dir that keeps this driver's thread assignments. */
  readonly stateDirectory: string;
  readonly maxRunningTurns?: number | Effect.Effect<number>;
  readonly members: (
    projectId?: ProjectId,
    settings?: ServerSettings,
  ) => Effect.Effect<readonly AutoPoolMember[], ProviderSetupError>;
  readonly models: (members: readonly ServerProvider[]) => readonly ServerProviderModel[];
  /** Undefined when the account cannot serve the selection from its cached allowance. */
  readonly headroom: (
    provider: ServerProvider,
    selection: ModelSelection,
    now: number,
  ) => AutoPoolHeadroom | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const load = yield* AutoPoolAccountLoad;
  const hintsStore = yield* AutoPoolRoutingHintsStore;
  const filePath = path.join(config.stateDir, input.stateDirectory, `${input.instanceId}.json`);
  const states = yield* AutoPoolRoutingStates;
  const existing = states?.get(input.instanceId);
  const routing: RoutingEntry =
    existing?.filePath === filePath ? existing : { filePath, lock: Semaphore.makeUnsafe(1) };
  states?.set(input.instanceId, routing);
  const { lock } = routing;
  const error = (detail: string) =>
    new ProviderSetupError({ instanceId: input.instanceId, operation: "session", detail });
  const read = fs.readFileString(filePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(RoutingState))),
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed<typeof RoutingState.Type>({ assignments: {} })
          : Effect.fail(cause),
    }),
    Effect.mapError(() =>
      error(`${input.label} routing state could not be read. Restore it before continuing.`),
    ),
  );
  yield* lock.withPermit(
    Effect.gen(function* () {
      if (routing.assignments === undefined) {
        const { assignments, order } = yield* read;
        const ordered = new Map<ThreadId, typeof Assignment.Type>();
        for (const id of order ?? []) {
          if (Object.hasOwn(assignments, id)) ordered.set(id, assignments[id]!);
        }
        for (const [id, assignment] of Object.entries(assignments)) {
          const threadId = ThreadId.make(id);
          if (!ordered.has(threadId)) ordered.set(threadId, assignment);
        }
        routing.assignments = ordered;
      }
    }),
  );
  const tokenFor = (threadId: ThreadId) => `${input.instanceId}:${threadId}`;
  const save = (next: NonNullable<RoutingEntry["assignments"]>) => {
    while (next.size > MAX_ASSIGNMENTS) next.delete(next.keys().next().value!);
    const contents = JSON.stringify({
      assignments: Object.fromEntries(next),
      order: [...next.keys()],
    });
    return writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(() => error(`${input.label} could not persist the account assignment.`)),
      Effect.tap(() =>
        Effect.sync(() => {
          routing.assignments = next;
        }),
      ),
      Effect.uninterruptible,
    );
  };
  const unsupported = () =>
    error(
      `This model or option is not supported by every configured ${input.label} account. Refresh the provider catalog.`,
    );
  const refreshAll = (members: readonly AutoPoolMember[]) =>
    Effect.forEach(
      members,
      (member) => refreshAutoPoolMember(member).pipe(Effect.timeoutOption(REFRESH_TIMEOUT)),
      { concurrency: 4, discard: true },
    ).pipe(Effect.ignore);
  const headroomFor = (member: AutoPoolMember, selection: ModelSelection, now: number) =>
    member.allowed === false ? undefined : input.headroom(member.snapshot, selection, now);
  const modelsFor = (members: readonly AutoPoolMember[]) =>
    input.models(members.map((member) => member.snapshot));
  // Returns undefined when no account has cached allowance for the request.
  const choose = Effect.fn("AutoPoolRouter.choose")(function* (
    threadId: ThreadId | undefined,
    selection: ModelSelection,
    projectId: ProjectId | undefined,
    exclude: ReadonlySet<string>,
    threadClass: AutoPoolThreadClass,
    restrictTo?: AutoPoolMember,
    settings?: ServerSettings,
  ) {
    const dryRun = threadId === undefined;
    const members = yield* input.members(projectId, settings);
    const models = modelsFor(members);
    if (!autoPoolSelectionAllowed(models, selection)) return yield* unsupported();
    const setting =
      settings === undefined
        ? (input.maxRunningTurns ?? AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS)
        : (readAutoPools(settings.providerInstances).find(
            ({ instanceId }) => instanceId === input.instanceId,
          )?.maxRunningTurns ?? AUTO_POOL_DEFAULT_MAX_RUNNING_TURNS);
    const maxRunningTurns = typeof setting === "number" ? setting : yield* setting;
    const now = yield* Clock.currentTimeMillis;
    const activeAccount = restrictTo && autoPoolAccountKey(restrictTo.snapshot);
    const candidates = members.flatMap((member, order) => {
      const key = autoPoolAccountKey(member.snapshot);
      if (restrictTo && (member.instance !== restrictTo.instance || key !== activeAccount))
        return [];
      const headroom = headroomFor(member, selection, now);
      if (!key || !headroom || exclude.has(key)) return [];
      return [
        {
          member,
          memberId: member.instance.instanceId,
          key,
          running: load.count(key, threadId === undefined ? undefined : tokenFor(threadId)),
          headroom,
          order,
        },
      ];
    });
    const assignments = routing.assignments!;
    const sticky = threadId === undefined ? undefined : assignments.get(threadId);
    const current = candidates.find(
      (candidate) => candidate.memberId === sticky?.memberId && candidate.key === sticky.accountKey,
    );
    const effective =
      restrictTo !== undefined
        ? undefined
        : dryRun
          ? hintsStore?.peekEffective(now)
          : hintsStore?.getEffective(now);
    const poolHints =
      effective === undefined || effective.effectiveMode === "native_fallback"
        ? undefined
        : autoPoolHintFor(effective.loaded?.hints.pools, input.instanceId);
    let chosen;
    if (
      effective === undefined ||
      effective.effectiveMode === "native_fallback" ||
      poolHints === undefined
    ) {
      chosen = autoPoolChoose(candidates, { current, maxRunningTurns });
    } else {
      const hinted = autoPoolChooseWithHints(candidates, {
        current,
        maxRunningTurns,
        threadClass,
        poolHints,
        model: selection.model,
        threadPreference:
          threadId === undefined
            ? undefined
            : autoPoolHintFor(poolHints.threadPreferences, threadId),
      });
      if (effective.effectiveMode === "active") {
        chosen = hinted;
      } else {
        chosen = autoPoolChoose(candidates, { current, maxRunningTurns });
        const modelScope = autoPoolMatchModelScope(poolHints, selection.model);
        if (threadId !== undefined)
          hintsStore?.recordShadowDecision({
            ...(modelScope === undefined ? {} : { modelScope }),
            at: DateTime.formatIso(DateTime.makeUnsafe(now)),
            poolId: input.instanceId,
            threadId,
            threadClass,
            stickyAccountId: sticky?.memberId ?? null,
            nativeAccountId: chosen?.memberId ?? null,
            hintedAccountId: hinted?.memberId ?? null,
          });
      }
    }
    if (!chosen) return undefined;
    const reservation = {
      ...chosen.member,
      modelSelection: autoPoolNormalizeSelection(models, selection),
    };
    if (threadId === undefined) return reservation;
    const assignment = { memberId: chosen.memberId, accountKey: chosen.key };
    load.reserve(tokenFor(threadId), chosen.key);
    // Persist sticky touches once a thread drifts into the oldest half so restarts cannot evict it,
    // while avoiding full-file rewrites on every turn of recently used threads.
    const isNearEviction = (map: ReadonlyMap<ThreadId, unknown>, target: ThreadId) => {
      if (map.size < MAX_ASSIGNMENTS / 2) return false;
      const cutoff = Math.floor(map.size / 2);
      let index = 0;
      for (const id of map.keys()) {
        if (id === target) return true;
        if (++index >= cutoff) return false;
      }
      return false;
    };
    if (
      sticky?.memberId === assignment.memberId &&
      sticky.accountKey === assignment.accountKey &&
      !isNearEviction(assignments, threadId)
    ) {
      assignments.delete(threadId);
      assignments.set(threadId, sticky);
    } else {
      const next = new Map(assignments);
      next.delete(threadId);
      next.set(threadId, assignment);
      yield* save(next).pipe(
        Effect.onError(() => Effect.sync(() => load.release(tokenFor(threadId)))),
      );
    }
    return reservation;
  });
  const noAllowance = Effect.fn("AutoPoolRouter.noAllowance")(function* (
    threadId: ThreadId,
    selection: ModelSelection,
    projectId: ProjectId | undefined,
    exclude: ReadonlySet<string>,
  ) {
    const assignments = routing.assignments!;
    if (assignments.has(threadId)) {
      const next = new Map(assignments);
      next.delete(threadId);
      yield* save(next);
    }
    const members = yield* input.members(projectId);
    const now = yield* Clock.currentTimeMillis;
    const eligible = members.filter(
      (member) =>
        member.allowed !== false &&
        autoPoolSubscriptionEligible(member.snapshot) &&
        autoPoolAccountKey(member.snapshot) !== undefined,
    );
    const limited =
      exclude.size > 0 ||
      eligible.some((member) => autoPoolExhausted(member.snapshot, selection.model, now));
    const resets = eligible
      .map((member) => autoPoolResetAt(member.snapshot, selection.model, now))
      .filter((reset): reset is string => reset !== null && Date.parse(reset) > now)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const detail = `No ${input.label} subscription allowance is available.${resets[0] ? ` Next reported reset: ${resets[0]}.` : " Refresh usage after resolving unavailable account data."} No credits were redeemed or purchased.`;
    return yield* limited
      ? new ProviderUsageLimitError({
          detail,
          resetAt: resets[0] ?? null,
        })
      : error(detail);
  });
  return AutoPoolRouter.of({
    normalizeSelection: Effect.fn("AutoPoolRouter.normalizeSelection")(
      function* (selection, projectId) {
        const readMembers = Effect.suspend(() => input.members(projectId));
        const selectionAllowed = (models: readonly ServerProviderModel[]) =>
          autoPoolSelectionAllowed(models, selection);
        const members = yield* readMembers;
        const models = modelsFor(members);
        if (selectionAllowed(models)) return autoPoolNormalizeSelection(models, selection);

        // Startup continuations hold worker slots, so bound both the initial wait and the retry.
        const available = yield* Stream.fromIterable(members).pipe(
          Stream.mapEffect(({ instance }) => instance.snapshot.awaitFirstCheck ?? Effect.void, {
            concurrency: "unbounded",
            unordered: true,
          }),
          Stream.mapEffect(() => Effect.map(readMembers, modelsFor)),
          Stream.filter(selectionAllowed),
          Stream.runHead,
          Effect.timeoutOrElse({ duration: REFRESH_TIMEOUT, orElse: () => Effect.succeedNone }),
        );
        if (Option.isSome(available)) return autoPoolNormalizeSelection(available.value, selection);

        const current = yield* readMembers;
        const currentModels = modelsFor(current);
        if (selectionAllowed(currentModels))
          return autoPoolNormalizeSelection(currentModels, selection);

        const missingCatalogs = current.filter(
          ({ snapshot }) => snapshot.status === "error" || snapshot.models.length === 0,
        );
        if (missingCatalogs.length === 0) return yield* unsupported();
        yield* refreshAll(missingCatalogs).pipe(Effect.timeoutOption(REFRESH_TIMEOUT));
        const refreshedModels = modelsFor(yield* readMembers);
        if (!selectionAllowed(refreshedModels)) return yield* unsupported();
        return autoPoolNormalizeSelection(refreshedModels, selection);
      },
    ),
    hasUsageAllowance: Effect.fn("AutoPoolRouter.hasUsageAllowance")(
      function* (selection, projectId, observedAfter) {
        const members = yield* input.members(projectId).pipe(Effect.orElseSucceed(() => []));
        const now = yield* Clock.currentTimeMillis;
        return (
          autoPoolSelectionAllowed(modelsFor(members), selection) &&
          members.some(
            (member) =>
              autoPoolAccountKey(member.snapshot) !== undefined &&
              (observedAfter === undefined ||
                Date.parse(member.snapshot.usageLimits?.checkedAt ?? "") > observedAfter) &&
              headroomFor(member, selection, now) !== undefined,
          )
        );
      },
    ),
    preview: Effect.fn("AutoPoolRouter.preview")((selection, projectId, threadClass, settings) =>
      lock.withPermit(
        choose(undefined, selection, projectId, new Set(), threadClass, undefined, settings),
      ),
    ),
    reserve: Effect.fn("AutoPoolRouter.reserve")(function* (
      threadId,
      selection,
      projectId,
      exclude = new Set(),
      threadClass = "long_lived",
    ) {
      const cached = yield* lock.withPermit(
        choose(threadId, selection, projectId, exclude, threadClass),
      );
      if (cached) return cached;
      // Allowance can return before the next background refresh (a reset or banked credit).
      // Probes run outside the lock so one slow account cannot stall every reservation.
      yield* refreshAll(
        (yield* input.members(projectId)).filter(
          (member) =>
            member.allowed !== false && !exclude.has(autoPoolAccountKey(member.snapshot) ?? ""),
        ),
      );
      return yield* lock.withPermit(
        choose(threadId, selection, projectId, exclude, threadClass).pipe(
          Effect.filterOrElse(
            (chosen) => chosen !== undefined,
            () => noAllowance(threadId, selection, projectId, exclude),
          ),
        ),
      );
    }),
    reserveCurrent: Effect.fn("AutoPoolRouter.reserveCurrent")(
      (threadId, selection, projectId, member) =>
        lock
          .withPermit(choose(threadId, selection, projectId, new Set(), "long_lived", member))
          .pipe(Effect.map((reservation) => reservation !== undefined)),
    ),
    release: Effect.fn("AutoPoolRouter.release")((threadId) =>
      Effect.sync(() => {
        load.release(tokenFor(threadId));
      }),
    ),
    refreshUsage: Effect.fn("AutoPoolRouter.refreshUsage")((member) => refreshAll([member])),
    refreshStale: Effect.fn("AutoPoolRouter.refreshStale")(function* (maxAgeMs, projectId) {
      const now = yield* Clock.currentTimeMillis;
      const members = yield* input.members(projectId).pipe(Effect.orElseSucceed(() => []));
      yield* refreshAll(
        members.filter(
          ({ snapshot }) =>
            snapshot.usageLimits?.lastAttemptFailed === true ||
            autoPoolUsageIsStale(snapshot, now, maxAgeMs),
        ),
      );
    }),
  });
});

/** Republishes the Auto snapshot when the member list or a member's own snapshot changes. */
export const followAutoPoolMembers = Effect.fn("followAutoPoolMembers")(function* (input: {
  readonly members: () => Effect.Effect<readonly AutoPoolMember[], ProviderSetupError>;
  readonly refresh: Effect.Effect<unknown>;
}) {
  const registryChanges = yield* (yield* ProviderInstanceLookup.ProviderInstanceLookup).subscribe;
  yield* Stream.concat(Stream.succeed(undefined), registryChanges).pipe(
    Stream.switchMap(() =>
      Stream.fromEffect(input.members().pipe(Effect.orElseSucceed(() => []))).pipe(
        Stream.flatMap((accounts) =>
          Stream.concat(
            Stream.succeed(undefined),
            Stream.mergeAll(
              accounts.map((account) => account.instance.snapshot.streamChanges),
              { concurrency: "unbounded" },
            ),
          ),
        ),
      ),
    ),
    Stream.runForEach(() => input.refresh),
    Effect.forkScoped,
  );
});

/**
 * Routing reads cached allowance, so keep idle accounts current off the request path. Active
 * accounts also update from the rate limits their provider streams during turns.
 */
export const keepAutoPoolUsageFresh = (router: AutoPoolRouter["Service"]) =>
  router
    .refreshStale(AUTO_POOL_USAGE_REFRESH_INTERVAL_MS)
    .pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(AUTO_POOL_USAGE_REFRESH_INTERVAL_MS))),
      Effect.forkScoped,
    );
