import {
  AUTO_POOL_HINTS_MAX_MODEL_SCOPES_PER_POOL,
  AUTO_POOL_HINTS_MAX_THREAD_PREFERENCES_PER_POOL,
  AutoPoolRoutingHintsEnvelope,
  type AutoPoolRoutingHintsSnapshot,
  type AutoPoolAccountStatusSnapshot,
} from "@t3tools/contracts/autoPoolHints";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoPoolAccountLoad from "./AutoPoolAccountLoad.ts";
import * as AutoPoolRouter from "./AutoPoolRouter.ts";
import * as AutoPoolRoutingHintsStore from "./AutoPoolRoutingHintsStore.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  autoPoolAccountHintFor,
  autoPoolAccountKey,
  autoPoolEffectiveFloorPercent,
  autoPoolEffectiveScore,
  autoPoolExhausted,
  autoPoolHeadroom,
  autoPoolHintFor,
  autoPoolRank,
  autoPoolRankWithHints,
  autoPoolSubscriptionEligible,
} from "./autoPoolPolicy.ts";

export class AutoPoolHintsValidationError extends Schema.TaggedError<AutoPoolHintsValidationError>()(
  "AutoPoolHintsValidationError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Invalid Auto Pool routing hints.";
  }
}

export class AutoPoolRoutingHints extends Context.Service<
  AutoPoolRoutingHints,
  {
    readonly getSnapshot: Effect.Effect<AutoPoolRoutingHintsSnapshot>;
    readonly replaceHints: (
      rawBody: unknown,
    ) => Effect.Effect<AutoPoolRoutingHintsSnapshot, AutoPoolHintsValidationError>;
    readonly clearHints: () => Effect.Effect<AutoPoolRoutingHintsSnapshot>;
  }
>()("t3/provider/AutoPoolRoutingHints") {}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const decodeHints = Schema.decodeUnknownEffect(AutoPoolRoutingHintsEnvelope);

function hasOversizedRawPoolField(
  rawBody: unknown,
  field: "threadPreferences" | "byModelScope",
  limit: number,
): boolean {
  if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) return false;
  const pools = Reflect.get(rawBody, "pools");
  if (typeof pools !== "object" || pools === null || Array.isArray(pools)) return false;
  for (const pool of Object.values(pools)) {
    if (typeof pool !== "object" || pool === null || Array.isArray(pool)) continue;
    const entries = Reflect.get(pool, field);
    if (
      typeof entries === "object" &&
      entries !== null &&
      !Array.isArray(entries) &&
      Object.keys(entries).length > limit
    ) {
      return true;
    }
  }
  return false;
}

const hasOversizedRawModelScopes = (rawBody: unknown) =>
  hasOversizedRawPoolField(rawBody, "byModelScope", AUTO_POOL_HINTS_MAX_MODEL_SCOPES_PER_POOL);

