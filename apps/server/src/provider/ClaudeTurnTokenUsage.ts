import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { OrchestrationV2ProviderThreadNativeMetadata } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeTurnState, TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

function finiteNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

const BILLED_USAGE_FIELDS = [
  "input_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
] as const;

function addKnownCount(finalCount: unknown, earlierCounts: ReadonlyArray<unknown>): unknown {
  const counts = [finalCount, ...earlierCounts]
    .map(finiteNonNegativeInteger)
    .filter((count) => count !== undefined);
  return counts.length === 0 ? finalCount : counts.reduce((sum, count) => sum + count, 0);
}

// Steering aborts the current segment; each SDK result reports only that segment's usage.
function withEarlierSegmentUsage(
  usage: Record<string, unknown>,
  earlierSegmentUsage: ReadonlyArray<unknown>,
): Record<string, unknown> {
  if (earlierSegmentUsage.length === 0) return usage;
  const segments = earlierSegmentUsage.map((segment) => (segment ?? {}) as Record<string, unknown>);
  const total = { ...usage };
  for (const field of BILLED_USAGE_FIELDS) {
    total[field] = addKnownCount(
      usage[field],
      segments.map((segment) => segment[field]),
    );
  }
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  total.output_tokens_details = {
    ...outputDetails,
    thinking_tokens: addKnownCount(
      outputDetails?.thinking_tokens,
      segments.map(
        (segment) =>
          (segment.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens,
      ),
    ),
  };
  return total;
}

export interface ClaudeModelLedgerEntry {
  readonly input: number;
  readonly output: number;
  readonly cachedInput: number | undefined;
  readonly cacheCreation: number | undefined;
}

/** Per-model totals from the SDK's `modelUsage`, which grows across turns in a Claude session. */
export type ClaudeModelLedger = ReadonlyMap<string, ClaudeModelLedgerEntry>;

export interface ClaudeLedgerUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
}

export type PersistedClaudeModelLedger = NonNullable<
  OrchestrationV2ProviderThreadNativeMetadata["claudeModelLedger"]
>;

export type ClaudeModelLedgerScope = PersistedClaudeModelLedger["scope"];

export interface RecordedClaudeModelLedger {
  readonly turnOrdinal: number;
  readonly scope: ClaudeModelLedgerScope;
  readonly claudeCodeVersion?: string;
  readonly lastMessageUuid?: string;
  readonly ledger: ClaudeModelLedger;
}

