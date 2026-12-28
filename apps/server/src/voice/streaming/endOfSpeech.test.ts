import { expect, it } from "@effect/vitest";

import { makeEndOfSpeech } from "./endOfSpeech.ts";

function frame(level: number) {
  const pcm = Buffer.alloc(640);
  for (let offset = 0; offset < pcm.length; offset += 2)
    pcm.writeInt16LE(offset % 4 === 0 ? level : -level, offset);
  return pcm;
}

function frames(count: number, levels: ReadonlyArray<number>) {
  return Buffer.concat(
    Array.from({ length: count }, (_, index) => frame(levels[index % levels.length]!)),
  );
}

it("withholds silence and learns a steady noise floor before it fluctuates", () => {
  const detector = makeEndOfSpeech();
  expect([...detector.push(frames(100, [0]))]).toHaveLength(0);
  expect([...detector.push(frames(20, [400, 420, 390, 410]))]).toHaveLength(0);
  expect([...detector.push(frames(50, [400, 600]))]).toHaveLength(0);
  expect([...detector.push(frames(25, [0]))]).toHaveLength(0);
});

it("hears a quiet speaker above steady room noise and commits on the 500 ms pause", () => {
  const detector = makeEndOfSpeech();
  expect([...detector.push(frames(80, [40, 42, 38]))]).toEqual([]);
  const onset = [...detector.push(frames(7, [95, 160, 105]))];
  expect(onset).toHaveLength(1);
  expect(onset[0]?.pcm.length).toBe((8 + 7) * 640);
  expect(onset[0]?.commit).toBe(false);
  expect([...detector.push(frames(24, [40]))].map(({ commit }) => commit)).toEqual([false]);
  // Hold frames are digitally silent. They count toward the pause at the same rate as room noise.
  expect([...detector.push(frame(0))].map(({ commit }) => commit)).toEqual([true]);
  expect([...detector.push(frames(100, [0]))]).toEqual([]);
});

it("commits once louder background noise has been quiet relative to its new level", () => {
  const detector = makeEndOfSpeech();
  expect([...detector.push(frames(60, [40]))]).toEqual([]);
  expect([...detector.push(frames(12, [240, 480]))].map(({ commit }) => commit)).toEqual([false]);
  // The fan comes on while the speaker is still talking.
  expect([...detector.push(frames(20, [400, 800]))].map(({ commit }) => commit)).toEqual([false]);
  expect([...detector.push(frames(52, [400]))].map(({ commit }) => commit)).toEqual([false]);
  expect([...detector.push(frame(400))].map(({ commit }) => commit)).toEqual([true]);
  expect([...detector.push(frames(50, [400]))]).toEqual([]);
});

it("caps a turn even when its level keeps rising and falling", () => {
  const detector = makeEndOfSpeech();
  const before = [...detector.push(frames(1499, [240, 480]))];
  expect(before.map(({ commit }) => commit)).toEqual([false]);
  expect([...detector.push(frame(480))].map(({ commit }) => commit)).toEqual([true]);
  expect([...detector.push(frames(7, [240, 480]))].map(({ commit }) => commit)).toEqual([false]);
  expect([...detector.push(frames(25, [0]))].map(({ commit }) => commit)).toEqual([true]);
  expect([...detector.push(frames(100, [0]))]).toEqual([]);
});
