import { expect, it } from "@effect/vitest";

import {
  asksForNamedThread,
  asksForPreviousThread,
  cutAfterSwitch,
  matchThread,
  type NamedThread,
} from "./liveVoiceThreadMatch.ts";

const thread = (project: string | null, title: string, settled = false): NamedThread => ({
  project,
  title,
  settled,
});
const CURRENT = thread("core", "Order book rewrite");
// Most recent first.
const THREADS = [
  CURRENT,
  thread("markets-rs", "Markets RS"),
  thread("markets-rs", "Fix the fee table"),
  thread("markets-rs", "Venue latency", true),
  thread("t3code", "Live voice switching"),
  thread("scorecard", "Weekly report"),
  thread("core", "Settlement audit", true),
  thread("exchange", "Order book tests"),
  thread("exchange", "Release notes for 0.2"),
  thread("exchange", "Release notes", true),
  thread("dashboards", "Usage charts"),
  thread("dashboards", "Usage alerts"),
  thread(null, "The project"),
];

it.each<readonly [heard: string, meant: string | ReadonlyArray<string> | null]>([
  // The title is the thread's own, though its project has others.
  ["the Markets RS thread", "Markets RS"],
  ["Could you switch this call to the Markets RS thread, please?", "Markets RS"],
  ["fee table", "Fix the fee table"],
  ["markets fee table", "Fix the fee table"],
  // Speech joins and splits names as it likes, and mishears a letter.
  ["T3 Code", "Live voice switching"],
  ["livevoice", "Live voice switching"],
  ["the settlment audit", "Settlement audit"],
  // Settled threads count only when no open one fits, however exactly they are named.
  ["core", "Order book rewrite"],
  ["release notes", "Release notes for 0.2"],
  // Of two open ones, the user does not mean the one they are on.
  ["order book", "Order book tests"],
  ["order book rewrite", "Order book rewrite"],
  ["venue latency", "Venue latency"],
  ["scorecard project", "Weekly report"],
  ["the project", "The project"],
  ["dashboards", ["Usage charts", "Usage alerts"]],
  ["usage", ["Usage charts", "Usage alerts"]],
  // Something in the name is wrong, so even a single match is only a guess.
  ["usage report", ["Weekly report", "Usage charts", "Usage alerts"]],
  ["billing", null],
  ["", null],
])("hears %j as %j", (heard, meant) => {
  const found = matchThread(heard, THREADS, (candidate) => candidate === CURRENT);
  expect(
    found.type === "match"
      ? found.thread.title
      : found.type === "ambiguous"
        ? found.candidates.map(({ title }) => title)
        : null,
  ).toEqual(meant);
});

it("asks for confirmation when only part of a name fits one thread", () => {
  expect(matchThread("latency graph", THREADS, (candidate) => candidate === CURRENT)).toEqual({
    type: "unsure",
    candidate: THREADS[3],
  });
});

// The two threads of a recorded call, and what its user said to move between them.
const VERIFICATION = thread("core", "Live Voice + Stage Verification — v8");
const MARKETS = thread("markets-rs", "Markets RS — Live Voice & Stage Demo");

it.each([
  ["All right, let's switch to Markets-RS", VERIFICATION, MARKETS],
  ["Alright, switch back to stage verification V8", MARKETS, VERIFICATION],
  [
    "Okay, can you go ahead and move this call over to the Markets RS project?",
    VERIFICATION,
    MARKETS,
  ],
])("moves for %j without a model", (heard, current, meant) => {
  expect(asksForNamedThread(heard, ["a.ts"])).toBe(true);
  expect(matchThread(heard, [current, meant], (candidate) => candidate === current)).toEqual({
    type: "match",
    thread: meant,
  });
});

it("cuts a second request off a move, after the longest name first", () => {
  expect(cutAfterSwitch("Okay, switch to Search and replace and check the fees.")).toEqual([
    { said: "Okay, switch to Search and replace", more: "check the fees." },
    { said: "Okay, switch to Search", more: "replace and check the fees." },
  ]);
  expect(cutAfterSwitch("Switch to Markets RS, thanks.")).toEqual([]);
  expect(cutAfterSwitch("Check the fees and then switch to Markets RS")).toEqual([]);
});

it.each([
  "Switch threads",
  "Switch to the chat",
  "Switch to the second pane",
  "Okay, switch to the diff",
  "Switch to a dot t s",
  "Go to the tests",
  "Take a screenshot of the Markets RS thread",
  "Don't switch to Markets RS",
])("leaves %j to a model", (heard) => {
  expect(asksForNamedThread(heard, ["a.ts", "a dot t s"])).toBe(false);
  expect(asksForPreviousThread(heard)).toBe(false);
});

it.each([
  ["Switch back.", true],
  ["Okay, let's switch back please", true],
  ["Alright, go back to the previous thread", true],
  ["Can you return to the last thread we were on?", true],
  ["the previous thread", true],
  // These can be about what is on the Stage.
  ["Go back", false],
  ["Go to the last one", false],
  ["Switch back to stage verification V8", false],
])("knows whether %j means the thread the call was on before", (heard, previous) => {
  expect(asksForPreviousThread(heard)).toBe(previous);
});
