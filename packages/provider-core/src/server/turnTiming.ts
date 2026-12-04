import type {
  ModelSelection,
  OrchestrationV2ProviderTurnTiming,
  ProviderTurnServiceTier,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

function normalizeServiceTierValue(value: unknown): ProviderTurnServiceTier | undefined {
  if (typeof value === "boolean") {
    return value ? "fast" : "standard";
  }
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  switch (normalized) {
    case "standard":
    case "default":
    case "auto":
      return "standard";
    case "priority":
      return "priority";
    case "ultrafast":
      return "ultrafast";
    case "fast":
      return "fast";
    default:
      return undefined;
  }
}

/**
 * Resolves the effective service tier for a turn from a provider-reported applied tier (when
 * available) or the turn's requested `ModelSelection` options (`serviceTier` / `fastMode`),
 * defaulting to `"standard"`.
 */
export function resolveProviderTurnServiceTier(
  modelSelection: Pick<ModelSelection, "options"> | undefined,
  appliedTier?: string | boolean | null | undefined,
): ProviderTurnServiceTier {
  const fromApplied = normalizeServiceTierValue(appliedTier);
  if (fromApplied !== undefined) return fromApplied;
  const options = modelSelection?.options ?? [];
  const requestedTier = options.find((option) => option.id === "serviceTier")?.value;
  const fromTierOption = normalizeServiceTierValue(requestedTier);
  if (fromTierOption !== undefined) return fromTierOption;
  const requestedFastMode = options.find((option) => option.id === "fastMode")?.value;
  const fromFastMode = normalizeServiceTierValue(requestedFastMode);
  if (fromFastMode !== undefined) return fromFastMode;
  return "standard";
}

function medianInt(values: ReadonlyArray<number>): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[middle]!);
  return Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

/**
 * Tracks exact queue, model inference, foreground tool, API roundtrip, TTFT, and output throughput
 * intervals across a single provider turn. Async yielded tools (e.g. backgrounded Codex PTY
 * commands) exit the foreground set at `onToolYield` so subsequent model inference is not
 * misclassified as tool wait.
 */
export class TurnTimingTracker {
  private queueMs: number;
  private readonly hasRunRequestedAt: boolean;
  private readonly runRequestedAtMs: number;
  private phase: "inference" | "tool" | "paused" = "inference";
  private phaseStartedAtMs: number;
  private lastEventMs: number;
  private firstTokenSeenInCall = false;
  private callCountedInPhase = false;
  private hasInferenceActivity = false;
  private inferenceMs = 0;
  private toolMs = 0;
  private inferredApiCalls = 0;
  private reportedApiCalls = 0;
  private readonly activeForegroundTools = new Set<string>();
  private toolStepBoundaryInferenceMs: number | null = null;
  private readonly ttftSamplesMs: Array<number> = [];

  constructor(input: {
    readonly turnStartedAt: DateTime.Utc;
    readonly runRequestedAt?: DateTime.Utc | undefined;
  }) {
    const startedMs = DateTime.toEpochMillis(input.turnStartedAt);
    this.hasRunRequestedAt = input.runRequestedAt !== undefined;
    this.runRequestedAtMs =
      input.runRequestedAt === undefined ? startedMs : DateTime.toEpochMillis(input.runRequestedAt);
    this.queueMs = Math.max(0, Math.round(startedMs - this.runRequestedAtMs));
    this.phaseStartedAtMs = startedMs;
    this.lastEventMs = startedMs;
  }

  private clamp(now: DateTime.Utc): number {
    const ms = DateTime.toEpochMillis(now);
    const clamped = Math.max(this.lastEventMs, ms);
    this.lastEventMs = clamped;
    return clamped;
  }

  private resumeIfPaused(t: number): void {
    if (this.phase !== "paused") return;
    this.phase = "inference";
    this.phaseStartedAtMs = t;
    this.firstTokenSeenInCall = false;
    this.callCountedInPhase = false;
    this.hasInferenceActivity = false;
  }

  /**
   * Moves the turn's start boundary forward to the provider's native start notification when a
   * turn was registered earlier on an unstarted acknowledgement (e.g. Codex `startedAt: null`).
   */
  markNativeStart(now: DateTime.Utc): void {
    if (
      this.inferenceMs > 0 ||
      this.toolMs > 0 ||
      this.hasInferenceActivity ||
      this.inferredApiCalls > 0 ||
      this.reportedApiCalls > 0 ||
      this.activeForegroundTools.size > 0
    ) {
      return;
    }
    const t = this.clamp(now);
    if (this.hasRunRequestedAt) {
      this.queueMs = Math.max(0, Math.round(t - this.runRequestedAtMs));
    }
    this.phaseStartedAtMs = t;
  }

