import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderTurnTiming,
  ProviderTurnServiceTier,
} from "@t3tools/contracts/orchestrationV2";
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

type TurnTimingPhase =
  | "inference"
  | "tool"
  | "subagent_wait"
  | "user_wait"
  | "retry"
  | "background_hold"
  | "paused";

/**
 * Tracks exact queue, model inference, foreground tool, user wait, retry backoff, background hold,
 * foreground subagent wait, API roundtrip, TTFT, and output throughput intervals across a single
 * provider turn. All wait buckets are mutually exclusive with `inferenceMs` and `toolMs`.
 */
export class TurnTimingTracker {
  private queueMs: number;
  private readonly hasRunRequestedAt: boolean;
  private readonly runRequestedAtMs: number;
  private phase: TurnTimingPhase = "inference";
  private phaseStartedAtMs: number;
  private lastEventMs: number;
  private firstTokenSeenInCall = false;
  private callCountedInPhase = false;
  private hasInferenceActivity = false;
  private uncountedRetryInferenceCall = false;
  private readonly idleRetryCredits: Array<{
    readonly startMs: number;
    readonly endMs: number;
    readonly ms: number;
    reclassified: boolean;
    ttftSampled: boolean;
  }> = [];
  private suppressNextTtft = false;
  private inferenceMs = 0;
  private toolMs = 0;
  private userWaitMs = 0;
  private retryMs = 0;
  private backgroundHoldMs = 0;
  private subagentWaitMs = 0;
  private inferredApiCalls = 0;
  private reportedApiCalls = 0;
  private readonly activeForegroundTools = new Set<string>();
  private readonly seenToolIds = new Set<string>();
  private readonly activeSubagentWaits = new Set<string>();
  private readonly activeUserWaits = new Set<string>();
  private retryActive = false;
  private backgroundHoldActive = false;
  private paused = false;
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

  private desiredPhase(): TurnTimingPhase {
    if (this.paused) return "paused";
    if (this.activeUserWaits.size > 0) return "user_wait";
    if (this.retryActive) return "retry";
    if (this.backgroundHoldActive) return "background_hold";
    if (this.activeSubagentWaits.size > 0) return "subagent_wait";
    if (this.activeForegroundTools.size > 0) return "tool";
    return "inference";
  }

  private flushCurrentPhase(
    t: number,
    options?: {
      readonly billInference?: boolean;
      readonly countInferenceCall?: boolean;
      readonly billIdleInferenceToRetry?: boolean;
    },
  ): void {
    const delta = t - this.phaseStartedAtMs;
    switch (this.phase) {
      case "inference":
        if (options?.billInference === true || this.hasInferenceActivity) {
          this.inferenceMs += delta;
          if (!this.callCountedInPhase && options?.countInferenceCall === true) {
            this.inferredApiCalls += 1;
            this.callCountedInPhase = true;
            this.uncountedRetryInferenceCall = false;
          }
        } else if (options?.billIdleInferenceToRetry === true) {
          this.retryMs += delta;
          if (delta > 0) {
            this.idleRetryCredits.push({
              startMs: this.phaseStartedAtMs,
              endMs: t,
              ms: delta,
              reclassified: false,
              ttftSampled: this.firstTokenSeenInCall || this.suppressNextTtft,
            });
          }
        }
        break;
      case "tool":
        this.toolMs += delta;
        break;
      case "subagent_wait":
        this.subagentWaitMs += delta;
        break;
      case "user_wait":
        this.userWaitMs += delta;
        break;
      case "retry":
        this.retryMs += delta;
        break;
      case "background_hold":
        this.backgroundHoldMs += delta;
        break;
      case "paused":
        break;
    }
    this.phaseStartedAtMs = t;
  }

  private transitionToDesiredPhase(
    t: number,
    options?: {
      readonly billInference?: boolean;
      readonly countInferenceCall?: boolean;
      readonly billIdleInferenceToRetry?: boolean;
      readonly resetInferenceOnEnter?: boolean;
    },
  ): void {
    const next = this.desiredPhase();
    if (next === this.phase) return;
    this.flushCurrentPhase(t, options);
    this.phase = next;
    this.phaseStartedAtMs = t;
    if (next === "inference") {
      if (options?.resetInferenceOnEnter !== false) {
        this.firstTokenSeenInCall = this.suppressNextTtft;
        this.suppressNextTtft = false;
        this.callCountedInPhase = false;
        this.hasInferenceActivity = false;
      }
    } else {
      this.firstTokenSeenInCall = false;
      this.hasInferenceActivity = false;
    }
  }