function normalizeNonEmptyString(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function claudeLedgersEqual(left: ClaudeModelLedger, right: ClaudeModelLedger): boolean {
  if (left.size !== right.size) return false;
  for (const [model, leftEntry] of left) {
    const rightEntry = right.get(model);
    if (
      rightEntry === undefined ||
      leftEntry.input !== rightEntry.input ||
      leftEntry.output !== rightEntry.output ||
      leftEntry.cachedInput !== rightEntry.cachedInput ||
      leftEntry.cacheCreation !== rightEntry.cacheCreation
    ) {
      return false;
    }
  }
  return true;
}

export function encodeClaudeModelLedger(
  recorded: RecordedClaudeModelLedger,
): PersistedClaudeModelLedger {
  const models: Record<
    string,
    {
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cachedInputTokens?: number;
      readonly cacheCreationTokens?: number;
    }
  > = {};
  for (const [model, entry] of recorded.ledger) {
    models[model] = {
      inputTokens: entry.input,
      outputTokens: entry.output,
      ...(entry.cachedInput === undefined ? {} : { cachedInputTokens: entry.cachedInput }),
      ...(entry.cacheCreation === undefined ? {} : { cacheCreationTokens: entry.cacheCreation }),
    };
  }
  const claudeCodeVersion = normalizeNonEmptyString(recorded.claudeCodeVersion);
  const lastMessageUuid = normalizeNonEmptyString(recorded.lastMessageUuid);
  return {
    turnOrdinal: recorded.turnOrdinal,
    scope: recorded.scope,
    ...(claudeCodeVersion === undefined ? {} : { claudeCodeVersion }),
    ...(lastMessageUuid === undefined ? {} : { lastMessageUuid }),
    models,
  };
}

export function decodeClaudeModelLedger(
  persisted: PersistedClaudeModelLedger | undefined,
): RecordedClaudeModelLedger | undefined {
  if (persisted === undefined) return undefined;
  const entries = Object.entries(persisted.models);
  if (entries.length === 0) return undefined;
  const ledger = new Map<string, ClaudeModelLedgerEntry>();
  for (const [model, entry] of entries) {
    ledger.set(model, {
      input: entry.inputTokens,
      output: entry.outputTokens,
      cachedInput: entry.cachedInputTokens,
      cacheCreation: entry.cacheCreationTokens,
    });
  }
  const claudeCodeVersion = normalizeNonEmptyString(persisted.claudeCodeVersion);
  const lastMessageUuid = normalizeNonEmptyString(persisted.lastMessageUuid);
  return {
    turnOrdinal: persisted.turnOrdinal,
    scope: persisted.scope,
    ...(claudeCodeVersion === undefined ? {} : { claudeCodeVersion }),
    ...(lastMessageUuid === undefined ? {} : { lastMessageUuid }),
    ledger,
  };
}

/** Unknown when absent or empty: a process that did model work never reports an empty ledger. */
export function claudeModelLedger(modelUsage: unknown): ClaudeModelLedger | undefined {
  if (typeof modelUsage !== "object" || modelUsage === null) return undefined;
  if (Object.keys(modelUsage).length === 0) return undefined;
  const ledger = new Map<string, ClaudeModelLedgerEntry>();
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const fields = (entry ?? {}) as Record<string, unknown>;
    const input = finiteNonNegativeInteger(fields.inputTokens);
    const output = finiteNonNegativeInteger(fields.outputTokens);
    if (input === undefined || output === undefined) return undefined;
    const cachedInput =
      fields.cacheReadInputTokens == null
        ? undefined
        : finiteNonNegativeInteger(fields.cacheReadInputTokens);
    const cacheCreation =
      fields.cacheCreationInputTokens == null
        ? undefined
        : finiteNonNegativeInteger(fields.cacheCreationInputTokens);
    if (
      (fields.cacheReadInputTokens != null && cachedInput === undefined) ||
      (fields.cacheCreationInputTokens != null && cacheCreation === undefined)
    ) {
      return undefined;
    }
    ledger.set(model, {
      input: input + (cachedInput ?? 0) + (cacheCreation ?? 0),
      output,
      cachedInput,
      cacheCreation,
    });
  }
  return ledger;
}

/** The window each model in the SDK's `modelUsage` is measured against, as Claude Code resolved it. */
export function claudeReportedContextWindows(modelUsage: unknown): ReadonlyMap<string, number> {
  const windows = new Map<string, number>();
  if (typeof modelUsage !== "object" || modelUsage === null) return windows;
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const window = finiteNonNegativeInteger(
      (entry as Record<string, unknown> | null)?.contextWindow,
    );
    if (window !== undefined && window > 0) windows.set(model, window);
  }
  return windows;
}

const CLAUDE_1M_SUFFIX = /\[1m\]$/i;

/**
 * The window Claude Code reported for `apiModelId`. Claude Code drops the `[1m]` suffix from a
 * Claude model id before sending it, so `anthropic/claude-opus-5-5[1m]` reports usage under
 * `anthropic/claude-opus-5-5`, while other ids keep the suffix.
 */
export function claudeReportedContextWindow(
  windows: ReadonlyMap<string, number>,
  apiModelId: string,
): number | undefined {
  const exact = windows.get(apiModelId);
  if (exact !== undefined || !CLAUDE_1M_SUFFIX.test(apiModelId)) return exact;
  return windows.get(apiModelId.replace(CLAUDE_1M_SUFFIX, ""));
}

