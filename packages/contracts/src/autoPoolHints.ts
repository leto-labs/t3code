import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const AUTO_POOL_HINTS_HTTP_PATH = "/api/provider/auto-pool-hints";
export const AUTO_POOL_HINTS_DEFAULT_TTL_SECONDS = 300;
export const AUTO_POOL_HINTS_MIN_TTL_SECONDS = 10;
export const AUTO_POOL_HINTS_MAX_TTL_SECONDS = 3600;
export const AUTO_POOL_HINTS_DEFAULT_FLOOR_PERCENT = 5;
export const AUTO_POOL_HINTS_MAX_FLOOR_PERCENT = 95;
export const AUTO_POOL_HINTS_MAX_MODEL_SCOPES_PER_POOL = 16;
export const AUTO_POOL_HINTS_MAX_THREAD_PREFERENCES_PER_POOL = 256;
export const AUTO_POOL_HINTS_QUOTA_FAILURE_WINDOW_MS = 15 * 60_000;
export const AUTO_POOL_HINTS_RECENT_DIVERGENCES_LIMIT = 20;

export const AutoPoolHintMode = Schema.Literals(["shadow", "active"]);
export type AutoPoolHintMode = typeof AutoPoolHintMode.Type;

export const AutoPoolHintEffectiveMode = Schema.Literals(["active", "shadow", "native_fallback"]);
export type AutoPoolHintEffectiveMode = typeof AutoPoolHintEffectiveMode.Type;

export const AutoPoolThreadClass = Schema.Literals(["ephemeral", "long_lived"]);
export type AutoPoolThreadClass = typeof AutoPoolThreadClass.Type;

const ISO_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function daysInMonth(year: number, month: number): number {
  if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) return 29;
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

function isValidIsoDateTime(value: string): boolean {
  const match = ISO_DATE_TIME_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[7] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return true;
}

const ValidIsoDateTime = IsoDateTime.check(
  Schema.makeFilter(isValidIsoDateTime, {
    expected: "a valid ISO-8601 date-time string with timezone",
  }),
);

const FloorPercent = Schema.Finite.check(
  Schema.isBetween({
    minimum: 0,
    maximum: AUTO_POOL_HINTS_MAX_FLOOR_PERCENT,
  }),
);
const Reason = TrimmedString.check(Schema.isMaxLength(240));

export const AutoPoolAccountHint = Schema.Struct({
  score: Schema.optionalKey(Schema.Finite),
  drain: Schema.optionalKey(Schema.Boolean),
  quarantined: Schema.optionalKey(Schema.Boolean),
  floorPercent: Schema.optionalKey(FloorPercent),
  classScores: Schema.optionalKey(
    Schema.Struct({
      ephemeral: Schema.optionalKey(Schema.Finite),
      long_lived: Schema.optionalKey(Schema.Finite),
    }),
  ),
  reason: Schema.optionalKey(Reason),
});
export type AutoPoolAccountHint = typeof AutoPoolAccountHint.Type;

export const AutoPoolThreadPreference = Schema.Struct({
  preferredAccountId: Schema.optionalKey(ProviderInstanceId),
  avoidAccountIds: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  allowQuarantinedProbe: Schema.optionalKey(Schema.Boolean),
});
export type AutoPoolThreadPreference = typeof AutoPoolThreadPreference.Type;

export const AutoPoolModelScopeKey = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,31}$/),
);
export type AutoPoolModelScopeKey = typeof AutoPoolModelScopeKey.Type;

export const AutoPoolPoolHints = Schema.Struct({
  accounts: Schema.Record(ProviderInstanceId, AutoPoolAccountHint),
  byModelScope: Schema.optionalKey(
    Schema.Record(
      AutoPoolModelScopeKey,
      Schema.Record(ProviderInstanceId, AutoPoolAccountHint),
    ).check(Schema.isMaxProperties(AUTO_POOL_HINTS_MAX_MODEL_SCOPES_PER_POOL)),
  ),
  threadPreferences: Schema.optionalKey(
    Schema.Record(ThreadId, AutoPoolThreadPreference).check(
      Schema.isMaxProperties(AUTO_POOL_HINTS_MAX_THREAD_PREFERENCES_PER_POOL),
    ),
  ),
});
export type AutoPoolPoolHints = typeof AutoPoolPoolHints.Type;