  private resumeIfPaused(t: number): void {
    if (!this.paused) return;
    this.paused = false;
    this.transitionToDesiredPhase(t);
  }

  hasActiveForegroundWork(): boolean {
    return (
      this.activeForegroundTools.size > 0 ||
      this.activeSubagentWaits.size > 0 ||
      this.activeUserWaits.size > 0
    );
  }

  /**
   * Moves the turn's start boundary forward to the provider's native start notification when a
   * turn was registered earlier on an unstarted acknowledgement (e.g. Codex `startedAt: null`).
   */
  markNativeStart(now: DateTime.Utc): void {
    if (
      this.inferenceMs > 0 ||
      this.toolMs > 0 ||
      this.userWaitMs > 0 ||
      this.retryMs > 0 ||
      this.backgroundHoldMs > 0 ||
      this.subagentWaitMs > 0 ||
      this.hasInferenceActivity ||
      this.inferredApiCalls > 0 ||
      this.reportedApiCalls > 0 ||
      this.activeForegroundTools.size > 0 ||
      this.activeSubagentWaits.size > 0 ||
      this.activeUserWaits.size > 0 ||
      this.retryActive ||
      this.backgroundHoldActive ||
      this.paused
    ) {
      return;
    }
    const t = this.clamp(now);
    if (this.hasRunRequestedAt) {
      this.queueMs = Math.max(0, Math.round(t - this.runRequestedAtMs));
    }
    this.phaseStartedAtMs = t;
  }

  private isFallbackSingleCall(hasModelActivity?: boolean): boolean {
    return (
      hasModelActivity === true &&
      this.inferredApiCalls === 0 &&
      this.reportedApiCalls === 0 &&
      this.inferenceMs === 0 &&
      this.toolMs === 0 &&
      this.userWaitMs === 0 &&
      this.retryMs === 0 &&
      this.backgroundHoldMs === 0 &&
      this.subagentWaitMs === 0
    );
  }

  /**
   * Ends the current segment without finalizing the turn (e.g. while holding a completed
   * segment waiting on a pending steer or deferred finalize debounce). Elapsed pause time is
   * excluded from all buckets.
   */
  pause(now: DateTime.Utc, options?: { readonly hasModelActivity?: boolean }): void {
    const t = this.clamp(now);
    this.toolStepBoundaryInferenceMs = null;
    if (this.paused) return;
    const fallbackSingleCall = this.isFallbackSingleCall(options?.hasModelActivity);
    this.paused = true;
    this.transitionToDesiredPhase(t, {
      billInference: fallbackSingleCall,
      countInferenceCall: this.hasInferenceActivity || fallbackSingleCall,
    });
  }

  /** Resumes timing after `pause` (e.g. when a pending steer is accepted). */
  resume(now: DateTime.Utc): void {
    this.resumeIfPaused(this.clamp(now));
  }

  /**
   * Transitions into `backgroundHoldMs` when a turn stays open after prompt settlement or during
   * detached-schedule grace solely waiting on background work.
   */
  enterBackgroundHold(now: DateTime.Utc, options?: { readonly hasModelActivity?: boolean }): void {
    const t = this.clamp(now);
    this.toolStepBoundaryInferenceMs = null;
    this.resumeIfPaused(t);
    if (this.backgroundHoldActive) return;
    const fallbackSingleCall = this.isFallbackSingleCall(options?.hasModelActivity);
    this.backgroundHoldActive = true;
    this.transitionToDesiredPhase(t, {
      billInference: fallbackSingleCall,
      countInferenceCall: this.hasInferenceActivity || fallbackSingleCall,
    });
  }

  exitBackgroundHold(now: DateTime.Utc, options?: { readonly suppressNextTtft?: boolean }): void {
    if (!this.backgroundHoldActive) return;
    const t = this.clamp(now);
    this.backgroundHoldActive = false;
    if (this.desiredPhase() === "inference" && options?.suppressNextTtft !== false) {
      this.suppressNextTtft = true;
    }
    this.transitionToDesiredPhase(t);
  }

