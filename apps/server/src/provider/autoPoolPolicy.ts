import {
  AUTO_POOL_HINTS_DEFAULT_FLOOR_PERCENT,
  type AutoPoolAccountHint,
  type AutoPoolModelScopeKey,
  type AutoPoolPoolHints,
  type AutoPoolThreadClass,
  type AutoPoolThreadPreference,
} from "@t3tools/contracts/autoPoolHints";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type {
  ServerProvider,
  ServerProviderAuthStatus,
  ServerProviderModel,
} from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import { isClaudeSubscriptionWindow } from "./claudeUsageLimits.ts";

export const AUTO_POOL_USAGE_REFRESH_INTERVAL_MS = Duration.toMillis(Duration.minutes(10));

export function autoPoolUsageIsStale(provider: ServerProvider, now: number, maxAgeMs: number) {
  const limits = provider.usageLimits;
  return (
    limits === undefined ||
    now - Date.parse(limits.checkedAt) > maxAgeMs ||
    limits.windows.some(
      (window) => now - Date.parse(window.observedAt ?? limits.checkedAt) > maxAgeMs,
    )
  );
}

export function autoPoolAccountKey(provider: ServerProvider): string | undefined {
  const workspace = provider.auth.workspaceId;
  const email = provider.auth.email?.trim().toLowerCase();
  return workspace && email ? `${workspace}:${email}` : undefined;
}

function autoPoolEligible(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status === "authenticated"
  );
}

const CLAUDE_NON_SUBSCRIPTION_AUTH = new Set(["apiKey", "bedrock", "customEndpoint"]);

export function autoPoolSubscriptionEligible(provider: ServerProvider): boolean {
  if (!autoPoolEligible(provider)) return false;
  const type = provider.auth.type;
  return provider.driver === "claudeAgent"
    ? type !== undefined && !CLAUDE_NON_SUBSCRIPTION_AUTH.has(type)
    : provider.driver === "codex" && type === "chatgpt";
}

/** Auto is signed in when any member is; it is signed out only when every member is. */
export function autoPoolAuthStatus(members: readonly ServerProvider[]): ServerProviderAuthStatus {
  if (members.some((member) => member.auth.status === "authenticated")) return "authenticated";
  return members.length > 0 && members.every((member) => member.auth.status === "unauthenticated")
    ? "unauthenticated"
    : "unknown";
}

function intersectOptions(
  models: readonly ServerProviderModel[],
): readonly ProviderOptionDescriptor[] {
  return (models[0]?.capabilities?.optionDescriptors ?? []).flatMap<ProviderOptionDescriptor>(
    (descriptor) => {
      const peers = models.map((model) =>
        model.capabilities?.optionDescriptors?.find((option) => option.id === descriptor.id),
      );
      if (peers.some((peer) => peer?.type !== descriptor.type)) return [];
      if (descriptor.type === "boolean") return [{ ...descriptor, currentValue: false }];
      const choices = descriptor.options.filter((choice) =>
        peers.every(
          (peer) =>
            peer?.type === "select" && peer.options.some((option) => option.id === choice.id),
        ),
      );
      if (choices.length === 0) return [];
      const preferred = choices.find((choice) => choice.isDefault)?.id ?? choices[0]!.id;
      return [
        {
          ...descriptor,
          options: choices.map((choice) => ({ ...choice, isDefault: choice.id === preferred })),
          currentValue: preferred,
        },
      ];
    },
  );
}

/**
 * The models every member offers, with only the options every member accepts. `prepare` lets a
 * driver fill in an option a member omits because it has a single implicit value.
 */