/** Ledger growth since `previous`. Unknown without a baseline or when a counter goes backwards. */
export function claudeLedgerDelta(
  previous: ClaudeModelLedger | undefined,
  current: ClaudeModelLedger | undefined,
): ClaudeLedgerUsage | undefined {
  if (previous === undefined || current === undefined) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let cachedInputKnown = true;
  let cacheCreationKnown = true;
  for (const [model, before] of previous) {
    const after = current.get(model);
    if (after === undefined || after.input < before.input || after.output < before.output) {
      return undefined;
    }
    if (
      before.cachedInput === undefined ||
      after.cachedInput === undefined ||
      after.cachedInput < before.cachedInput
    ) {
      cachedInputKnown = false;
    }
    if (
      before.cacheCreation === undefined ||
      after.cacheCreation === undefined ||
      after.cacheCreation < before.cacheCreation
    ) {
      cacheCreationKnown = false;
    }
  }
  for (const [model, after] of current) {
    const before = previous.get(model);
    inputTokens += after.input - (before?.input ?? 0);
    outputTokens += after.output - (before?.output ?? 0);
    if (after.cachedInput === undefined) {
      cachedInputKnown = false;
    } else if (cachedInputKnown) {
      cachedInputTokens += after.cachedInput - (before?.cachedInput ?? 0);
    }
    if (after.cacheCreation === undefined) {
      cacheCreationKnown = false;
    } else if (cacheCreationKnown) {
      cacheCreationTokens += after.cacheCreation - (before?.cacheCreation ?? 0);
    }
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputKnown ? { cachedInputTokens } : {}),
    ...(cacheCreationKnown ? { cacheCreationTokens } : {}),
  };
}

function claudeResultMainUsageTotals(usage: unknown): ClaudeLedgerUsage | undefined {
  if (typeof usage !== "object" || usage === null) return undefined;
  const fields = usage as Record<string, unknown>;
  const uncachedInput = finiteNonNegativeInteger(fields.input_tokens);
  const outputTokens = finiteNonNegativeInteger(fields.output_tokens);
  if (uncachedInput === undefined || outputTokens === undefined) return undefined;
  const cachedInput =
    fields.cache_read_input_tokens == null
      ? undefined
      : finiteNonNegativeInteger(fields.cache_read_input_tokens);
  const cacheCreation =
    fields.cache_creation_input_tokens == null
      ? undefined
      : finiteNonNegativeInteger(fields.cache_creation_input_tokens);
  if (
    (fields.cache_read_input_tokens != null && cachedInput === undefined) ||
    (fields.cache_creation_input_tokens != null && cacheCreation === undefined)
  ) {
    return undefined;
  }
  return {
    inputTokens: uncachedInput + (cachedInput ?? 0) + (cacheCreation ?? 0),
    outputTokens,
    ...(cachedInput === undefined ? {} : { cachedInputTokens: cachedInput }),
    ...(cacheCreation === undefined ? {} : { cacheCreationTokens: cacheCreation }),
  };
}

function ledgerCoversMainTotals(delta: ClaudeLedgerUsage, mainUsage: ClaudeLedgerUsage): boolean {
  return delta.inputTokens >= mainUsage.inputTokens && delta.outputTokens >= mainUsage.outputTokens;
}

export function sanitizeClaudeLedgerDeltaForResult(
  delta: ClaudeLedgerUsage,
  resultUsage: unknown,
): ClaudeLedgerUsage | undefined {
  const mainUsage = claudeResultMainUsageTotals(resultUsage);
  if (mainUsage === undefined) return delta;
  if (!ledgerCoversMainTotals(delta, mainUsage)) return undefined;
  const otherInputTokens = delta.inputTokens - mainUsage.inputTokens;
  const mainCached = mainUsage.cachedInputTokens ?? 0;
  const mainCacheCreation = mainUsage.cacheCreationTokens ?? 0;
  let cachedInputTokens =
    delta.cachedInputTokens !== undefined && delta.cachedInputTokens >= mainCached
      ? delta.cachedInputTokens
      : undefined;
  let cacheCreationTokens =
    delta.cacheCreationTokens !== undefined && delta.cacheCreationTokens >= mainCacheCreation
      ? delta.cacheCreationTokens
      : undefined;
  const otherCached = cachedInputTokens === undefined ? 0 : cachedInputTokens - mainCached;
  const otherCacheCreation =
    cacheCreationTokens === undefined ? 0 : cacheCreationTokens - mainCacheCreation;
  if (otherCached + otherCacheCreation > otherInputTokens) {
    if (otherCached > otherInputTokens) cachedInputTokens = undefined;
    if (otherCacheCreation > otherInputTokens) cacheCreationTokens = undefined;
    const remainingCached = cachedInputTokens === undefined ? 0 : cachedInputTokens - mainCached;
    const remainingCreation =
      cacheCreationTokens === undefined ? 0 : cacheCreationTokens - mainCacheCreation;
    if (remainingCached + remainingCreation > otherInputTokens) {
      cachedInputTokens = undefined;
      cacheCreationTokens = undefined;
    }
  }
  return {
    inputTokens: delta.inputTokens,
    outputTokens: delta.outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
  };
}

