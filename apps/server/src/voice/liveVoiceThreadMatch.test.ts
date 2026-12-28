import { expect, it } from "@effect/vitest";

import { matchThread, type NamedThread } from "./liveVoiceThreadMatch.ts";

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