export function autoPoolModels(
  members: readonly ServerProvider[],
  prepare: (model: ServerProviderModel) => ServerProviderModel = (model) => model,
): readonly ServerProviderModel[] {
  if (members.length === 0) return [];
  return members[0]!.models.flatMap((model) => {
    const discovered = members.flatMap((member) =>
      member.models.filter((peer) => peer.slug === model.slug),
    );
    if (
      discovered.length !== members.length ||
      discovered.some((peer) => peer.capabilities?.optionDescriptors === undefined)
    )
      return [];
    const peers = discovered.map(prepare);
    const options = intersectOptions(peers);
    // Removing a required selection category would let a client's implicit default bypass the pool.
    if (
      peers.some((peer) =>
        (peer.capabilities?.optionDescriptors ?? []).some(
          (option) => !options.some((common) => common.id === option.id),
        ),
      )
    )
      return [];
    return [{ ...model, capabilities: { ...model.capabilities!, optionDescriptors: options } }];
  });
}

export function autoPoolSelectionAllowed(
  models: readonly ServerProviderModel[],
  selection: ModelSelection,
): boolean {
  const model = models.find((candidate) => candidate.slug === selection.model);
  if (!model) return false;
  const seen = new Set<string>();
  return (selection.options ?? []).every((option) => {
    if (seen.has(option.id)) return false;
    seen.add(option.id);
    const descriptor = model.capabilities?.optionDescriptors?.find(
      (candidate) => candidate.id === option.id,
    );
    return descriptor?.type === "boolean"
      ? typeof option.value === "boolean"
      : descriptor?.type === "select" &&
          descriptor.options.some((choice) => choice.id === option.value);
  });
}

/** Makes every option explicit, so no member applies its own default. */
export function autoPoolNormalizeSelection(
  models: readonly ServerProviderModel[],
  selection: ModelSelection,
): ModelSelection {
  const model = models.find((candidate) => candidate.slug === selection.model);
  return {
    ...selection,
    options: (model?.capabilities?.optionDescriptors ?? []).map((descriptor) => {
      const explicit = selection.options?.find((option) => option.id === descriptor.id);
      return (
        explicit ?? {
          id: descriptor.id,
          value:
            descriptor.type === "boolean"
              ? false
              : (descriptor.options.find((choice) => choice.isDefault)?.id ??
                descriptor.options[0]!.id),
        }
      );
    }),
  };
}

// Claude names its model-scoped weekly windows by id and reports paid extra usage as a window.
const appliesTo =
  (provider: ServerProvider) =>
  (window: ServerProviderUsageWindow, model: string | undefined): boolean =>
    provider.driver === "claudeAgent"
      ? isClaudeSubscriptionWindow(window) && windowLimitsModel(window, model ?? null)
      : (window.model === undefined || window.model === model) &&
        (window.modelIds === undefined || (model !== undefined && window.modelIds.includes(model)));

/**
 * Which pooled report row a member's window joins, or undefined when it is not subscription
 * allowance. Claude's window ids name their model scope; other drivers scope by model or limit.
 */
export function autoPoolWindowGroup(
  provider: ServerProvider,
  window: ServerProviderUsageWindow,
): string | undefined {
  if (provider.driver !== "claudeAgent")
    return `${window.kind}:${window.model ?? window.limitId ?? ""}`;
  return isClaudeSubscriptionWindow(window) ? `${window.kind}:${window.id}` : undefined;
}

/**
 * The last published windows that limit `model` (account-wide ones when it is undefined),
 * however old. A failed probe keeps the previous windows; one past its reset no longer limits.
 */
function autoPoolWindows(
  provider: ServerProvider,
  model: string | undefined,
  now: number,
): readonly ServerProviderUsageWindow[] | undefined {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable) return undefined;
  return limits.windows
    .filter((window) => appliesTo(provider)(window, model))
    .map((window) => autoPoolCurrentWindow(window, now));
}

export const autoPoolCurrentWindow = (window: ServerProviderUsageWindow, now: number) =>
  window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now
    ? { ...window, usedPercent: 0 }
    : window;

export function autoPoolExhausted(
  provider: ServerProvider,
  model: string | undefined,
  now: number,
): boolean {
  return (
    autoPoolWindows(provider, model, now)?.some((window) => window.usedPercent >= 100) === true
  );
}

