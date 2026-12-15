import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { resolveProviderTurnServiceTier, TurnTimingTracker } from "./turnTiming.ts";

const at = (ms: number) => DateTime.makeUnsafe(1_700_000_000_000 + ms);

describe("resolveProviderTurnServiceTier", () => {
  it("prefers provider-reported applied tier over requested selection and normalizes defaults", () => {
    assert.strictEqual(resolveProviderTurnServiceTier(undefined, undefined), "standard");
    assert.strictEqual(resolveProviderTurnServiceTier({ options: [] }, null), "standard");
    assert.strictEqual(
      resolveProviderTurnServiceTier({ options: [{ id: "serviceTier", value: "default" }] }),
      "standard",
    );
    assert.strictEqual(
      resolveProviderTurnServiceTier({ options: [{ id: "serviceTier", value: "priority" }] }),
      "priority",
    );
    assert.strictEqual(
      resolveProviderTurnServiceTier({ options: [{ id: "serviceTier", value: "ultrafast" }] }),
      "ultrafast",
    );
    assert.strictEqual(
      resolveProviderTurnServiceTier({ options: [{ id: "fastMode", value: true }] }),
      "fast",
    );
    assert.strictEqual(
      resolveProviderTurnServiceTier(
        { options: [{ id: "serviceTier", value: "priority" }] },
        "ultrafast",
      ),
      "ultrafast",
    );
    assert.strictEqual(
      resolveProviderTurnServiceTier(
        { options: [{ id: "serviceTier", value: "priority" }] },
        "default",
      ),
      "standard",
    );
  });
});