export type ClaudeResumeTranscriptEvidence =
  | "saved_ledger_verified"
  | "no_saved_ledger"
  | "unverified";

export interface ResumedClaudeLedgerResolution {
  readonly delta: ClaudeLedgerUsage | undefined;
  readonly scope: ClaudeModelLedgerScope;
}

/**
 * Resolves the first result's ledger growth and accounting scope after `--resume`.
 * Modern Claude CLIs continue from the `cost-state` ledger saved in the session transcript;
 * older CLIs reset `modelUsage` to zero per process.
 */
export function resolveResumedClaudeLedger(
  baseline: Pick<RecordedClaudeModelLedger, "ledger" | "scope" | "claudeCodeVersion">,
  currentLedger: ClaudeModelLedger | undefined,
  resultUsage: unknown,
  currentClaudeCodeVersion?: string,
  transcriptEvidence: ClaudeResumeTranscriptEvidence = "unverified",
): ResumedClaudeLedgerResolution {
  if (currentLedger === undefined) {
    return { delta: undefined, scope: "unknown" };
  }
  const previousVersion = normalizeNonEmptyString(baseline.claudeCodeVersion);
  const currentVersion = normalizeNonEmptyString(currentClaudeCodeVersion);
  if (previousVersion !== currentVersion) {
    return { delta: undefined, scope: "unknown" };
  }

  const mainUsage = claudeResultMainUsageTotals(resultUsage);
  const freshDelta = claudeLedgerDelta(new Map(), currentLedger);

  if (baseline.scope === "process") {
    const sameKnownVersion = previousVersion !== undefined && previousVersion === currentVersion;
    if (
      sameKnownVersion &&
      transcriptEvidence !== "saved_ledger_verified" &&
      freshDelta !== undefined &&
      (mainUsage === undefined || ledgerCoversMainTotals(freshDelta, mainUsage))
    ) {
      return {
        delta: sanitizeClaudeLedgerDeltaForResult(freshDelta, resultUsage),
        scope: "process",
      };
    }
    return { delta: undefined, scope: "unknown" };
  }

  const cumulativeDelta = claudeLedgerDelta(baseline.ledger, currentLedger);

  if (baseline.scope === "cumulative") {
    if (
      transcriptEvidence === "saved_ledger_verified" &&
      cumulativeDelta !== undefined &&
      (mainUsage === undefined || ledgerCoversMainTotals(cumulativeDelta, mainUsage))
    ) {
      return {
        delta: sanitizeClaudeLedgerDeltaForResult(cumulativeDelta, resultUsage),
        scope: "cumulative",
      };
    }
    return { delta: undefined, scope: "unknown" };
  }

  // `fresh` or `unknown`: establishing `cumulative` requires independent transcript `cost-state`
  // evidence so a reset-mode CLI's totals are never misclassified as cumulative.
  if (transcriptEvidence === "saved_ledger_verified") {
    if (
      cumulativeDelta !== undefined &&
      (mainUsage === undefined || ledgerCoversMainTotals(cumulativeDelta, mainUsage))
    ) {
      return {
        delta: sanitizeClaudeLedgerDeltaForResult(cumulativeDelta, resultUsage),
        scope: "cumulative",
      };
    }
    if (
      freshDelta !== undefined &&
      mainUsage !== undefined &&
      ledgerCoversMainTotals(freshDelta, mainUsage)
    ) {
      return {
        delta: sanitizeClaudeLedgerDeltaForResult(freshDelta, resultUsage),
        scope: "process",
      };
    }
    return { delta: undefined, scope: "unknown" };
  }

  if (transcriptEvidence === "no_saved_ledger") {
    if (
      freshDelta !== undefined &&
      (mainUsage === undefined || ledgerCoversMainTotals(freshDelta, mainUsage))
    ) {
      return {
        delta: sanitizeClaudeLedgerDeltaForResult(freshDelta, resultUsage),
        scope: "process",
      };
    }
    return { delta: undefined, scope: "unknown" };
  }

  // Unverified transcript: only establish `process` when cumulative growth is mathematically ruled out.
  const hasPositiveMainUsage =
    mainUsage !== undefined && (mainUsage.inputTokens > 0 || mainUsage.outputTokens > 0);
  if (!hasPositiveMainUsage) {
    if (cumulativeDelta === undefined && freshDelta !== undefined) {
      return {
        delta: sanitizeClaudeLedgerDeltaForResult(freshDelta, resultUsage),
        scope: "process",
      };
    }
    return { delta: undefined, scope: "unknown" };
  }

  if (cumulativeDelta !== undefined && ledgerCoversMainTotals(cumulativeDelta, mainUsage)) {
    return { delta: undefined, scope: "unknown" };
  }
  if (freshDelta !== undefined && ledgerCoversMainTotals(freshDelta, mainUsage)) {
    return {
      delta: sanitizeClaudeLedgerDeltaForResult(freshDelta, resultUsage),
      scope: "process",
    };
  }
  return { delta: undefined, scope: "unknown" };
}