export const AutoPoolRoutingHintsEnvelope = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  mode: AutoPoolHintMode,
  revision: NonNegativeInt,
  emittedAt: ValidIsoDateTime,
  ttlSeconds: Schema.optionalKey(
    Schema.Finite.check(
      Schema.isBetween({
        minimum: AUTO_POOL_HINTS_MIN_TTL_SECONDS,
        maximum: AUTO_POOL_HINTS_MAX_TTL_SECONDS,
      }),
    ),
  ),
  emitter: Schema.optionalKey(TrimmedNonEmptyString),
  pools: Schema.Record(ProviderInstanceId, AutoPoolPoolHints),
});
export type AutoPoolRoutingHintsEnvelope = typeof AutoPoolRoutingHintsEnvelope.Type;

export const AutoPoolShadowDivergence = Schema.Struct({
  at: IsoDateTime,
  poolId: ProviderInstanceId,
  threadId: ThreadId,
  threadClass: AutoPoolThreadClass,
  modelScope: Schema.optionalKey(AutoPoolModelScopeKey),
  stickyAccountId: Schema.NullOr(ProviderInstanceId),
  nativeAccountId: Schema.NullOr(ProviderInstanceId),
  hintedAccountId: Schema.NullOr(ProviderInstanceId),
});
export type AutoPoolShadowDivergence = typeof AutoPoolShadowDivergence.Type;

export const AutoPoolShadowStats = Schema.Struct({
  totalDecisions: NonNegativeInt,
  agreements: NonNegativeInt,
  divergences: NonNegativeInt,
  recentDivergences: Schema.Array(AutoPoolShadowDivergence).check(
    Schema.isMaxLength(AUTO_POOL_HINTS_RECENT_DIVERGENCES_LIMIT),
  ),
});
export type AutoPoolShadowStats = typeof AutoPoolShadowStats.Type;

export const AutoPoolAccountStatusSnapshot = Schema.Struct({
  accountKey: Schema.String,
  activeTurns: NonNegativeInt,
  assignedThreads: NonNegativeInt,
  recentQuotaFailures: NonNegativeInt,
  drain: Schema.Boolean,
  quarantined: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  floorPercent: FloorPercent,
  effectiveScores: Schema.Struct({
    default: Schema.Finite,
    ephemeral: Schema.Finite,
    long_lived: Schema.Finite,
  }),
  headroomRemaining: Schema.NullOr(Schema.Finite),
  bindingResetsAt: Schema.NullOr(IsoDateTime),
  exhausted: Schema.Boolean,
  nativeRank: Schema.NullOr(PositiveInt),
  hintedRank: Schema.NullOr(PositiveInt),
  reason: Schema.optionalKey(Reason),
});
export type AutoPoolAccountStatusSnapshot = typeof AutoPoolAccountStatusSnapshot.Type;

export const AutoPoolPoolStatusSnapshot = Schema.Struct({
  maxRunningTurns: PositiveInt,
  accounts: Schema.Record(ProviderInstanceId, AutoPoolAccountStatusSnapshot),
  byModelScope: Schema.optionalKey(
    Schema.Record(
      AutoPoolModelScopeKey,
      Schema.Record(ProviderInstanceId, AutoPoolAccountStatusSnapshot),
    ),
  ),
});
export type AutoPoolPoolStatusSnapshot = typeof AutoPoolPoolStatusSnapshot.Type;

export const AutoPoolRoutingHintsSnapshot = Schema.Struct({
  effectiveMode: AutoPoolHintEffectiveMode,
  receivedAt: Schema.NullOr(IsoDateTime),
  expiresAt: Schema.NullOr(IsoDateTime),
  ttlRemainingSeconds: NonNegativeInt,
  expired: Schema.Boolean,
  hints: Schema.NullOr(AutoPoolRoutingHintsEnvelope),
  pools: Schema.Record(ProviderInstanceId, AutoPoolPoolStatusSnapshot),
  shadow: AutoPoolShadowStats,
});
export type AutoPoolRoutingHintsSnapshot = typeof AutoPoolRoutingHintsSnapshot.Type;
