import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { LiveVoiceClientTelemetry } from "./telemetry.ts";

const handoffId = "d1f01300-a297-461a-928e-048dd1d33514";
const stageThreadId = ThreadId.make("thread-stage");

afterEach(() => vi.useRealTimers());

describe("Live Voice client telemetry", () => {
  it("uses a single speech stop and correlates paint arriving before the Stage notice", () => {
    const report = vi.fn();
    let at = 100;
    const tracker = new LiveVoiceClientTelemetry(report, () => at);
    tracker.speech("stopped");
    at = 180;
    tracker.observe({ handoffId }, false, true, undefined);
    at = 230;
    tracker.painted(stageThreadId, 8);
    at = 250;
    tracker.observe({ handoffId, stageRevision: 7, stageThreadId }, false, true, undefined);
    expect(report.mock.calls).toEqual([[{ handoffId, speechEndToHandoffMs: 80 }]]);
    tracker.observe({ handoffId, stageRevision: 8, stageThreadId }, false, true, undefined);
    tracker.microphoneUnavailable();
    tracker.observe({ handoffId, stageRevision: 8, stageThreadId }, true, true, undefined);
    tracker.observe({ handoffId, stageRevision: 8, stageThreadId }, true, true, undefined);
    expect(report.mock.calls).toEqual([
      [{ handoffId, speechEndToHandoffMs: 80 }],
      [{ handoffId, stagePaintMs: 50 }],
      [{ handoffId, micReadyWhileWorking: false }],
    ]);
  });

  it("never takes the paint of the thread the call moved to for the one that was asked", () => {
    const report = vi.fn();
    const tracker = new LiveVoiceClientTelemetry(report, () => 0);
    tracker.observe({ handoffId }, false, true, undefined);
    tracker.painted(ThreadId.make("thread-moved-to"), 8);
    tracker.observe({ handoffId, stageRevision: 8, stageThreadId }, false, true, undefined);
    expect(report).not.toHaveBeenCalled();
    tracker.painted(stageThreadId, 8);
    expect(report).toHaveBeenCalledExactlyOnceWith({ handoffId, stagePaintMs: 0 });
  });

  it.each([210, 300])("keeps the measured quiet when the provider's stop comes at %i", (late) => {
    const report = vi.fn();
    let at = 10;
    const tracker = new LiveVoiceClientTelemetry(report, () => at);
    tracker.microphoneLevel(0.3);
    at = 20;
    tracker.microphoneLevel(0);
    at = Math.min(late, 230);
    tracker.microphoneLevel(0);
    at = late;
    tracker.speech("stopped");
    at = 320;
    tracker.observe({ handoffId }, false, true, undefined);
    expect(report).toHaveBeenCalledExactlyOnceWith({ handoffId, speechEndToHandoffMs: 300 });
  });

  it("records the start of a quiet interval and a paint after the revision notice", () => {
    const report = vi.fn();
    let at = 10;
    const tracker = new LiveVoiceClientTelemetry(report, () => at);
    tracker.microphoneLevel(0.3);
    at = 20;
    tracker.microphoneLevel(0);
    at = 220;
    tracker.microphoneLevel(0);
    at = 290;
    tracker.observe({ handoffId }, false, true, undefined);
    tracker.observe({ handoffId, stageRevision: 2, stageThreadId }, true, true, undefined);
    at = 400;
    tracker.painted(stageThreadId, 3);
    tracker.painted(stageThreadId, 2);
    expect(report.mock.calls).toEqual([
      [{ handoffId, speechEndToHandoffMs: 270 }],
      [{ handoffId, micReadyWhileWorking: true }],
      [{ handoffId, stagePaintMs: 110 }],
    ]);
  });

  it("credits each move to the request that made it, also when the call goes back and forth", () => {
    const report = vi.fn();
    let at = 0;
    const tracker = new LiveVoiceClientTelemetry(report, () => at);
    const [a, b] = [ThreadId.make("a"), ThreadId.make("b")];
    const moves = [
      [handoffId, b],
      ["d1f01300-a297-461a-928e-048dd1d33515", a],
      ["d1f01300-a297-461a-928e-048dd1d33516", b],
    ] as const;
    for (const [index, [id, to]] of moves.entries()) {
      at = index * 1_000;
      tracker.observe({ handoffId: id }, false, true, undefined);
      tracker.switched(to);
      // Every update of an earlier request still says where that one moved the call.
      for (const [earlier, there] of moves.slice(0, index + 1))
        tracker.observe({ handoffId: earlier, switchedThreadId: there }, false, true, undefined);
      // The first move is gone before its thread is ever shown.
      if (index === 0) continue;
      at += 100 * index;
      tracker.threadShown(to);
      tracker.threadShown(to);
    }
    expect(report.mock.calls).toEqual([
      [{ handoffId: moves[1][0], threadSwitchUiReadyMs: 100 }],
      [{ handoffId: moves[2][0], threadSwitchUiReadyMs: 200 }],
    ]);
  });

  it.each([
    { painted: [2], ms: 50 },
    { painted: [4], ms: 50 },
    { painted: [3, 4], ms: 50 },
    { painted: [9], ms: undefined },
  ])("times the first paint of rapid Stage changes when it is of $painted", ({ painted, ms }) => {
    const report = vi.fn();
    let at = 0;
    const tracker = new LiveVoiceClientTelemetry(report, () => at);
    tracker.observe({ handoffId }, false, true, undefined);
    for (const stageRevision of [2, 3, 4])
      tracker.observe({ handoffId, stageRevision, stageThreadId }, false, true, undefined);
    for (const revision of painted) {
      at += 50;
      tracker.painted(stageThreadId, revision);
    }
    expect(report.mock.calls).toEqual(ms === undefined ? [] : [[{ handoffId, stagePaintMs: ms }]]);
  });

  it("subtracts handoff notification transit using the existing host clock estimate", () => {
    const report = vi.fn();
    let at = 100;
    const tracker = new LiveVoiceClientTelemetry(
      report,
      () => at,
      () => at + 10_000,
    );
    tracker.speech("stopped");
    at = 250;
    tracker.observe({ handoffId, receivedAtMs: 10_210 }, false, true, undefined);
    expect(report).toHaveBeenCalledExactlyOnceWith({ handoffId, speechEndToHandoffMs: 110 });
  });

  it("requires silence before measuring a rising remote audio level", async () => {
    vi.useFakeTimers();
    const report = vi.fn();
    const readLevel = vi
      .fn<() => Promise<number | null>>()
      .mockResolvedValueOnce(0)
      .mockResolvedValue(0.04);
    let at = 0;
    const tracker = new LiveVoiceClientTelemetry(report, () => at);
    tracker.observe({ handoffId }, false, true, readLevel);
    tracker.observe({ handoffId, speechAcknowledged: true }, true, true, readLevel);
    at = 80;
    await vi.advanceTimersByTimeAsync(80);
    expect(report.mock.calls).toEqual([
      [{ handoffId, micReadyWhileWorking: true }],
      [{ handoffId, firstAudioPlaybackMs: 80 }],
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readLevel).toHaveBeenCalledTimes(2);
  });

  it("does not report old snapshots, ongoing audio, or playback after track loss", async () => {
    vi.useFakeTimers();
    const report = vi.fn();
    const tracker = new LiveVoiceClientTelemetry(report, () => 0);
    const readLevel = vi.fn(async () => 0.05);
    tracker.observe({ handoffId, speechAcknowledged: true }, true, true, readLevel);
    expect(readLevel).not.toHaveBeenCalled();
    tracker.observe({ handoffId }, false, true, readLevel);
    tracker.observe({ handoffId, speechAcknowledged: true }, true, true, readLevel);
    await vi.advanceTimersByTimeAsync(80);
    expect(readLevel).toHaveBeenCalledTimes(1);

    const otherId = "d1f01300-a297-461a-928e-048dd1d33515";
    readLevel.mockResolvedValueOnce(0);
    tracker.observe({ handoffId: otherId }, false, true, readLevel);
    tracker.observe({ handoffId: otherId, speechAcknowledged: true }, true, true, readLevel);
    tracker.microphoneUnavailable();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readLevel).toHaveBeenCalledTimes(2);
    expect(report.mock.calls).toEqual([
      [{ handoffId, micReadyWhileWorking: true }],
      [{ handoffId: otherId, micReadyWhileWorking: true }],
    ]);
  });
});