export function addClaudeLedgerUsage(
  left: ClaudeLedgerUsage | undefined,
  right: ClaudeLedgerUsage | undefined,
): ClaudeLedgerUsage | undefined {
  if (left === undefined || right === undefined) return undefined;
  const cachedInputTokens =
    left.cachedInputTokens !== undefined && right.cachedInputTokens !== undefined
      ? left.cachedInputTokens + right.cachedInputTokens
      : undefined;
  const cacheCreationTokens =
    left.cacheCreationTokens !== undefined && right.cacheCreationTokens !== undefined
      ? left.cacheCreationTokens + right.cacheCreationTokens
      : undefined;
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
  };
}

export interface ClaudeTurnObservations {
  // Models on the turn's root assistant messages.
  readonly rootModels?: ReadonlySet<string>;
  // Ledger growth across every result this turn consumed, including steered segments.
  readonly ledger?: ClaudeLedgerUsage | undefined;
}

export function normalizeClaudeTurnTokenUsage(
  result:
    | {
        readonly subtype: SDKResultMessage["subtype"];
        readonly usage?: unknown;
        readonly local_command?: unknown;
      }
    | undefined,
  hasSubagents: boolean,
  terminalStatus: RuntimeTurnState,
  earlierSegmentUsage: ReadonlyArray<unknown> = [],
  observed: ClaudeTurnObservations = {},
): TurnTokenUsage {
  const observedFields = {
    ...(observed.rootModels !== undefined && observed.rootModels.size > 0
      ? { models: [...observed.rootModels] }
      : {}),
    ...(typeof result?.local_command === "string" && result.local_command.length > 0
      ? { localCommand: true }
      : {}),
  };
  const finalUsage = result?.usage as Record<string, unknown> | undefined;
  const usage = withEarlierSegmentUsage(finalUsage ?? {}, earlierSegmentUsage);
  const uncachedInputTokens = finiteNonNegativeInteger(usage.input_tokens);
  const cachedInputTokens = finiteNonNegativeInteger(usage.cache_read_input_tokens);
  const cacheCreationTokens = finiteNonNegativeInteger(usage.cache_creation_input_tokens);
  const rawOutputTokens = finiteNonNegativeInteger(usage.output_tokens);
  const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
  const thinkingTokens = finiteNonNegativeInteger(outputDetails?.thinking_tokens);
  const cachedInputContribution = usage.cache_read_input_tokens == null ? 0 : cachedInputTokens;
  const cacheCreationContribution =
    usage.cache_creation_input_tokens == null ? 0 : cacheCreationTokens;
  const inputTokens =
    uncachedInputTokens !== undefined &&
    cachedInputContribution !== undefined &&
    cacheCreationContribution !== undefined
      ? uncachedInputTokens + cachedInputContribution + cacheCreationContribution
      : undefined;
  const hasKnownUsage =
    uncachedInputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    cacheCreationTokens !== undefined ||
    rawOutputTokens !== undefined;
  const hasPositiveUsage =
    (uncachedInputTokens ?? 0) +
      (cachedInputTokens ?? 0) +
      (cacheCreationTokens ?? 0) +
      (rawOutputTokens ?? 0) >
    0;

  if (!hasKnownUsage || (result?.subtype !== "success" && !hasPositiveUsage)) {
    return {
      usageStatus: "unavailable",
      usageScope: "main_agent",
      hasSubagents,
      ...observedFields,
    };
  }

  // The result omits subagent and compaction work that the process-wide ledger records.
  let otherUsage: TurnTokenUsage["otherUsage"];
  if (
    observed.ledger !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    observed.ledger.inputTokens >= inputTokens &&
    observed.ledger.outputTokens >= rawOutputTokens
  ) {
    const otherInputTokens = observed.ledger.inputTokens - inputTokens;
    const otherOutputTokens = observed.ledger.outputTokens - rawOutputTokens;
    const rawOtherCached =
      observed.ledger.cachedInputTokens !== undefined &&
      cachedInputContribution !== undefined &&
      observed.ledger.cachedInputTokens >= cachedInputContribution
        ? observed.ledger.cachedInputTokens - cachedInputContribution
        : undefined;
    const rawOtherCacheCreation =
      observed.ledger.cacheCreationTokens !== undefined &&
      cacheCreationContribution !== undefined &&
      observed.ledger.cacheCreationTokens >= cacheCreationContribution
        ? observed.ledger.cacheCreationTokens - cacheCreationContribution
        : undefined;
    const cacheSplitValid =
      (rawOtherCached ?? 0) + (rawOtherCacheCreation ?? 0) <= otherInputTokens;
    otherUsage = {
      inputTokens: otherInputTokens,
      outputTokens: otherOutputTokens,
      ...(cacheSplitValid && rawOtherCached !== undefined
        ? { cachedInputTokens: rawOtherCached }
        : {}),
      ...(cacheSplitValid && rawOtherCacheCreation !== undefined
        ? { cacheCreationTokens: rawOtherCacheCreation }
        : {}),
    };
  }
  const commonUsage = {
    ...observedFields,
    ...(otherUsage === undefined ? {} : { otherUsage }),
    usageScope: "main_agent",
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(thinkingTokens !== undefined && rawOutputTokens !== undefined
      ? { reasoningTokens: Math.min(rawOutputTokens, thinkingTokens) }
      : {}),
    hasSubagents,
  } as const;
  if (
    terminalStatus === "completed" &&
    result?.subtype === "success" &&
    finiteNonNegativeInteger(finalUsage?.input_tokens) !== undefined &&
    finiteNonNegativeInteger(finalUsage?.output_tokens) !== undefined &&
    inputTokens !== undefined &&
    rawOutputTokens !== undefined &&
    BILLED_USAGE_FIELDS.every(
      (field) =>
        finalUsage?.[field] == null || finiteNonNegativeInteger(finalUsage[field]) !== undefined,
    )
  ) {
    return {
      ...commonUsage,
      usageStatus: "complete",
      inputTokens,
      outputTokens: rawOutputTokens,
    };
  }
  return {
    ...commonUsage,
    usageStatus: "partial",
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(rawOutputTokens !== undefined ? { outputTokens: rawOutputTokens } : {}),
  };
}