/** When every spent window that limits `model` has reset, or null when one has no reset time. */
export function autoPoolResetAt(
  provider: ServerProvider,
  model: string | undefined,
  now: number,
): string | null {
  const exhausted = (autoPoolWindows(provider, model, now) ?? []).filter(
    (window) => window.usedPercent >= 100,
  );
  if (
    exhausted.length === 0 ||
    exhausted.some((window) => !Number.isFinite(Date.parse(window.resetsAt ?? "")))
  )
    return null;
  return exhausted
    .map((window) => window.resetsAt!)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1)!;
}

export interface AutoPoolHeadroom {
  /** The tightest applicable window. */
  readonly remaining: number;
  /** The long window that limits this model most; its reset decides the order. */
  readonly binding: {
    readonly kind: ServerProviderUsageWindow["kind"] | undefined;
    readonly remaining: number;
    readonly resetsAt: number | undefined;
  };
}

/** Undefined when usage is unavailable or an applicable window is spent. */
export function autoPoolHeadroom(
  provider: ServerProvider,
  model: string | undefined,
  now: number,
  includeExhausted = false,
): AutoPoolHeadroom | undefined {
  const windows = autoPoolWindows(provider, model, now);
  if (
    !windows ||
    (provider.driver !== "claudeAgent" && !windows.some((window) => !window.limitId)) ||
    (!includeExhausted && windows.some((window) => window.usedPercent >= 100))
  )
    return undefined;
  const long = windows.filter((window) => window.kind === "weekly" || window.kind === "monthly");
  const reset = (window: ServerProviderUsageWindow) =>
    window.resetsAt === undefined ? undefined : Date.parse(window.resetsAt);
  const binding = (long.length > 0 ? long : windows).toSorted(
    (a, b) =>
      b.usedPercent - a.usedPercent ||
      (reset(a) ?? Number.POSITIVE_INFINITY) - (reset(b) ?? Number.POSITIVE_INFINITY),
  )[0];
  return {
    remaining: Math.min(100, ...windows.map((window) => 100 - window.usedPercent)),
    binding: binding
      ? { kind: binding.kind, remaining: 100 - binding.usedPercent, resetsAt: reset(binding) }
      : { kind: undefined, remaining: 100, resetsAt: undefined },
  };
}

interface AutoPoolCandidate {
  readonly headroom: AutoPoolHeadroom;
  readonly running: number;
  /** Position in the pool settings; the last tie-break. */
  readonly order: number;
}

/**
 * Allowance left at a reset is lost and later allowance carries over, so the account whose
 * binding window resets first goes first. Percentages from different plans are not
 * capacities, so accounts without reset data fall back to remaining percentage.
 */
function autoPoolCompare(maxRunningTurns: number) {
  return (a: AutoPoolCandidate, b: AutoPoolCandidate): number => {
    const full = Number(a.running >= maxRunningTurns) - Number(b.running >= maxRunningTurns);
    if (full !== 0) return full;
    const resetA = a.headroom.binding.resetsAt;
    const resetB = b.headroom.binding.resetsAt;
    if (resetA === undefined && resetB === undefined)
      return (
        b.headroom.remaining - a.headroom.remaining || a.running - b.running || a.order - b.order
      );
    if (resetA === undefined) return 1;
    if (resetB === undefined) return -1;
    return (
      resetA - resetB ||
      a.running - b.running ||
      b.headroom.remaining - a.headroom.remaining ||
      a.order - b.order
    );
  };
}

const belowFloor = (candidate: AutoPoolCandidate) =>
  candidate.headroom.binding.remaining < AUTO_POOL_HINTS_DEFAULT_FLOOR_PERCENT;

/**
 * The order for new threads: reset order, but accounts below the floor go last. A thread started
 * on one would move at its next turn and lose its prompt cache.
 */