  onUserWaitStart(
    requestId: string,
    now: DateTime.Utc,
    options?: { readonly countApiCall?: boolean },
  ): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    if (this.activeUserWaits.has(requestId)) return;
    this.activeUserWaits.add(requestId);
    this.transitionToDesiredPhase(t, {
      billInference: true,
      countInferenceCall: options?.countApiCall !== false,
    });
  }

  onUserWaitEnd(requestId: string, now: DateTime.Utc): void {
    if (!this.activeUserWaits.has(requestId)) return;
    const t = this.clamp(now);
    this.activeUserWaits.delete(requestId);
    if (this.activeUserWaits.size === 0) {
      this.transitionToDesiredPhase(t);
    }
  }

  onRetryStart(now: DateTime.Utc): void {
    const t = this.clamp(now);
    this.toolStepBoundaryInferenceMs = null;
    this.resumeIfPaused(t);
    if (this.retryActive) return;
    if (this.phase === "inference" && this.hasInferenceActivity && !this.callCountedInPhase) {
      this.uncountedRetryInferenceCall = true;
    }
    this.retryActive = true;
    this.transitionToDesiredPhase(t, {
      billInference: false,
      countInferenceCall: false,
      billIdleInferenceToRetry: true,
    });
  }

  onRetryEnd(now: DateTime.Utc): void {
    if (!this.retryActive) return;
    const t = this.clamp(now);
    this.retryActive = false;
    if (this.desiredPhase() === "inference") {
      this.suppressNextTtft = true;
    }
    this.transitionToDesiredPhase(t);
  }

  /**
   * Reclassifies pre-retry idle time back to `inferenceMs` when a frame buffered before retry
   * (e.g. during Claude prompt-echo gating) is confirmed to belong to this turn.
   */
  confirmPreRetryInference(
    observedAt: DateTime.Utc,
    options?: { readonly sampleTtft?: boolean },
  ): void {
    const observedMs = DateTime.toEpochMillis(observedAt);
    const credit = this.idleRetryCredits.find(
      (entry) => observedMs >= entry.startMs && observedMs <= entry.endMs,
    );
    if (credit === undefined) return;
    if (!credit.reclassified) {
      credit.reclassified = true;
      this.retryMs = Math.max(0, this.retryMs - credit.ms);
      this.inferenceMs += credit.ms;
      if (this.retryActive && !this.callCountedInPhase) {
        this.uncountedRetryInferenceCall = true;
      }
    }
    if (options?.sampleTtft === true && !credit.ttftSampled) {
      credit.ttftSampled = true;
      this.ttftSamplesMs.push(Math.max(0, Math.round(observedMs - credit.startMs)));
    }
  }

  onSubagentWaitStart(
    subagentId: string,
    now: DateTime.Utc,
    options?: { readonly countApiCall?: boolean },
  ): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    const clearedHold = this.backgroundHoldActive;
    if (clearedHold) {
      this.backgroundHoldActive = false;
    }
    if (this.activeSubagentWaits.has(subagentId) && !clearedHold) return;
    this.activeSubagentWaits.add(subagentId);
    this.transitionToDesiredPhase(t, {
      billInference: true,
      countInferenceCall: options?.countApiCall !== false,
    });
  }

  onSubagentWaitEnd(subagentId: string, now: DateTime.Utc): void {
    if (!this.activeSubagentWaits.has(subagentId)) return;
    const t = this.clamp(now);
    this.activeSubagentWaits.delete(subagentId);
    if (this.activeSubagentWaits.size === 0) {
      this.transitionToDesiredPhase(t);
    }
  }

  onModelToken(now: DateTime.Utc, options?: { readonly sampleTtft?: boolean }): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    if (this.phase === "user_wait") {
      // Do not end an active human wait on incidental stream events.
      return;
    }
    if (
      this.phase === "tool" ||
      this.phase === "subagent_wait" ||
      this.phase === "retry" ||
      this.phase === "background_hold"
    ) {
      // Model started emitting while tools/subagents/retry/hold were tracked active.
      this.flushCurrentPhase(t);
      this.activeForegroundTools.clear();
      this.activeSubagentWaits.clear();
      this.retryActive = false;
      this.backgroundHoldActive = false;
      this.phase = "inference";
      this.phaseStartedAtMs = t;
      // Do not sample TTFT when the transition->inference boundary wasn't observed separately.
      this.firstTokenSeenInCall = true;
      this.suppressNextTtft = false;
      this.callCountedInPhase = false;
      this.hasInferenceActivity = true;
      this.uncountedRetryInferenceCall = false;
      return;
    }
    if (!this.firstTokenSeenInCall) {
      if (options?.sampleTtft !== false && !this.suppressNextTtft) {
        this.ttftSamplesMs.push(Math.max(0, Math.round(t - this.phaseStartedAtMs)));
      }
      this.firstTokenSeenInCall = true;
      this.suppressNextTtft = false;
    }
    this.hasInferenceActivity = true;
    this.uncountedRetryInferenceCall = false;
  }

  onApiUsage(now: DateTime.Utc): void {
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    this.reportedApiCalls += 1;
    this.uncountedRetryInferenceCall = false;
    if (this.phase === "inference") {
      this.hasInferenceActivity = true;
    }
  }

  get toolCallCount(): number {
    return this.seenToolIds.size;
  }

  recordToolCall(toolId: string): void {
    this.seenToolIds.add(toolId);
  }

  onToolStart(
    toolId: string,
    now: DateTime.Utc,
    options?: { readonly countApiCall?: boolean },
  ): void {
    this.seenToolIds.add(toolId);
    const t = this.clamp(now);
    this.resumeIfPaused(t);
    const clearedHold = this.backgroundHoldActive;
    if (clearedHold) {
      this.backgroundHoldActive = false;
    }
    if (this.activeForegroundTools.has(toolId) && !clearedHold) return;
    this.activeForegroundTools.add(toolId);
    this.transitionToDesiredPhase(t, {
      billInference: true,
      countInferenceCall: options?.countApiCall !== false,
    });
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
   * without double-counting native tool spans or orthogonal waits that already ran inside the step.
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
      if (this.phase === "inference") {
        this.phaseStartedAtMs = t;
        this.firstTokenSeenInCall = false;
        this.suppressNextTtft = false;
        this.callCountedInPhase = false;
        this.hasInferenceActivity = false;
      }
    }
  }

  onToolEnd(toolId: string, now: DateTime.Utc): void {
    this.seenToolIds.add(toolId);
    if (!this.activeForegroundTools.has(toolId)) return;
    const t = this.clamp(now);
    this.activeForegroundTools.delete(toolId);
    if (this.activeForegroundTools.size === 0) {
      this.transitionToDesiredPhase(t);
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
    this.transitionToDesiredPhase(t);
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
      this.userWaitMs > 0 ||
      this.retryMs > 0 ||
      this.backgroundHoldMs > 0 ||
      this.subagentWaitMs > 0 ||
      this.activeForegroundTools.size > 0 ||
      this.activeSubagentWaits.size > 0 ||
      this.activeUserWaits.size > 0 ||
      this.retryActive ||
      this.backgroundHoldActive ||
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
    let totalUserWaitMs = this.userWaitMs;
    let totalRetryMs = this.retryMs;
    let totalBackgroundHoldMs = this.backgroundHoldMs;
    let totalSubagentWaitMs = this.subagentWaitMs;
    let totalInferredCalls = this.inferredApiCalls;
    const fallbackSingleCall = this.isFallbackSingleCall(input.hasModelActivity);
    const delta = t - this.phaseStartedAtMs;
    switch (this.phase) {
      case "inference":
        if (
          this.hasInferenceActivity ||
          fallbackSingleCall ||
          this.reportedApiCalls > totalInferredCalls
        ) {
          totalInferenceMs += delta;
        }
        if (!this.callCountedInPhase && (this.hasInferenceActivity || fallbackSingleCall)) {
          totalInferredCalls += 1;
        }
        break;
      case "tool":
        totalToolMs += delta;
        break;
      case "subagent_wait":
        totalSubagentWaitMs += delta;
        break;
      case "user_wait":
        totalUserWaitMs += delta;
        break;
      case "retry":
        totalRetryMs += delta;
        break;
      case "background_hold":
        totalBackgroundHoldMs += delta;
        break;
      case "paused":
        if (fallbackSingleCall) totalInferredCalls = 1;
        break;
    }
    if (this.uncountedRetryInferenceCall) {
      totalInferredCalls += 1;
    }
    const inferenceMs = Math.max(0, Math.round(totalInferenceMs));
    const toolMs = Math.max(0, Math.round(totalToolMs));
    const userWaitMs = Math.max(0, Math.round(totalUserWaitMs));
    const retryMs = Math.max(0, Math.round(totalRetryMs));
    const backgroundHoldMs = Math.max(0, Math.round(totalBackgroundHoldMs));
    const subagentWaitMs = Math.max(0, Math.round(totalSubagentWaitMs));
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
      ...(userWaitMs > 0 ? { userWaitMs } : {}),
      ...(retryMs > 0 ? { retryMs } : {}),
      ...(backgroundHoldMs > 0 ? { backgroundHoldMs } : {}),
      ...(subagentWaitMs > 0 ? { subagentWaitMs } : {}),
    };
  }
}