describe("TurnTimingTracker", () => {
  it("counts distinct tools observed across start, end, and detached calls", () => {
    const tracker = new TurnTimingTracker({ turnStartedAt: at(0) });
    assert.strictEqual(tracker.toolCallCount, 0);

    tracker.onToolStart("command-1", at(10));
    tracker.onToolStart("command-1", at(20));
    tracker.onToolEnd("command-1", at(30));
    tracker.onToolStart("command-1", at(40));
    tracker.onToolEnd("completed-only-1", at(45));
    tracker.recordToolCall("detached-1");
    tracker.recordToolCall("detached-1");

    assert.strictEqual(tracker.toolCallCount, 3);
  });

  it("computes queue, multi-call inference, foreground tool, median TTFT, and outputTokPerS", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(250),
    });
    // API call 1: [250..2250] (2000ms), TTFT = 500ms
    tracker.onModelToken(at(750));
    tracker.onToolStart("tool-1", at(2250));
    tracker.onApiUsage(at(2260));
    // Foreground tool 1: [2250..5250] (3000ms)
    tracker.onToolEnd("tool-1", at(5250));
    // API call 2: [5250..7750] (2500ms), TTFT = 400ms
    tracker.onModelToken(at(5650));
    tracker.onToolStart("tool-2", at(7750));
    tracker.onApiUsage(at(7760));
    // Foreground tool 2: [7750..8750] (1000ms)
    tracker.onToolEnd("tool-2", at(8750));
    // API call 3: [8750..11250] (2500ms), TTFT = 600ms
    tracker.onModelToken(at(9350));
    tracker.onApiUsage(at(11250));

    assert.deepStrictEqual(tracker.finalize({ completedAt: at(11250), outputTokens: 700 }), {
      queueMs: 250,
      inferenceMs: 7000,
      toolMs: 4000,
      apiCallCount: 3,
      ttftMsP50: 500,
      outputTokPerS: 100,
    });
  });

  it("excludes async yielded PTY overlap from toolMs and omits outputTokPerS below 1s inference", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(100),
      turnStartedAt: at(100),
    });
    // API call 1: [100..600] (500ms)
    tracker.onModelToken(at(200));
    tracker.onToolStart("pty-1", at(600));
    // PTY yields at 1600 (1000ms foreground wait), while staying open until 60000.
    tracker.onToolYield("pty-1", at(1600));
    // API call 2: [1600..2000] (400ms) -> total inference = 900ms (< 1000ms -> omit outputTokPerS)
    tracker.onModelToken(at(1800));
    tracker.onToolEnd("pty-1", at(60000));

    assert.deepStrictEqual(tracker.finalize({ completedAt: at(2000), outputTokens: 120 }), {
      queueMs: 0,
      inferenceMs: 900,
      toolMs: 1000,
      apiCallCount: 2,
      ttftMsP50: 150,
    });
  });

  it("reports zero apiCallCount and inferenceMs when finalized with no model activity", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(100),
      turnStartedAt: at(250),
    });
    assert.deepStrictEqual(tracker.finalize({ completedAt: at(650) }), {
      queueMs: 150,
      inferenceMs: 0,
      toolMs: 0,
      apiCallCount: 0,
    });
  });

  it("moves queueMs forward on markNativeStart and excludes paused steer waits from inferenceMs", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(200),
    });
    tracker.markNativeStart(at(500));
    tracker.onModelToken(at(800));
    tracker.pause(at(1_500));
    assert.deepStrictEqual(tracker.finalize({ completedAt: at(6_500), outputTokens: 100 }), {
      queueMs: 500,
      inferenceMs: 1_000,
      toolMs: 0,
      apiCallCount: 1,
      ttftMsP50: 300,
      outputTokPerS: 100,
    });
  });

  it("does not count a phantom API call when stopped after a tool with turn-wide hasModelActivity", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1: [0..500] -> tool [500..1500] -> stopped at 1700 before Call 2 starts.
    tracker.onModelToken(at(200));
    tracker.onToolStart("cmd-1", at(500));
    tracker.onApiUsage(at(600));
    tracker.onToolEnd("cmd-1", at(1_500));
    assert.deepStrictEqual(tracker.finalize({ completedAt: at(1_700), hasModelActivity: true }), {
      queueMs: 0,
      inferenceMs: 500,
      toolMs: 1_000,
      apiCallCount: 1,
      ttftMsP50: 200,
    });
  });

  it("closes overlapping foreground tools as an exact interval union on endAllForegroundTools", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1: [0..2000] (2000ms), TTFT = 400ms
    tracker.onModelToken(at(400));
    tracker.onToolStart("__codex_step__", at(2_000));
    tracker.onToolStart("cmd-1", at(2_100));
    tracker.onToolStart("mcp-1", at(2_500));
    tracker.onToolEnd("cmd-1", at(3_500));
    // Step closes at 7000 while __codex_step__ and mcp-1 are still open -> exact union [2000..7000] = 5000ms
    tracker.onApiUsage(at(7_000));
    tracker.endAllForegroundTools(at(7_000));
    // Call 2: [7000..10000] (3000ms), TTFT = 600ms
    tracker.onModelToken(at(7_600));
    tracker.onApiUsage(at(10_000));

    assert.deepStrictEqual(tracker.finalize({ completedAt: at(10_000), outputTokens: 250 }), {
      queueMs: 0,
      inferenceMs: 5_000,
      toolMs: 5_000,
      apiCallCount: 2,
      ttftMsP50: 500,
      outputTokPerS: 50,
    });
  });

  it("supports countApiCall: false so pre-step fast tools do not double-count apiCallCount", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1: [0..1000] (1000ms) -> fast cmd [1000..1200] (200ms) -> 50ms gap -> step [1250..4250] (3000ms)
    tracker.onModelToken(at(300));
    tracker.onToolStart("fast-cmd", at(1_000));
    tracker.onToolEnd("fast-cmd", at(1_200));
    tracker.onToolStart("__codex_step__", at(1_250), { countApiCall: false });
    tracker.onApiUsage(at(4_250));
    tracker.endAllForegroundTools(at(4_250));

    assert.deepStrictEqual(
      tracker.finalize({ completedAt: at(4_250), outputTokens: 105, hasModelActivity: true }),
      {
        queueMs: 0,
        inferenceMs: 1_050,
        toolMs: 3_200,
        apiCallCount: 1,
        ttftMsP50: 300,
        outputTokPerS: 100,
      },
    );
  });

  it("credits itemless tail tool time cleanly after mixed native tool and same-response commentary", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1: TTFT 500 -> moderation at 2000 -> webSearch [2100..2700] (600ms)
    // -> same-response commentary [2800..3000] -> itemless wait [3000..48000] (45000ms)
    // -> Call 2 [48000..51000] (TTFT 1000).
    tracker.onModelToken(at(500));
    tracker.markToolStepBoundary(at(2_000));
    tracker.onToolStart("ws-1", at(2_100));
    tracker.onToolEnd("ws-1", at(2_700));
    tracker.onModelToken(at(2_800), { sampleTtft: false });
    tracker.markToolStepBoundary(at(2_800));
    tracker.markToolStepBoundary(at(3_000));
    tracker.onApiUsage(at(48_000));
    tracker.closeToolStep(at(48_000), { countApiCall: false });
    tracker.onModelToken(at(49_000));
    tracker.onApiUsage(at(51_000));

    assert.deepStrictEqual(tracker.finalize({ completedAt: at(51_000), outputTokens: 270 }), {
      queueMs: 0,
      inferenceMs: 5_400,
      toolMs: 45_600,
      apiCallCount: 2,
      ttftMsP50: 750,
      outputTokPerS: 50,
    });
  });

  it("does not bill an unclosed step boundary to toolMs when finalized directly on interrupt", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    tracker.onModelToken(at(500));
    tracker.markToolStepBoundary(at(2_000));
    assert.deepStrictEqual(tracker.finalize({ completedAt: at(9_000) }), {
      queueMs: 0,
      inferenceMs: 9_000,
      toolMs: 0,
      apiCallCount: 1,
      ttftMsP50: 500,
    });
  });

  it("bills userWaitMs cleanly without overlapping toolMs or inferenceMs and preserves tool resumption", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1: [0..1000] (1000ms), TTFT = 200ms
    tracker.onModelToken(at(200));
    tracker.onToolStart("cmd-1", at(1_000));
    // Tool pre-approval setup: [1000..1500] (500ms) -> human approval [1500..11500] (10000ms)
    tracker.onUserWaitStart("req-1", at(1_500));
    // Incidental stream event during human wait does not break user_wait.
    tracker.onModelToken(at(5_000));
    tracker.onUserWaitEnd("req-1", at(11_500));
    // Tool runs [11500..13000] (1500ms) -> Call 2 [13000..15000] (2000ms), TTFT = 400ms
    tracker.onToolEnd("cmd-1", at(13_000));
    tracker.onModelToken(at(13_400));
    tracker.onApiUsage(at(15_000));

    assert.deepStrictEqual(tracker.finalize({ completedAt: at(15_000), outputTokens: 300 }), {
      queueMs: 0,
      inferenceMs: 3_000,
      toolMs: 2_000,
      userWaitMs: 10_000,
      apiCallCount: 2,
      ttftMsP50: 300,
      outputTokPerS: 100,
    });
  });

  it("isolates pre-token and mid-stream retryMs and suppresses corrupted post-retry TTFT", () => {
    const preToken = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Pre-token 429 at 1000 -> backoff [1000..5000] -> retried response [5000..7000]
    preToken.onRetryStart(at(1_000));
    preToken.onRetryEnd(at(5_000));
    preToken.onModelToken(at(5_200));
    preToken.onApiUsage(at(7_000));
    assert.deepStrictEqual(preToken.finalize({ completedAt: at(7_000), outputTokens: 200 }), {
      queueMs: 0,
      inferenceMs: 2_000,
      toolMs: 0,
      retryMs: 5_000,
      apiCallCount: 1,
      outputTokPerS: 100,
    });

    const midStream = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Attempt 1 streams [0..2000] (TTFT 400), disconnects -> backoff [2000..6000] -> Attempt 2 [6000..9000]
    midStream.onModelToken(at(400));
    midStream.onRetryStart(at(2_000));
    midStream.onRetryEnd(at(6_000));
    midStream.onModelToken(at(6_000));
    midStream.onApiUsage(at(9_000));
    assert.deepStrictEqual(midStream.finalize({ completedAt: at(9_000), outputTokens: 250 }), {
      queueMs: 0,
      inferenceMs: 5_000,
      toolMs: 0,
      retryMs: 4_000,
      apiCallCount: 1,
      ttftMsP50: 400,
      outputTokPerS: 50,
    });

    // Mid-stream disconnect that fails/stops during retry without recovery still counts the call
    // that produced tokens, rather than reporting ttftMsP50 with apiCallCount: 0.
    const unrecovered = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    unrecovered.onModelToken(at(400));
    unrecovered.onRetryStart(at(2_000));
    assert.deepStrictEqual(unrecovered.finalize({ completedAt: at(6_000) }), {
      queueMs: 0,
      inferenceMs: 2_000,
      toolMs: 0,
      retryMs: 4_000,
      apiCallCount: 1,
      ttftMsP50: 400,
    });

    // Pre-token 429 that fails without recovery still reports apiCallCount: 0 and no TTFT.
    const preTokenUnrecovered = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    preTokenUnrecovered.onRetryStart(at(1_000));
    assert.deepStrictEqual(preTokenUnrecovered.finalize({ completedAt: at(5_000) }), {
      queueMs: 0,
      inferenceMs: 0,
      toolMs: 0,
      retryMs: 5_000,
      apiCallCount: 0,
    });
  });

  it("tracks backgroundHoldMs cleanly and wakes without phantom API calls or leaked debounce", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1 [0..2000] (TTFT 300) -> prompt settles into background hold [2000..32000] (30000ms)
    tracker.onModelToken(at(300));
    tracker.enterBackgroundHold(at(2_000), { hasModelActivity: true });
    // Post-settle continuation wakes at 32000 -> Call 2 [32000..34000] (2000ms)
    tracker.onModelToken(at(32_000));
    // Quiet at 34000 -> 3000ms deferred finalize debounce excluded by pause
    tracker.pause(at(34_000), { hasModelActivity: true });

    assert.deepStrictEqual(
      tracker.finalize({ completedAt: at(37_000), outputTokens: 400, hasModelActivity: true }),
      {
        queueMs: 0,
        inferenceMs: 4_000,
        toolMs: 0,
        backgroundHoldMs: 30_000,
        apiCallCount: 2,
        ttftMsP50: 300,
        outputTokPerS: 100,
      },
    );
  });

  it("tracks foreground subagentWaitMs with nested userWaitMs and no overlap with toolMs", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1 [0..1000] (TTFT 250) -> foreground subagent [1000..2000] -> approval [2000..7000]
    // -> subagent resumes [7000..17000] -> Call 2 [17000..19000] (TTFT 350)
    tracker.onModelToken(at(250));
    tracker.onSubagentWaitStart("sub-1", at(1_000));
    assert.strictEqual(tracker.hasActiveForegroundWork(), true);
    tracker.onUserWaitStart("req-sub", at(2_000));
    tracker.onUserWaitEnd("req-sub", at(7_000));
    tracker.onSubagentWaitEnd("sub-1", at(17_000));
    assert.strictEqual(tracker.hasActiveForegroundWork(), false);
    tracker.onModelToken(at(17_350));
    tracker.onApiUsage(at(19_000));

    assert.deepStrictEqual(tracker.finalize({ completedAt: at(19_000), outputTokens: 300 }), {
      queueMs: 0,
      inferenceMs: 3_000,
      toolMs: 0,
      userWaitMs: 5_000,
      subagentWaitMs: 11_000,
      apiCallCount: 2,
      ttftMsP50: 300,
      outputTokPerS: 100,
    });
  });

  it("keeps userWaitMs out of closeToolStep uncredited tail reclassification", () => {
    const tracker = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Call 1 [0..2000] -> boundary at 2000 -> approval [2000..12000] (10000ms)
    // -> itemless tool [12000..15000] (3000ms) -> usage at 15000 -> Call 2 [15000..17000]
    tracker.onModelToken(at(400));
    tracker.markToolStepBoundary(at(2_000));
    tracker.onUserWaitStart("approval-1", at(2_000), { countApiCall: false });
    tracker.onUserWaitEnd("approval-1", at(12_000));
    tracker.onApiUsage(at(15_000));
    tracker.closeToolStep(at(15_000), { countApiCall: false });
    tracker.onModelToken(at(15_600));
    tracker.onApiUsage(at(17_000));

    assert.deepStrictEqual(tracker.finalize({ completedAt: at(17_000), outputTokens: 400 }), {
      queueMs: 0,
      inferenceMs: 4_000,
      toolMs: 3_000,
      userWaitMs: 10_000,
      apiCallCount: 2,
      ttftMsP50: 500,
      outputTokPerS: 100,
    });
  });

  it("carries onApiUsage inference evidence across backgroundHold and retry transitions without fabricating TTFT", () => {
    const intoHold = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Usage reported at 4000ms with no prior token event -> immediately enters background hold [4000..10000].
    intoHold.onApiUsage(at(4_000));
    intoHold.enterBackgroundHold(at(4_000));
    assert.deepStrictEqual(intoHold.finalize({ completedAt: at(10_000) }), {
      queueMs: 0,
      inferenceMs: 4_000,
      toolMs: 0,
      backgroundHoldMs: 6_000,
      apiCallCount: 1,
    });

    const intoRetry = new TurnTimingTracker({
      runRequestedAt: at(0),
      turnStartedAt: at(0),
    });
    // Usage reported at 4000ms -> retry starts at 4000ms -> [0..4000] stays in inferenceMs, [4000..9000] in retryMs.
    intoRetry.onApiUsage(at(4_000));
    intoRetry.onRetryStart(at(4_000));
    assert.deepStrictEqual(intoRetry.finalize({ completedAt: at(9_000) }), {
      queueMs: 0,
      inferenceMs: 4_000,
      toolMs: 0,
      retryMs: 5_000,
      apiCallCount: 1,
    });
  });
});