export function autoPoolRank<C extends AutoPoolCandidate>(
  candidates: readonly C[],
  maxRunningTurns: number,
): C[] {
  const ranked = candidates.toSorted(autoPoolCompare(maxRunningTurns));
  return [...ranked.filter((candidate) => !belowFloor(candidate)), ...ranked.filter(belowFloor)];
}

/**
 * Switching accounts loses the prompt cache, so a thread keeps its current account until
 * that account falls below the floor and another account is above it.
 */
export function autoPoolChoose<C extends AutoPoolCandidate>(
  candidates: readonly C[],
  input: { readonly current?: C | undefined; readonly maxRunningTurns: number },
): C | undefined {
  const ranked = autoPoolRank(candidates, input.maxRunningTurns);
  const current = input.current;
  if (current === undefined) return ranked[0];
  if (!belowFloor(current)) return current;
  return ranked.find((candidate) => candidate !== current && !belowFloor(candidate)) ?? current;
}

interface HintedCandidate extends AutoPoolCandidate {
  readonly memberId: ProviderInstanceId;
}

interface HintRankingInput {
  readonly maxRunningTurns: number;
  readonly threadClass: AutoPoolThreadClass;
  readonly model?: string | undefined;
  readonly poolHints?: AutoPoolPoolHints | undefined;
  readonly threadPreference?: AutoPoolThreadPreference | undefined;
}

export const autoPoolEffectiveFloorPercent = (hint: AutoPoolAccountHint | undefined) =>
  hint?.floorPercent ?? AUTO_POOL_HINTS_DEFAULT_FLOOR_PERCENT;

export const autoPoolEffectiveScore = (
  hint: AutoPoolAccountHint | undefined,
  threadClass: AutoPoolThreadClass,
) => hint?.classScores?.[threadClass] ?? hint?.score ?? 0;

export function autoPoolHintFor<K extends string, V>(
  hints: Readonly<Record<K, V>> | undefined,
  key: K,
): V | undefined {
  return hints !== undefined && Object.hasOwn(hints, key) ? hints[key] : undefined;
}

export function autoPoolMatchModelScope(
  poolHints: AutoPoolPoolHints | undefined,
  model: string | undefined,
): AutoPoolModelScopeKey | undefined {
  if (poolHints?.byModelScope === undefined || model === undefined) return undefined;
  const normalizedModel = model.trim().toLowerCase();
  if (normalizedModel === "") return undefined;

  let best: AutoPoolModelScopeKey | undefined;
  for (const scopeKey of Object.keys(poolHints.byModelScope)) {
    if (normalizedModel === scopeKey) return scopeKey;
    if (
      best !== undefined &&
      (scopeKey.length < best.length || (scopeKey.length === best.length && scopeKey >= best))
    ) {
      continue;
    }
    for (
      let index = normalizedModel.indexOf(scopeKey);
      index !== -1;
      index = normalizedModel.indexOf(scopeKey, index + 1)
    ) {
      const end = index + scopeKey.length;
      const before = normalizedModel[index - 1];
      if (
        (index === 0 || before === "-" || before === "/") &&
        (end === normalizedModel.length || normalizedModel[end] === "-")
      ) {
        best = scopeKey;
        break;
      }
    }
  }
  return best;
}

