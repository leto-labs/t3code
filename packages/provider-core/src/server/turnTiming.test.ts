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
});
