import {
  AUTO_POOL_HINTS_DEFAULT_TTL_SECONDS,
  AUTO_POOL_HINTS_QUOTA_FAILURE_WINDOW_MS,
  AUTO_POOL_HINTS_RECENT_DIVERGENCES_LIMIT,
  type AutoPoolHintEffectiveMode,
  type AutoPoolRoutingHintsEnvelope,
  type AutoPoolShadowDivergence,
  type AutoPoolShadowStats,
} from "@t3tools/contracts/autoPoolHints";
import * as Context from "effect/Context";

const emptyShadowStats = (): AutoPoolShadowStats => ({
  totalDecisions: 0,
  agreements: 0,
  divergences: 0,
  recentDivergences: [],
});

export function makeAutoPoolRoutingHintsStore() {
  let loaded:
    | {
        readonly hints: AutoPoolRoutingHintsEnvelope;
        readonly receivedAtMs: number;
        readonly expiresAtMs: number;
        expired: boolean;
      }
    | undefined;
  let lastEffectiveMode: AutoPoolHintEffectiveMode = "native_fallback";
  let shadow = emptyShadowStats();
  const quotaFailures = new Map<string, number[]>();

  const peekEffective = (nowMs: number) => {
    const expired = loaded !== undefined && (loaded.expired || loaded.expiresAtMs <= nowMs);
    const effectiveMode: AutoPoolHintEffectiveMode = expired
      ? "native_fallback"
      : (loaded?.hints.mode ?? "native_fallback");
    return { loaded, effectiveMode, expired };
  };

  const getEffective = (nowMs: number) => {
    const effective = peekEffective(nowMs);
    // Latch expiry once reached so backward wall-clock adjustments cannot reactivate stale hints.
    if (loaded !== undefined && effective.expired) loaded.expired = true;
    if (effective.effectiveMode !== lastEffectiveMode) {
      shadow = emptyShadowStats();
      lastEffectiveMode = effective.effectiveMode;
    }
    return { ...effective, shadow };
  };

  const pruneQuotaFailures = (accountKey: string, nowMs: number) => {
    const timestamps = quotaFailures.get(accountKey);
    if (timestamps === undefined) return undefined;
    const cutoff = nowMs - AUTO_POOL_HINTS_QUOTA_FAILURE_WINDOW_MS;
    const first = timestamps.findIndex((at) => at >= cutoff);
    if (first === -1) {
      quotaFailures.delete(accountKey);
      return undefined;
    }
    if (first > 0) timestamps.splice(0, first);
    return timestamps;
  };

  return {
    getEffective,
    peekEffective,
    replace(hints: AutoPoolRoutingHintsEnvelope, nowMs: number) {
      // Observe expiry before refresh, even if nobody read hints during the expired interval.
      getEffective(nowMs);
      loaded = {
        hints,
        receivedAtMs: nowMs,
        expiresAtMs: nowMs + (hints.ttlSeconds ?? AUTO_POOL_HINTS_DEFAULT_TTL_SECONDS) * 1000,
        expired: false,
      };
      return getEffective(nowMs);
    },
    clear(nowMs: number) {
      loaded = undefined;
      shadow = emptyShadowStats();
      return getEffective(nowMs);
    },
    recordShadowDecision(decision: AutoPoolShadowDivergence) {
      const agreed = decision.nativeAccountId === decision.hintedAccountId;
      shadow = {
        totalDecisions: shadow.totalDecisions + 1,
        agreements: shadow.agreements + Number(agreed),
        divergences: shadow.divergences + Number(!agreed),
        recentDivergences: agreed
          ? shadow.recentDivergences
          : [
              ...shadow.recentDivergences.slice(1 - AUTO_POOL_HINTS_RECENT_DIVERGENCES_LIMIT),
              decision,
            ],
      };
    },
    recordQuotaFailure(accountKey: string, nowMs: number) {
      // Prune keys for accounts that stopped receiving traffic as well as this account.
      for (const key of quotaFailures.keys()) pruneQuotaFailures(key, nowMs);
      const timestamps = quotaFailures.get(accountKey);
      if (timestamps === undefined) quotaFailures.set(accountKey, [nowMs]);
      else timestamps.push(nowMs);
    },
    recentQuotaFailureCount(accountKey: string, nowMs: number) {
      return pruneQuotaFailures(accountKey, nowMs)?.length ?? 0;
    },
  };
}

export class AutoPoolRoutingHintsStore extends Context.Reference<
  ReturnType<typeof makeAutoPoolRoutingHintsStore> | undefined
>("t3/provider/AutoPoolRoutingHintsStore", { defaultValue: () => undefined }) {}