  /**
   * Ends the current inference segment without finalizing the turn (e.g. while holding a completed
   * segment waiting on a pending steer). Elapsed pause time is excluded from `inferenceMs`.
   */
  pause(now: DateTime.Utc, options?: { readonly hasModelActivity?: boolean }): void {
    const t = this.clamp(now);
    this.toolStepBoundaryInferenceMs = null;
    if (this.phase === "inference") {
      if (this.hasInferenceActivity || options?.hasModelActivity === true) {
        this.inferenceMs += t - this.phaseStartedAtMs;
        if (!this.callCountedInPhase) {
          this.inferredApiCalls += 1;
          this.callCountedInPhase = true;
        }
      }
      this.phase = "paused";
      this.phaseStartedAtMs = t;
      this.firstTokenSeenInCall = false;
      this.hasInferenceActivity = false;
    }
  }

  /** Resumes inference timing after `pause` (e.g. when a pending steer is accepted). */
  resume(now: DateTime.Utc): void {
    this.resumeIfPaused(this.clamp(now));
  }

  onModelToken(now: DateTime.Utc, options?: { readonly sampleTtft?: boolean }): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    if (this.phase === "tool") {
      // Model started emitting while tools were still tracked open (e.g. yielded PTY or missed end).
      this.toolMs += t - this.phaseStartedAtMs;
      this.activeForegroundTools.clear();
      this.phase = "inference";
      this.phaseStartedAtMs = t;
      // Do not sample TTFT when the tool->inference boundary wasn't observed separately.
      this.firstTokenSeenInCall = true;
      this.callCountedInPhase = false;
      this.hasInferenceActivity = true;
      return;
    }
    if (!this.firstTokenSeenInCall) {
      if (options?.sampleTtft !== false) {
        this.ttftSamplesMs.push(Math.max(0, Math.round(t - this.phaseStartedAtMs)));
      }
      this.firstTokenSeenInCall = true;
    }
    this.hasInferenceActivity = true;
  }

  onApiUsage(now: DateTime.Utc): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    this.reportedApiCalls += 1;
  }

  onToolStart(
    toolId: string,
    now: DateTime.Utc,
    options?: { readonly countApiCall?: boolean },
  ): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    if (this.phase === "inference") {
      this.inferenceMs += t - this.phaseStartedAtMs;
      if (!this.callCountedInPhase && options?.countApiCall !== false) {
        this.inferredApiCalls += 1;
        this.callCountedInPhase = true;
      }
      this.phase = "tool";
      this.phaseStartedAtMs = t;
      this.firstTokenSeenInCall = false;
      this.hasInferenceActivity = false;
    }
    this.activeForegroundTools.add(toolId);
  }

  /**
   * Marks the latest point in the current step where model output finished before post-response
   * tool execution (including itemless tools). Unlike `onToolStart`, this does not bill tool time
   * until `closeToolStep` confirms the step actually completed at a usage boundary.
   */
  markToolStepBoundary(now: DateTime.Utc): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    this.toolStepBoundaryInferenceMs =
      this.inferenceMs + (this.phase === "inference" ? t - this.phaseStartedAtMs : 0);
  }

  clearToolStepBoundary(): void {
    this.toolStepBoundaryInferenceMs = null;
  }

  /**
   * Closes a confirmed post-response tool step: ends any open foreground tools (e.g. yielded PTYs)
   * and reclassifies any remaining uncredited time since `markToolStepBoundary` into `toolMs`
   * without double-counting native tool spans that already ran inside the step.
   */
  closeToolStep(now: DateTime.Utc, options?: { readonly countApiCall?: boolean }): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    const boundaryInferenceMs = this.toolStepBoundaryInferenceMs;
    this.toolStepBoundaryInferenceMs = null;
    if (this.activeForegroundTools.size > 0) {
      this.endAllForegroundTools(now);
    }
    if (boundaryInferenceMs !== null) {
      const currentInferenceMs =
        this.inferenceMs + (this.phase === "inference" ? t - this.phaseStartedAtMs : 0);
      const uncreditedToolMs = Math.max(0, currentInferenceMs - boundaryInferenceMs);
      this.inferenceMs = Math.min(currentInferenceMs, boundaryInferenceMs);
      this.toolMs += uncreditedToolMs;
      if (!this.callCountedInPhase && options?.countApiCall !== false) {
        this.inferredApiCalls += 1;
      }
      this.phase = "inference";
      this.phaseStartedAtMs = t;
      this.firstTokenSeenInCall = false;
      this.callCountedInPhase = false;
      this.hasInferenceActivity = false;
    }
  }

  onToolEnd(toolId: string, now: DateTime.Utc): void {
    if (!this.activeForegroundTools.has(toolId)) return;
    const t = this.clamp(now);
    this.activeForegroundTools.delete(toolId);
    if (this.phase === "tool" && this.activeForegroundTools.size === 0) {
      this.toolMs += t - this.phaseStartedAtMs;
      this.phase = "inference";
      this.phaseStartedAtMs = t;
      this.firstTokenSeenInCall = false;
      this.callCountedInPhase = false;
      this.hasInferenceActivity = false;
    }
  }

  /**
   * Ends all currently active foreground tools at once (e.g. when a provider step-end boundary
   * closes tools that yielded into background execution).
   */
  endAllForegroundTools(now: DateTime.Utc): void {
    if (this.activeForegroundTools.size === 0) return;
    const t = this.clamp(now);
    this.activeForegroundTools.clear();
    if (this.phase === "tool") {
      this.toolMs += t - this.phaseStartedAtMs;
      this.phase = "inference";
      this.phaseStartedAtMs = t;
      this.firstTokenSeenInCall = false;
      this.callCountedInPhase = false;
      this.hasInferenceActivity = false;
    }
  }

  onToolYield(toolId: string, now: DateTime.Utc): void {
    this.onToolEnd(toolId, now);
  }

  finalize(input: {
    readonly completedAt: DateTime.Utc;
    readonly outputTokens?: number | undefined;
    readonly hasModelActivity?: boolean | undefined;
  }): OrchestrationV2ProviderTurnTiming {
    const t = this.clamp(input.completedAt);
    const observedActivity =
      this.hasInferenceActivity ||
      this.inferredApiCalls > 0 ||
      this.reportedApiCalls > 0 ||
      this.toolMs > 0 ||
      this.inferenceMs > 0 ||
      input.hasModelActivity === true;
    if (!observedActivity) {
      return {
        queueMs: this.queueMs,
        inferenceMs: 0,
        toolMs: 0,
        apiCallCount: 0,
      };
    }
    let totalInferenceMs = this.inferenceMs;
    let totalToolMs = this.toolMs;
    let totalInferredCalls = this.inferredApiCalls;
    const fallbackSingleCall =
      input.hasModelActivity === true &&
      totalInferredCalls === 0 &&
      this.reportedApiCalls === 0 &&
      this.inferenceMs === 0 &&
      this.toolMs === 0;
    if (this.phase === "inference") {
      if (
        this.hasInferenceActivity ||
        fallbackSingleCall ||
        this.reportedApiCalls > totalInferredCalls
      ) {
        totalInferenceMs += t - this.phaseStartedAtMs;
      }
      if (!this.callCountedInPhase && (this.hasInferenceActivity || fallbackSingleCall)) {
        totalInferredCalls += 1;
      }
    } else if (this.phase === "tool") {
      totalToolMs += t - this.phaseStartedAtMs;
    } else if (fallbackSingleCall) {
      totalInferredCalls = 1;
    }
    const inferenceMs = Math.max(0, Math.round(totalInferenceMs));
    const toolMs = Math.max(0, Math.round(totalToolMs));
    const apiCallCount = Math.max(totalInferredCalls, this.reportedApiCalls);
    const ttftMsP50 = medianInt(this.ttftSamplesMs);
    const outputTokPerS =
      inferenceMs >= 1000 &&
      input.outputTokens !== undefined &&
      Number.isFinite(input.outputTokens) &&
      input.outputTokens >= 0
        ? Math.round((input.outputTokens / (inferenceMs / 1000)) * 100) / 100
        : undefined;
    return {
      queueMs: this.queueMs,
      inferenceMs,
      toolMs,
      apiCallCount,
      ...(ttftMsP50 === undefined ? {} : { ttftMsP50 }),
      ...(outputTokPerS === undefined ? {} : { outputTokPerS }),
    };
  }
}