const make = Effect.gen(function* () {
  const providedStore = yield* AutoPoolRoutingHintsStore.AutoPoolRoutingHintsStore;
  if (providedStore === undefined)
    return yield* Effect.die("Auto Pool routing hints store was not provided.");
  const store = providedStore;
  const load = yield* AutoPoolAccountLoad.AutoPoolAccountLoad;
  const states = yield* AutoPoolRouter.AutoPoolRoutingStates;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;

  const snapshot = Effect.fn("AutoPoolRoutingHints.snapshot")(function* (
    update?: typeof store.getEffective,
  ): Effect.fn.Return<AutoPoolRoutingHintsSnapshot> {
    const configs = yield* settings.getCachedAutoPools;
    const providers = new Map(
      (yield* registry.getProviders).map((provider) => [provider.instanceId, provider]),
    );
    const now = yield* Clock.currentTimeMillis;
    const { loaded, effectiveMode, expired, shadow } = update?.(now) ?? store.getEffective(now);
    const pools = Object.fromEntries(
      configs.map(({ instanceId, maxRunningTurns, memberIds }) => {
        const poolHints =
          effectiveMode === "native_fallback"
            ? undefined
            : autoPoolHintFor(loaded?.hints.pools, instanceId);
        const assigned = new Map<string, number>();
        for (const assignment of states?.get(instanceId)?.assignments?.values() ?? []) {
          const assignmentId = `${assignment.memberId}\0${assignment.accountKey}`;
          assigned.set(assignmentId, (assigned.get(assignmentId) ?? 0) + 1);
        }
        const members = memberIds.flatMap((memberId, order) => {
          const provider = providers.get(memberId);
          if (provider?.enabled !== true) return [];
          const key = autoPoolAccountKey(provider);
          const accountKey = key ?? memberId;
          return [
            {
              memberId,
              order,
              provider,
              key,
              accountKey,
              eligible: autoPoolSubscriptionEligible(provider),
              activeTurns: load.count(accountKey),
              assignedThreads: key === undefined ? 0 : (assigned.get(`${memberId}\0${key}`) ?? 0),
              recentQuotaFailures: store.recentQuotaFailureCount(accountKey, now),
            },
          ];
        });
        const accountStatuses = (
          model?: string,
        ): Readonly<Record<ProviderInstanceId, AutoPoolAccountStatusSnapshot>> => {
          const evaluated = members.map((member) => {
            const { provider, memberId, order, key, activeTurns, eligible } = member;
            const headroom = autoPoolHeadroom(provider, model, now, true);
            const exhausted = autoPoolExhausted(provider, model, now);
            const candidate =
              eligible && key !== undefined && headroom !== undefined && !exhausted
                ? { memberId, order, running: activeTurns, headroom }
                : undefined;
            return { ...member, headroom, exhausted, candidate };
          });
          const candidates = evaluated.flatMap(({ candidate }) => candidate ?? []);
          const ranks = (ranked: typeof candidates) =>
            new Map(ranked.map(({ memberId }, index) => [memberId, index + 1]));
          const nativeRanks = ranks(autoPoolRank(candidates, maxRunningTurns));
          const hintedRanks =
            poolHints === undefined
              ? undefined
              : ranks(
                  autoPoolRankWithHints(candidates, {
                    maxRunningTurns,
                    threadClass: "long_lived",
                    poolHints,
                    model,
                  }),
                );
          return Object.fromEntries(
            evaluated.map(
              ({
                memberId,
                accountKey,
                activeTurns,
                assignedThreads,
                recentQuotaFailures,
                headroom,
                exhausted,
              }) => {
                const hint = autoPoolAccountHintFor(poolHints, memberId, model);
                const reset = headroom?.binding.resetsAt;
                return [
                  memberId,
                  {
                    accountKey,
                    activeTurns,
                    assignedThreads,
                    recentQuotaFailures,
                    drain: hint?.drain ?? false,
                    quarantined: hint?.quarantined ?? false,
                    floorPercent: autoPoolEffectiveFloorPercent(hint),
                    effectiveScores: {
                      default: hint?.score ?? 0,
                      ephemeral: autoPoolEffectiveScore(hint, "ephemeral"),
                      long_lived: autoPoolEffectiveScore(hint, "long_lived"),
                    },
                    headroomRemaining: headroom?.remaining ?? null,
                    bindingResetsAt:
                      reset !== undefined && Number.isFinite(reset) ? iso(reset) : null,
                    exhausted,
                    nativeRank: nativeRanks.get(memberId) ?? null,
                    hintedRank: hintedRanks?.get(memberId) ?? null,
                    ...(hint?.reason === undefined ? {} : { reason: hint.reason }),
                  },
                ];
              },
            ),
          );
        };
        const accounts = accountStatuses();
        const scopeKeys = Object.keys(poolHints?.byModelScope ?? {});
        return [
          instanceId,
          {
            maxRunningTurns,
            accounts,
            ...(scopeKeys.length === 0
              ? {}
              : {
                  byModelScope: Object.fromEntries(
                    scopeKeys.map((key) => [key, accountStatuses(key)]),
                  ),
                }),
          },
        ];
      }),
    );
    return {
      effectiveMode,
      receivedAt: loaded === undefined ? null : iso(loaded.receivedAtMs),
      expiresAt: loaded === undefined ? null : iso(loaded.expiresAtMs),
      ttlRemainingSeconds:
        loaded === undefined || expired
          ? 0
          : Math.max(0, Math.ceil((loaded.expiresAtMs - now) / 1000)),
      expired,
      hints: loaded?.hints ?? null,
      pools,
      shadow,
    };
  });

  return AutoPoolRoutingHints.of({
    getSnapshot: snapshot(),
    replaceHints: Effect.fn("AutoPoolRoutingHints.replaceHints")(function* (rawBody) {
      if (hasOversizedRawModelScopes(rawBody)) {
        return yield* new AutoPoolHintsValidationError({
          cause: `byModelScope exceeds ${AUTO_POOL_HINTS_MAX_MODEL_SCOPES_PER_POOL} entries`,
        });
      }
      if (
        hasOversizedRawPoolField(
          rawBody,
          "threadPreferences",
          AUTO_POOL_HINTS_MAX_THREAD_PREFERENCES_PER_POOL,
        )
      ) {
        return yield* new AutoPoolHintsValidationError({
          cause: `threadPreferences exceeds ${AUTO_POOL_HINTS_MAX_THREAD_PREFERENCES_PER_POOL} entries`,
        });
      }
      const hints = yield* decodeHints(rawBody).pipe(
        Effect.mapError((cause) => new AutoPoolHintsValidationError({ cause })),
      );
      return yield* snapshot((now) => store.replace(hints, now));
    }),
    clearHints: Effect.fn("AutoPoolRoutingHints.clearHints")(() => snapshot(store.clear)),
  });
});

export const layer = Layer.effect(AutoPoolRoutingHints, make);
