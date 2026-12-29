import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { liveVoiceMessageId } from "@t3tools/contracts/liveVoice";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { boundSpeech } from "./liveVoiceContext.ts";
import {
  awaitSpoken,
  noSteps,
  WaitingPresentations,
  type HeardReply,
} from "./liveVoicePresentation.ts";

const say = "Requests enter the gateway and fan out to three workers.";

describe("awaitSpoken", () => {
  const listen = Effect.fnUntraced(function* (text: string, replying = false) {
    const replies = yield* Queue.unbounded<HeardReply>();
    const waiting = yield* awaitSpoken(text, replies, replying).pipe(Effect.forkChild);
    return {
      waiting,
      hears: (heard: string, done = true) => Queue.offer(replies, { text: heard, done }),
      isWaitingAfter: Effect.fnUntraced(function* (duration: Duration.Input) {
        yield* TestClock.adjust(duration);
        assert.isUndefined(waiting.pollUnsafe());
      }),
    };
  });

  it.effect.each([
    ["how the step begins", say, "Requests enter the gateway and fan out to three"],
    [
      "how it begins, up to a word it also ends with",
      "Check the worker, then restart the worker.",
      "Check the worker, then restart the",
    ],
    [
      "how it begins, up to where its last words come first",
      "The gateway routes new requests to the worker and returns to the worker.",
      "The gateway routes new requests to the worker.",
    ],
    ["a filler", say, "One moment while I open that."],
    ["a filler with its words", "Open the first one.", "One moment while I open that."],
    ["a filler with all but its last word", "Open the first one.", "Let me open the first tab."],
    ["an answer about something else", say, "All of the tests pass now."],
  ] as const)("does not take %s for all of it", ([, text, heard]) =>
    Effect.gen(function* () {
      const { hears, isWaitingAfter, waiting } = yield* listen(text);
      yield* hears(heard);
      yield* isWaitingAfter("6 seconds");
      yield* hears(text);
      assert.equal(yield* Fiber.join(waiting), "reply_done");
    }),
  );

  it.effect("takes the step in other words once nothing follows them", () =>
    Effect.gen(function* () {
      const { hears, isWaitingAfter, waiting } = yield* listen(say);
      yield* hears("Three workers sit behind the gateway and share the requests.");
      yield* isWaitingAfter("2 seconds");
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Fiber.join(waiting), "reply_quiet");
    }),
  );

  it.effect("does not take the reply it was asked in for its own, even with the same words", () =>
    Effect.gen(function* () {
      const { hears, isWaitingAfter, waiting } = yield* listen(say, true);
      yield* hears(" and fan out to three workers.", false);
      yield* hears(say);
      yield* isWaitingAfter("6 seconds");
      yield* hears(say);
      assert.equal(yield* Fiber.join(waiting), "reply_done");
    }),
  );

  it.effect("gives up on a reply whose end never arrives, but not on one that goes on", () =>
    Effect.gen(function* () {
      const { hears, isWaitingAfter, waiting } = yield* listen(say);
      yield* TestClock.adjust("15 seconds");
      yield* hears("Requests enter", false);
      yield* isWaitingAfter("4 seconds");
      yield* hears(" the gateway", false);
      yield* isWaitingAfter("4 seconds");
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Fiber.join(waiting), "timeout");
    }),
  );

  it.effect.each([
    ["sounds", "mm "],
    ["talk about something else", "tests pass "],
  ] as const)("does not wait forever for a step while it only hears %s", ([, noise]) =>
    Effect.gen(function* () {
      const { hears, waiting } = yield* listen(say);
      for (let second = 0; second < 40; second += 1) {
        yield* hears(noise, false);
        yield* TestClock.adjust("1 second");
      }
      assert.equal(yield* Fiber.join(waiting), "no_speech");
    }),
  );
});

it("keeps the presentations without a call that were looked at last, and none for long", () => {
  const waiting = new WaitingPresentations();
  const thread = (index: number) => ThreadId.make(`thread-${index}`);
  const steps = (index: number, now: number) => waiting.get(thread(index), now).steps.length;
  const row = { messageId: liveVoiceMessageId("steps", 1), words: "", saved: "" };
  const put = (index: number) =>
    waiting.put(thread(index), { ...noSteps(), steps: [{ say, row }], askedAt: index }, index);
  for (let index = 0; index < 16; index += 1) put(index);
  assert.equal(steps(0, 20), 1);
  put(16);
  assert.equal(steps(0, 20), 1);
  assert.equal(steps(1, 20), 0);
  // Looking at it does not make it last longer.
  assert.equal(steps(0, 15 * 60 * 1_000 - 1), 1);
  assert.equal(steps(0, 15 * 60 * 1_000), 0);
});

it("cuts what a step says at a sentence or a word, without sending the user elsewhere", () => {
  const long = "The gateway checks it. ".repeat(40);
  const cut = boundSpeech(long, "", "");
  assert.isAtMost(new TextEncoder().encode(cut).byteLength, 500);
  assert.match(cut, /The gateway checks it\.$/);
  assert.match(boundSpeech("wörter ".repeat(100), "", ""), /wörter…$/);
});