export function autoPoolAccountHintFor(
  poolHints: AutoPoolPoolHints | undefined,
  memberId: ProviderInstanceId,
  model?: string,
): AutoPoolAccountHint | undefined {
  const base = autoPoolHintFor(poolHints?.accounts, memberId);
  const scopeKey = autoPoolMatchModelScope(poolHints, model);
  const scoped =
    scopeKey === undefined
      ? undefined
      : autoPoolHintFor(autoPoolHintFor(poolHints?.byModelScope, scopeKey), memberId);
  if (scoped === undefined) return base;
  if (base === undefined) return scoped;

  const quarantined = base.quarantined || (scoped.quarantined ?? base.quarantined);
  const drain = base.drain || (scoped.drain ?? base.drain);
  const floorPercent = scoped.floorPercent ?? base.floorPercent;
  const score = scoped.score ?? base.score;
  const classScores =
    scoped.score !== undefined
      ? scoped.classScores
      : scoped.classScores !== undefined
        ? { ...base.classScores, ...scoped.classScores }
        : base.classScores;
  const reason = scoped.reason ?? base.reason;
  return {
    ...(quarantined === undefined ? {} : { quarantined }),
    ...(drain === undefined ? {} : { drain }),
    ...(floorPercent === undefined ? {} : { floorPercent }),
    ...(score === undefined ? {} : { score }),
    ...(classScores === undefined ? {} : { classScores }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function isQuarantinedProbeTarget(
  candidate: HintedCandidate,
  threadPreference: AutoPoolThreadPreference | undefined,
  avoided: boolean,
  maxRunningTurns: number,
): boolean {
  return (
    !avoided &&
    candidate.running < maxRunningTurns &&
    threadPreference?.allowQuarantinedProbe === true &&
    threadPreference.preferredAccountId === candidate.memberId
  );
}

function softExcluded(
  candidate: HintedCandidate,
  hint: AutoPoolAccountHint | undefined,
  avoided: boolean,
  probeTarget = false,
) {
  if (probeTarget) return false;
  return (
    hint?.quarantined === true ||
    hint?.drain === true ||
    avoided ||
    candidate.headroom.binding.remaining < autoPoolEffectiveFloorPercent(hint)
  );
}

export function autoPoolRankWithHints<C extends HintedCandidate>(
  candidates: readonly C[],
  { maxRunningTurns, threadClass, poolHints, threadPreference, model }: HintRankingInput,
): C[] {
  if (poolHints === undefined) return autoPoolRank(candidates, maxRunningTurns);
  const compareNative = autoPoolCompare(maxRunningTurns);
  const avoidedIds = new Set(threadPreference?.avoidAccountIds);
  const evaluated = candidates.map((candidate) => {
    const hint = autoPoolAccountHintFor(poolHints, candidate.memberId, model);
    const avoided = avoidedIds.has(candidate.memberId);
    const probeTarget = isQuarantinedProbeTarget(
      candidate,
      threadPreference,
      avoided,
      maxRunningTurns,
    );
    const quarantined = !probeTarget && hint?.quarantined === true;
    const excluded = softExcluded(candidate, hint, avoided, probeTarget);
    return {
      candidate,
      full: Number(candidate.running >= maxRunningTurns),
      quarantined,
      excluded,
      preferred: Number(!excluded && threadPreference?.preferredAccountId === candidate.memberId),
      score: autoPoolEffectiveScore(hint, threadClass),
    };
  });
  const eligible = evaluated
    .filter((entry) => !entry.excluded)
    .toSorted(
      (a, b) =>
        a.full - b.full ||
        b.preferred - a.preferred ||
        b.score - a.score ||
        compareNative(a.candidate, b.candidate),
    )
    .map(({ candidate }) => candidate);
  // Keep non-quarantined soft-excluded seats ahead of quarantined seats so healthy-but-draining
  // seats win fallback before degraded seats; if every seat is quarantined, pick highest score.
  const softFallback = autoPoolRank(
    evaluated
      .filter((entry) => entry.excluded && !entry.quarantined)
      .map(({ candidate }) => candidate),
    maxRunningTurns,
  );
  const quarantinedFallback = evaluated
    .filter((entry) => entry.quarantined)
    .toSorted(
      (a, b) => a.full - b.full || b.score - a.score || compareNative(a.candidate, b.candidate),
    )
    .map(({ candidate }) => candidate);
  return [...eligible, ...softFallback, ...quarantinedFallback];
}

export function autoPoolChooseWithHints<C extends HintedCandidate>(
  candidates: readonly C[],
  input: HintRankingInput & { readonly current?: C | undefined },
): C | undefined {
  const { current, poolHints, threadPreference, model } = input;
  if (poolHints === undefined) {
    return autoPoolChoose(candidates, { current, maxRunningTurns: input.maxRunningTurns });
  }
  const avoidedIds = new Set(threadPreference?.avoidAccountIds);
  const probeTarget = candidates.find((candidate) =>
    isQuarantinedProbeTarget(
      candidate,
      threadPreference,
      avoidedIds.has(candidate.memberId),
      input.maxRunningTurns,
    ),
  );
  if (probeTarget !== undefined) {
    return probeTarget;
  }
  const currentHint =
    current === undefined ? undefined : autoPoolAccountHintFor(poolHints, current.memberId, model);
  const currentQuarantined = currentHint?.quarantined === true;
  if (
    current !== undefined &&
    !currentQuarantined &&
    current.headroom.binding.remaining >= autoPoolEffectiveFloorPercent(currentHint)
  ) {
    return current;
  }
  const ranked = autoPoolRankWithHints(candidates, input);
  if (current === undefined) return ranked[0];
  const eligibleReplacement = ranked.find((candidate) => {
    if (candidate === current) return false;
    const avoided = avoidedIds.has(candidate.memberId);
    return !softExcluded(
      candidate,
      autoPoolAccountHintFor(poolHints, candidate.memberId, model),
      avoided,
      isQuarantinedProbeTarget(candidate, threadPreference, avoided, input.maxRunningTurns),
    );
  });
  if (eligibleReplacement !== undefined) return eligibleReplacement;
  if (currentQuarantined) {
    const nonQuarantinedReplacement = ranked.find(
      (candidate) =>
        candidate !== current &&
        autoPoolAccountHintFor(poolHints, candidate.memberId, model)?.quarantined !== true,
    );
    if (nonQuarantinedReplacement !== undefined) return nonQuarantinedReplacement;
  }
  return current;
}

/** Why an account is or is not next in line, for agents reading the usage report. */
export function autoPoolNote(
  candidate: AutoPoolCandidate | undefined,
  rank: number,
  maxRunningTurns: number,
  hint?: {
    readonly drain?: boolean | undefined;
    readonly quarantined?: boolean | undefined;
    readonly floorPercent?: number | undefined;
    readonly effectiveScore?: number;
    readonly hinted: boolean;
  },
): string {
  if (candidate === undefined) return "Not used: no allowance for any model, or no usage data.";
  const { binding } = candidate.headroom;
  const parts = [
    rank === 0 ? "First choice for new threads" : `Choice ${rank + 1} for new threads`,
    binding.kind === undefined
      ? "No subscription usage window observed"
      : binding.resetsAt === undefined
        ? `${binding.kind} window ${Math.round(binding.remaining)}% left, reset unknown`
        : `${binding.kind} window ${Math.round(binding.remaining)}% left, resets ${DateTime.formatIso(DateTime.makeUnsafe(binding.resetsAt))}`,
    `${candidate.running} of ${maxRunningTurns} running turns`,
  ];
  if (candidate.running >= maxRunningTurns)
    parts.push(
      hint?.hinted
        ? "at the cap (lower priority for new threads)"
        : "at the cap, so new threads go elsewhere",
    );
  const floor = hint?.floorPercent ?? AUTO_POOL_HINTS_DEFAULT_FLOOR_PERCENT;
  if (hint?.hinted) {
    if (hint.quarantined) parts.push("quarantined (routing sidelined)");
    if (hint.drain) parts.push("draining (fallback for new threads)");
    if (hint.floorPercent !== undefined) parts.push(`hinted floor ${floor}%`);
    if (hint.effectiveScore !== undefined) parts.push(`hint score ${hint.effectiveScore}`);
  }
  if (binding.remaining < floor)
    parts.push(
      hint?.hinted
        ? `below ${floor}% (threads can move if another preferred account has allowance)`
        : `below ${floor}%, so threads move off at their next turn`,
    );
  return `${parts.join("; ")}.`;
}
