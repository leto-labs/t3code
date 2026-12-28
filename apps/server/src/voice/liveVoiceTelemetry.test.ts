import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { it } from "@effect/vitest";
import { LiveVoiceReportTimingInput } from "@t3tools/contracts/liveVoice";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";

import {
  LiveVoiceSpeechCadence,
  LiveVoiceTelemetryTracker,
  logLiveVoiceClientCrash,
  logLiveVoiceTelemetry,
  summarizeLiveVoiceRun,
} from "./liveVoiceTelemetry.ts";

const handoffId = "d1f01300-a297-461a-928e-048dd1d33514";
const attemptId = "d1f01300-a297-461a-928e-048dd1d33515";
const followUpId = "d1f01300-a297-461a-928e-048dd1d33516";
const otherAttemptId = "d1f01300-a297-461a-928e-048dd1d33517";
const threadId = ThreadId.make("voice-test");
const messageId = MessageId.make("voice-request");
const now = (ms: number) => DateTime.makeUnsafe(ms);
const turnId = ProviderTurnId.make("voice-provider-turn");
const instanceId = ProviderInstanceId.make("codex");
const decodeReport = Schema.decodeUnknownEffect(LiveVoiceReportTimingInput);
const secret = "sk-fake-credential-012345";
const run: OrchestrationV2Run = {
  id: RunId.make("voice-run"),
  threadId,
  providerInstanceId: instanceId,
  modelSelection: {
    instanceId,
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  status: "completed",
  providerThreadId: null,
  activeAttemptId: null,
  userMessageId: messageId,
  rootNodeId: null,
  requestedAt: now(130),
  startedAt: now(200),
  completedAt: now(700),
  checkpointId: null,
  contextHandoffId: null,
  ordinal: 1,
};
const item = (id: string, start: number, end: number) => ({
  id: TurnItemId.make(id),
  title: "user's private prompt",
  providerTurnId: turnId,
  providerThreadId: null,
  threadId,
  runId: run.id,
  nodeId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  startedAt: now(start),
  completedAt: now(end),
  updatedAt: now(end),
});

describe("Live Voice backend telemetry", () => {
  it("joins server and client milestones and emits only one late update", () => {
    const tracker = new LiveVoiceTelemetryTracker();
    tracker.begin(handoffId, attemptId, 100);
    tracker.route(handoffId, 30, 20);
    tracker.report({ handoffId, attemptId: otherAttemptId, stagePaintMs: 99 }, 170);
    tracker.report({ handoffId, attemptId, speechEndToHandoffMs: 15 }, 180);
    tracker.begin(followUpId, attemptId, 200);
    tracker.finishWork(handoffId);
    expect(tracker.settle(handoffId, "ok", 700, 740, 740, undefined)).toMatchObject({
      handoffId,
      phase: "settled",
      handoffReceivedAtMs: 100,
      followUpReceivedWhileActive: true,
      decisionsMs: 30,
      stageApplyMs: 20,
      speechEndToHandoffMs: 15,
      handoffToSpeechAckMs: 640,
      speechAckMs: 40,
      stagePaintMs: undefined,
    });
    tracker.report({ handoffId, attemptId, stagePaintMs: 57 }, 760);
    tracker.report({ handoffId, attemptId, stagePaintMs: 500, micReadyWhileWorking: false }, 790);
    tracker.report({ handoffId, attemptId, firstAudioPlaybackMs: 800 }, 5_740);
    expect(tracker.sweep(5_739)).toEqual([]);
    expect(tracker.sweep(5_740)).toMatchObject([
      {
        handoffId,
        phase: "client_update",
        stagePaintMs: 57,
        micReadyWhileWorking: false,
        firstAudioPlaybackMs: undefined,
      },
    ]);
    expect(tracker.sweep(6_000)).toEqual([]);
    expect(tracker.settle(handoffId, "ok", 800, 900, 900, undefined)).toBeUndefined();
  });

  it("bounds active entries and expires abandoned handoffs", () => {
    const tracker = new LiveVoiceTelemetryTracker();
    tracker.begin(handoffId, attemptId, 0);
    for (let index = 0; index < 512; index++) tracker.begin(`test-${index}`, attemptId, 1);
    expect(tracker.settle(handoffId, "cancelled", 10, undefined, 10, undefined)).toBeUndefined();
    expect(tracker.sweep(3_600_001)).toHaveLength(512);
    expect(tracker.sweep(3_600_002)).toEqual([]);
  });

  it("keeps telemetry through a dropped leg and accepts reports from the new attempt", () => {
    const tracker = new LiveVoiceTelemetryTracker();
    tracker.begin(handoffId, attemptId, 0);
    tracker.rejoin(handoffId, otherAttemptId);
    tracker.report({ handoffId, attemptId, stagePaintMs: 2 }, 100);
    tracker.report({ handoffId, attemptId: otherAttemptId, stagePaintMs: 4 }, 101);
    expect(tracker.settle(handoffId, "error", 110, undefined, 115, undefined)).toMatchObject({
      stagePaintMs: 4,
      speechAckMs: undefined,
      handoffToSpeechAckMs: undefined,
    });
  });

  it("validates bounded numeric and correlation fields at the RPC boundary", () => {
    const valid = Schema.is(LiveVoiceReportTimingInput);
    expect(valid({ handoffId, attemptId, firstAudioPlaybackMs: 3_600_000 })).toBe(true);
    for (const bad of [NaN, Infinity, -1, 0.1, 3_600_001, "3"])
      expect(valid({ handoffId, attemptId, stagePaintMs: bad })).toBe(false);
    expect(valid({ handoffId: "a".repeat(200), attemptId })).toBe(false);
    expect(valid({ handoffId, attemptId: "untrusted", micReadyWhileWorking: true })).toBe(false);
  });

  it("prefers provider timing and the applied selection when the adapter reports them", () => {
    const timing = summarizeLiveVoiceRun({
      run,
      messageId,
      dispatchedAt: 125,
      provider: "codex",
      requestedSelection: {
        instanceId,
        model: "gpt-6-astra",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      turn: {
        id: turnId,
        providerThreadId: ProviderThreadId.make("voice-provider-thread"),
        nodeId: NodeId.make("voice-node"),
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: now(210),
        completedAt: now(700),
        model: "gpt-6.3-astra",
        serviceTier: "priority",
        toolCallCount: 4,
        turnTiming: { queueMs: 70, inferenceMs: 280, toolMs: 209, apiCallCount: 2 },
      },
      items: [],
    });
    expect(timing).toMatchObject({
      model: "gpt-6.3-astra",
      requestedModel: "gpt-6-astra",
      reasoningEffort: "high",
      requestedReasoningEffort: "low",
      serviceTier: "priority",
      requestedServiceTier: "standard",
      toolCallCount: 4,
      toolExecutionMs: 209,
      modelInferenceMs: 280,
    });
  });

  it.effect(
    "logs model and overlapping tool timing without transcript, paths, output, or secrets",
    () =>
      Effect.gen(function* () {
        const items: OrchestrationV2TurnItem[] = [
          {
            ...item("tool-one", 275, 420),
            type: "command_execution",
            input: "/private/path",
            output: secret,
          },
          {
            ...item("tool-two", 320, 510),
            type: "command_execution",
            input: "user's private prompt",
          },
          {
            ...item("assistant", 600, 700),
            type: "assistant_message",
            text: "private assistant answer",
            messageId,
            streaming: false,
          },
        ];
        const timing = summarizeLiveVoiceRun({
          run,
          messageId,
          dispatchedAt: 125,
          provider: "codex",
          turn: undefined,
          items,
          requestedSelection: { instanceId, model: "/private/model.safetensors" },
        });
        expect(timing).toMatchObject({
          provider: "codex",
          model: "gpt-6-astra",
          reasoningEffort: "high",
          dispatchToQueueMs: 5,
          queueToRunStartMs: 70,
          runStartToFirstModelEventMs: 75,
          toolCallCount: 2,
          toolExecutionMs: 235,
          agentTurnMs: 500,
        });
        const unsafeMetadata = summarizeLiveVoiceRun({
          run: { ...run, modelSelection: { instanceId, model: secret } },
          messageId: MessageId.make("steered"),
          dispatchedAt: 300,
          provider: secret,
          turn: undefined,
          items,
          requestedSelection: { instanceId, model: "/private/model.safetensors" },
        });
        expect(unsafeMetadata).toMatchObject({
          provider: undefined,
          model: undefined,
          requestedModel: undefined,
          dispatchToQueueMs: undefined,
          queueToRunStartMs: undefined,
        });
        const tracker = new LiveVoiceTelemetryTracker();
        const logged: unknown[] = [];
        const logging = Logger.layer([
          Logger.make(({ message }) => {
            logged.push(message);
          }),
        ]);
        tracker.begin(handoffId, attemptId, 100);
        tracker.begin(followUpId, attemptId, 250);
        yield* Effect.gen(function* () {
          yield* logLiveVoiceTelemetry(tracker.settle(handoffId, "ok", 720, 745, 745, timing)!);
          yield* logLiveVoiceTelemetry(
            tracker.settle(followUpId, "error", 721, undefined, 750, unsafeMetadata)!,
          );
        }).pipe(Effect.provide(logging));
        expect(logged).toHaveLength(2);
        const json = JSON.stringify(logged);
        expect(json).toContain("live_voice.handoff.telemetry");
        for (const privateText of [
          secret,
          "user's private prompt",
          "private assistant answer",
          "/private/",
          attemptId,
        ])
          expect(json).not.toContain(privateText);
      }),
  );
});

it.effect("warns of a client crash with nothing but its decoded fields", () =>
  Effect.gen(function* () {
    const crash = {
      id: attemptId,
      occurredAt: "2026-12-28T10:00:00.000Z",
      source: "mobile_js",
      androidSdk: 36,
      deviceModel: "Pixel 9",
      exceptionClass: "com.facebook.react.common.JavascriptException",
      frames: ["render@1:2345"],
    };
    const { clientCrash } = yield* decodeReport({
      attemptId,
      clientCrash: { ...crash, message: secret },
    });
    const logged: unknown[] = [];
    const unchecked = [...clientCrash!.frames, `/private/path ${secret}`];
    yield* logLiveVoiceClientCrash({ ...clientCrash!, frames: unchecked }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            logged.push([logLevel, message]);
          }),
        ]),
      ),
    );
    expect(logged).toEqual([["Warn", ["live_voice.client.crash", crash]]]);
  }),
);

describe("LiveVoiceSpeechCadence", () => {
  it("tells of a stall and a loop once for each turn, and counts both", () => {
    const cadence = new LiveVoiceSpeechCadence();
    expect(cadence.hear("The build", 0)).toBeUndefined();
    expect(cadence.hear(" is", 2_900)).toBeUndefined();
    expect(cadence.hear(" done", 6_000)).toMatchObject({ kind: "stall", gapMs: 3_100 });
    expect(cadence.hear(" now", 9_500)).toBeUndefined();
    cadence.finish();
    // A pause between two turns is only silence.
    expect(cadence.hear("No no no, that is", 60_000)).toBeUndefined();
    expect(cadence.hear(" uh uh uh uh uh", 60_100)).toBeUndefined();
    expect(cadence.hear(" Uh...", 60_200)).toEqual({
      kind: "loop",
      gapMs: 100,
      repeats: 6,
      turnDeltas: 3,
      turnMs: 200,
    });
    expect(cadence.hear(" uh", 60_300)).toBeUndefined();
    expect(cadence.totals).toEqual({
      turns: 2,
      deltas: 8,
      stalls: 1,
      loops: 1,
      longestGapMs: 3_500,
    });
  });
});
