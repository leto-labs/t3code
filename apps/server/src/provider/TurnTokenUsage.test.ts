import { describe, expect, it } from "vite-plus/test";
import {
  addClaudeLedgerUsage,
  claudeLedgerDelta,
  claudeModelLedger,
  decodeClaudeModelLedger,
  encodeClaudeModelLedger,
  normalizeClaudeTurnTokenUsage,
  resolveResumedClaudeLedger,
  sanitizeClaudeLedgerDeltaForResult,
} from "./ClaudeTurnTokenUsage.ts";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
} from "./CodexTurnTokenUsage.ts";

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const update = (total: ReturnType<typeof breakdown>, last = total) => ({
  total,
  last,
  modelContextWindow: 200_000,
});

describe("billable native turn usage", () => {
  it("adds each Codex response once and excludes the prior resumed history", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    const first = update(breakdown(1010, 505, 102), breakdown(10, 5, 2));
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(state, "turn", first);
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(1030, 515, 108), breakdown(20, 10, 6)),
    );
    expect(completeCodexTurnTokenUsage(state, "turn", true)).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 30,
      cachedInputTokens: 15,
      outputTokens: 8,
      reasoningTokens: 0,
    });
  });

  it("keeps previous responses when compaction resets Codex cumulative counters", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(20, 5, 3)));
    getCodexTurnAccumulator(state, "turn").hasSubagents = true;
    expect(completeCodexTurnTokenUsage(state, "turn", false)).toMatchObject({
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 120,
      cachedInputTokens: 45,
      outputTokens: 23,
    });
  });

  it("does not bill late Codex updates against the next active turn", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "next";
    accumulateCodexTurnTokenUsage(state, "previous", update(breakdown(100, 10, 20)));
    accumulateCodexTurnTokenUsage(
      state,
      "next",
      update(breakdown(104, 12, 21), breakdown(4, 2, 1)),
    );
    expect(completeCodexTurnTokenUsage(state, "next", true)).toMatchObject({
      inputTokens: 4,
      outputTokens: 1,
    });
    expect(completeCodexTurnTokenUsage(state, "missing", false).usageStatus).toBe("unavailable");
  });

  it("counts Claude cached input inside total input and bounds thinking output", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
            output_tokens_details: { thinking_tokens: 25 },
          },
        },
        true,
        "completed",
      ),
    ).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: true,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 20,
    });
  });

  it("does not turn a zeroed Claude crash result into a measured zero-cost turn", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "error_during_execution",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
        },
        false,
        "failed",
      ).usageStatus,
    ).toBe("unavailable");
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 4,
            output_tokens: 2,
          },
        },
        false,
        "interrupted",
      ),
    ).toMatchObject({ usageStatus: "partial", inputTokens: 4, outputTokens: 2 });
  });

  it.each(["failed", "interrupted", "completed"] as const)(
    "retains measured Claude steering usage as partial after %s without final usage",
    (status) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          status === "completed" ? { subtype: "success" } : undefined,
          true,
          status,
          [
            { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
            { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 },
          ],
        ),
      ).toEqual({
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: true,
        inputTokens: 147,
        cachedInputTokens: 42,
        outputTokens: 23,
      });
    },
  );

  it.each([undefined, null, {}])(
    "keeps unavailable Claude usage unavailable without measured segments (%s)",
    (usage) => {
      expect(
        normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed")
          .usageStatus,
      ).toBe("unavailable");
    },
  );

  it("retains measured thinking tokens without a final result", () => {
    expect(
      normalizeClaudeTurnTokenUsage(undefined, false, "failed", [
        { input_tokens: 4, output_tokens: 3, output_tokens_details: { thinking_tokens: 2 } },
      ]),
    ).toMatchObject({
      usageStatus: "partial",
      inputTokens: 4,
      outputTokens: 3,
      reasoningTokens: 2,
    });
  });

  it.each([undefined, null])(
    "retains earlier cache counts when a steering segment reports %s",
    (cache) => {
      expect(
        normalizeClaudeTurnTokenUsage(undefined, false, "failed", [
          { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
          { input_tokens: 5, cache_read_input_tokens: cache, output_tokens: 3 },
        ]),
      ).toMatchObject({
        usageStatus: "partial",
        inputTokens: 145,
        cachedInputTokens: 40,
        outputTokens: 23,
      });
    },
  );

  it.each(["cache_read_input_tokens", "cache_creation_input_tokens"])(
    "keeps Claude usage partial when the final %s is invalid",
    (field) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          { subtype: "success", usage: { input_tokens: 5, output_tokens: 3, [field]: -1 } },
          false,
          "completed",
          [{ input_tokens: 100, output_tokens: 20, [field]: 40 }],
        ),
      ).toMatchObject({ usageStatus: "partial", inputTokens: 145, outputTokens: 23 });
    },
  );

  it("measures Claude ledger growth only from a known, nondecreasing baseline", () => {
    const ledger = (output: number) =>
      claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 100, outputTokens: output } });
    expect(claudeLedgerDelta(ledger(10), ledger(25))).toEqual({ inputTokens: 0, outputTokens: 15 });
    expect(claudeLedgerDelta(ledger(25), ledger(10))).toBeUndefined();
    expect(claudeLedgerDelta(undefined, ledger(10))).toBeUndefined();
    expect(claudeModelLedger({})).toBeUndefined();
  });

  it("adds Claude steering segments to the final measured result once", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        "completed",
        [{ input_tokens: 4, output_tokens: 2 }],
      ),
    ).toMatchObject({ usageStatus: "complete", inputTokens: 9, outputTokens: 5 });
  });

  it("preserves cache read and creation splits on otherUsage across subagents and steering", () => {
    const subagentLedger = claudeModelLedger({
      "claude-sonnet-4-6": {
        inputTokens: 7,
        outputTokens: 250,
        cacheReadInputTokens: 36_863,
        cacheCreationInputTokens: 38_426,
      },
      "claude-haiku-4-5-20251001": {
        inputTokens: 28,
        outputTokens: 321,
        cacheReadInputTokens: 51_077,
        cacheCreationInputTokens: 35_175,
      },
    });
    const delta = claudeLedgerDelta(new Map(), subagentLedger);
    expect(delta).toEqual({
      inputTokens: 161_576,
      outputTokens: 571,
      cachedInputTokens: 87_940,
      cacheCreationTokens: 73_601,
    });
    const combined = addClaudeLedgerUsage(
      { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0 },
      delta,
    );
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 4,
            cache_read_input_tokens: 36_863,
            cache_creation_input_tokens: 37_300,
            output_tokens: 236,
          },
        },
        true,
        "completed",
        [],
        { ledger: combined },
      ),
    ).toMatchObject({
      usageStatus: "complete",
      inputTokens: 74_167,
      cachedInputTokens: 36_863,
      cacheCreationTokens: 37_300,
      outputTokens: 236,
      otherUsage: {
        inputTokens: 87_409,
        outputTokens: 335,
        cachedInputTokens: 51_077,
        cacheCreationTokens: 36_301,
      },
    });
  });

  it("resolves resumed Claude ledgers for both cumulative and zero-reset CLIs without double-counting", () => {
    const turn1Ledger = claudeModelLedger({
      "claude-opus-4-6": {
        inputTokens: 146,
        cacheReadInputTokens: 13_800_660,
        cacheCreationInputTokens: 283_703,
        outputTokens: 46_951,
      },
    })!;
    const roundtripped = decodeClaudeModelLedger(
      encodeClaudeModelLedger({
        turnOrdinal: 1,
        scope: "fresh",
        claudeCodeVersion: "2.1.285",
        lastMessageUuid: "00000000-0000-4000-8000-000000000001",
        ledger: turn1Ledger,
      }),
    );
    expect(roundtripped?.turnOrdinal).toBe(1);
    expect(roundtripped?.scope).toBe("fresh");
    expect(roundtripped?.claudeCodeVersion).toBe("2.1.285");
    expect(roundtripped?.lastMessageUuid).toBe("00000000-0000-4000-8000-000000000001");

    // Modern CLI accumulates modelUsage across --resume from the transcript's saved cost-state:
    // Turn 2 ledger = Turn 1 + Turn 2.
    const turn2Cumulative = claudeModelLedger({
      "claude-opus-4-6": {
        inputTokens: 174,
        cacheReadInputTokens: 17_962_538,
        cacheCreationInputTokens: 608_451,
        outputTokens: 65_968,
      },
    });
    const turn2Main = {
      input_tokens: 28,
      cache_read_input_tokens: 4_161_878,
      cache_creation_input_tokens: 324_748,
      output_tokens: 19_017,
    };
    const cumulativeResolved = resolveResumedClaudeLedger(
      roundtripped!,
      turn2Cumulative,
      turn2Main,
      "2.1.285",
      "saved_ledger_verified",
    );
    expect(cumulativeResolved.scope).toBe("cumulative");
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: turn2Main },
        false,
        "completed",
        [],
        { ledger: cumulativeResolved.delta },
      ).otherUsage,
    ).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    });

    // Older CLI resets modelUsage to zero on --resume: Turn 2 ledger = Turn 2 only.
    const turn2ZeroReset = claudeModelLedger({
      "claude-opus-4-6": {
        inputTokens: 28,
        cacheReadInputTokens: 4_161_878,
        cacheCreationInputTokens: 324_748,
        outputTokens: 19_017,
      },
    });
    const zeroResetResolved = resolveResumedClaudeLedger(
      roundtripped!,
      turn2ZeroReset,
      turn2Main,
      "2.1.285",
    );
    expect(zeroResetResolved.scope).toBe("process");
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: turn2Main },
        false,
        "completed",
        [],
        { ledger: zeroResetResolved.delta },
      ).otherUsage,
    ).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    });

    // Resumed /compact on an established cumulative CLI reports zero main usage and exact compaction tokens.
    const compactCumulative = claudeModelLedger({
      "claude-opus-4-6": {
        inputTokens: 174 + 12,
        cacheReadInputTokens: 17_962_538 + 50_000,
        cacheCreationInputTokens: 608_451 + 1_200,
        outputTokens: 65_968 + 830,
      },
    });
    const compactMain = {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
    };
    const compactResolved = resolveResumedClaudeLedger(
      { ledger: turn2Cumulative!, scope: "cumulative", claudeCodeVersion: "2.1.285" },
      compactCumulative,
      compactMain,
      "2.1.285",
      "saved_ledger_verified",
    );
    expect(compactResolved.scope).toBe("cumulative");
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: compactMain, local_command: "compact" },
        false,
        "completed",
        [],
        { ledger: compactResolved.delta },
      ).otherUsage,
    ).toEqual({
      inputTokens: 51_212,
      outputTokens: 830,
      cachedInputTokens: 50_000,
      cacheCreationTokens: 1_200,
    });

    // Even an established cumulative baseline refuses subtraction when the transcript is unverified
    // (missing or unreadable), preventing an external turn from being attributed to T3.
    expect(
      resolveResumedClaudeLedger(
        { ledger: turn2Cumulative!, scope: "cumulative", claudeCodeVersion: "2.1.285" },
        compactCumulative,
        compactMain,
        "2.1.285",
        "unverified",
      ),
    ).toEqual({ delta: undefined, scope: "unknown" });
  });

  it("keeps cumulative input/output deltas on a cache mismatch instead of falling back to historical totals", () => {
    const baselineLedger = claudeModelLedger({
      "claude-sonnet-4-6": {
        inputTokens: 0,
        cacheReadInputTokens: 10_000_000,
        cacheCreationInputTokens: 0,
        outputTokens: 1_000,
      },
    })!;
    const resumedLedger = claudeModelLedger({
      "claude-sonnet-4-6": {
        inputTokens: 20,
        cacheReadInputTokens: 10_000_010,
        cacheCreationInputTokens: 0,
        outputTokens: 1_010,
      },
    });
    // Main usage reports 20 cached reads while the cumulative ledger grew by only 10 cached reads,
    // even though cumulative input (+30) and output (+10) cover main usage (25 input, 5 output).
    const mainUsage = {
      input_tokens: 5,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 0,
      output_tokens: 5,
    };

    const resolved = resolveResumedClaudeLedger(
      { ledger: baselineLedger, scope: "cumulative", claudeCodeVersion: "2.1.285" },
      resumedLedger,
      mainUsage,
      "2.1.285",
      "saved_ledger_verified",
    );
    expect(resolved.scope).toBe("cumulative");
    expect(resolved.delta).toEqual({
      inputTokens: 30,
      outputTokens: 10,
      cacheCreationTokens: 0,
    });
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: mainUsage },
        false,
        "completed",
        [],
        { ledger: resolved.delta },
      ).otherUsage,
    ).toEqual({
      inputTokens: 5,
      outputTokens: 5,
      cacheCreationTokens: 0,
    });
  });

  it("re-anchors across scope or CLI changes and ambiguous zero-usage resumed compactions", () => {
    // 1. Reset CLI (turn 1: 100 out -> turn 2: 20 out) followed by cumulative CLI (turn 3: 125 out, 5 main).
    // Must not subtract 20 from 125 or emit 125 as fresh usage.
    const turn2ProcessLedger = claudeModelLedger({
      "claude-sonnet-4-6": { inputTokens: 100, outputTokens: 20 },
    })!;
    const turn3CumulativeLedger = claudeModelLedger({
      "claude-sonnet-4-6": { inputTokens: 1_105, outputTokens: 125 },
    });
    const turn3Main = { input_tokens: 5, output_tokens: 5 };

    const upgradedCli = resolveResumedClaudeLedger(
      { ledger: turn2ProcessLedger, scope: "process", claudeCodeVersion: "2.1.111" },
      turn3CumulativeLedger,
      turn3Main,
      "2.1.285",
    );
    expect(upgradedCli).toEqual({ delta: undefined, scope: "unknown" });

    // Even if version strings are omitted, a process-scoped baseline never pairs with a resumed turn.
    const unknownVersionAfterProcess = resolveResumedClaudeLedger(
      { ledger: turn2ProcessLedger, scope: "process" },
      turn3CumulativeLedger,
      turn3Main,
    );
    expect(unknownVersionAfterProcess).toEqual({ delta: undefined, scope: "unknown" });

    // Turn 4 on the same upgraded cumulative CLI recovers cleanly once transcript cost-state verifies it.
    const turn4CumulativeLedger = claudeModelLedger({
      "claude-sonnet-4-6": { inputTokens: 1_115, outputTokens: 135 },
    });
    const turn4Main = { input_tokens: 10, output_tokens: 10 };
    const turn4Recovered = resolveResumedClaudeLedger(
      { ledger: turn3CumulativeLedger!, scope: "unknown", claudeCodeVersion: "2.1.285" },
      turn4CumulativeLedger,
      turn4Main,
      "2.1.285",
      "saved_ledger_verified",
    );
    expect(turn4Recovered).toEqual({
      delta: { inputTokens: 10, outputTokens: 10 },
      scope: "cumulative",
    });

    // 2. Fresh turn 1 -> resumed /compact with zero main usage and larger ledger is ambiguous
    // without transcript evidence, so it re-anchors instead of undercounting an older reset CLI.
    const turn1FreshLedger = claudeModelLedger({
      "claude-sonnet-4-6": { inputTokens: 200, outputTokens: 100 },
    })!;
    const compactLedger = claudeModelLedger({
      "claude-sonnet-4-6": { inputTokens: 1_000, outputTokens: 500 },
    });
    const zeroMain = { input_tokens: 0, output_tokens: 0 };

    expect(
      resolveResumedClaudeLedger(
        { ledger: turn1FreshLedger, scope: "fresh", claudeCodeVersion: "2.1.111" },
        compactLedger,
        zeroMain,
        "2.1.111",
      ),
    ).toEqual({ delta: undefined, scope: "unknown" });

    // When the whole transcript has no saved cost-state, reset mode is independently established.
    expect(
      resolveResumedClaudeLedger(
        { ledger: turn1FreshLedger, scope: "fresh", claudeCodeVersion: "2.1.111" },
        compactLedger,
        zeroMain,
        "2.1.111",
        "no_saved_ledger",
      ),
    ).toEqual({
      delta: { inputTokens: 1_000, outputTokens: 500 },
      scope: "process",
    });

    // Once reset behavior is established on the same CLI version, /compact uses the full fresh ledger.
    expect(
      resolveResumedClaudeLedger(
        { ledger: turn2ProcessLedger, scope: "process", claudeCodeVersion: "2.1.111" },
        compactLedger,
        zeroMain,
        "2.1.111",
      ),
    ).toEqual({
      delta: { inputTokens: 1_000, outputTokens: 500 },
      scope: "process",
    });

    // 3. Positive main usage where both cumulative and reset interpretations fit stays unknown
    // without independent transcript evidence — for BOTH positive residuals (100/10 -> 300/30,
    // main 150/12) AND exact totals matches (100/10 -> 250/25, main 150/15).
    const ambiguousFreshLedger = claudeModelLedger({
      "claude-sonnet-4-6": { inputTokens: 100, outputTokens: 10 },
    })!;
    expect(
      resolveResumedClaudeLedger(
        { ledger: ambiguousFreshLedger, scope: "fresh", claudeCodeVersion: "2.1.111" },
        claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 300, outputTokens: 30 } }),
        { input_tokens: 150, output_tokens: 12 },
        "2.1.111",
      ),
    ).toEqual({ delta: undefined, scope: "unknown" });
    expect(
      resolveResumedClaudeLedger(
        { ledger: ambiguousFreshLedger, scope: "fresh", claudeCodeVersion: "2.1.111" },
        claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 250, outputTokens: 25 } }),
        { input_tokens: 150, output_tokens: 15 },
        "2.1.111",
      ),
    ).toEqual({ delta: undefined, scope: "unknown" });
  });

  it("validates cache counts per steered segment before summing so a disputed segment is not masked", () => {
    const seg1Main = {
      input_tokens: 0,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 0,
      output_tokens: 5,
    };
    const seg2Main = {
      input_tokens: 0,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 0,
      output_tokens: 5,
    };
    const seg1Sanitized = sanitizeClaudeLedgerDeltaForResult(
      { inputTokens: 15, outputTokens: 5, cachedInputTokens: 5, cacheCreationTokens: 0 },
      seg1Main,
    );
    const seg2Sanitized = sanitizeClaudeLedgerDeltaForResult(
      { inputTokens: 20, outputTokens: 5, cachedInputTokens: 20, cacheCreationTokens: 0 },
      seg2Main,
    );
    expect(seg1Sanitized).toEqual({ inputTokens: 15, outputTokens: 5, cacheCreationTokens: 0 });
    expect(seg2Sanitized).toEqual({
      inputTokens: 20,
      outputTokens: 5,
      cachedInputTokens: 20,
      cacheCreationTokens: 0,
    });
    const combinedLedger = addClaudeLedgerUsage(seg1Sanitized, seg2Sanitized);
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: seg2Main },
        false,
        "completed",
        [seg1Main],
        { ledger: combinedLedger },
      ).otherUsage,
    ).toEqual({
      inputTokens: 15,
      outputTokens: 0,
      cacheCreationTokens: 0,
    });
  });
});
