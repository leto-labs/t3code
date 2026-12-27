import { describe, expect, it } from "@effect/vitest";

import { readsBack } from "./liveVoiceReadback.ts";

const DEPLOYED =
  "The build finished in 4 minutes. The package deployment succeeded on the staging host, and the smoke tests passed for every region.";

describe("readsBack", () => {
  it.each([
    ["the same words", "The tests pass.", "**The tests pass.**"],
    [
      "a clipped beginning",
      "The robot is \u201cRun in thread.\u201d",
      "The robot button is Run in thread.",
    ],
    [
      "a summary in other words",
      "The package deployment succeeded on staging, and the smoke tests passed for every region.",
      DEPLOYED,
    ],
    [
      "outcomes told in another order",
      "Staging passed, and production failed.",
      "Production failed and staging passed.",
    ],
    [
      "a version said aloud",
      "The two calls ran on version one-point-two.",
      "2 calls ran on version 1.2.",
    ],
    [
      "a negation the answer has too",
      "No, the picker does not list that voice.",
      "The voice picker doesn\u2019t list that voice, no.",
    ],
  ])("is true for %s", (_, speech, answer) => {
    expect(readsBack(speech, answer)).toBe(true);
  });

  it.each([
    ["the opposite outcome", "Package deployment failed.", "The package deployment succeeded."],
    [
      "one opposite outcome in a long summary",
      "The build finished. The package deployment succeeded on the staging host, but the smoke tests failed for every region.",
      DEPLOYED,
    ],
    [
      "a negation the answer does not have",
      "The package deployment on the staging host was not a success, and the smoke tests never passed for any region.",
      DEPLOYED,
    ],
    ["a negation it leaves out", "The tests pass on main.", "The tests do not pass on main."],
    ["how far it got", "The tests passed on main.", "The tests passed only on main."],
    ["another number", "Five tests ran on main.", "Three tests ran on main."],
    ["one instead of two", "One record was deleted.", "Two records were deleted."],
    ["two instead of one", "Two records were deleted.", "One record was deleted."],
    ["a number of something else", "Five tests ran on main.", "Three of five tests ran on main."],
    [
      "outcomes that changed places",
      "Production failed and staging passed.",
      "Production passed and staging failed.",
    ],
    [
      "outcomes that changed places around the same words",
      "The integration tests passed, but the unit tests failed.",
      "The unit tests passed, but the integration tests failed.",
    ],
    [
      "outcomes that changed places in a long summary",
      "The build finished in 4 minutes. The smoke tests succeeded on the staging host, and the package deployment passed for every region.",
      DEPLOYED,
    ],
    [
      "an outcome that takes in more",
      "Production and staging failed.",
      "Production is fine. Staging failed.",
    ],
    [
      "names that changed places",
      "Breeze is on Home and Maple is on Work.",
      "Maple is on Home and Breeze is on Work.",
    ],
    [
      "both an outcome and its opposite",
      "It did not pass. It did pass on main.",
      "It did pass on main.",
    ],
    ["the opposite word", "The upload is unsafe.", "The upload is safe."],
    [
      "something the answer does not say",
      `${DEPLOYED} I also updated the changelog entry.`,
      DEPLOYED,
    ],
    ["a question of its own", "Want me to deploy the package?", DEPLOYED],
    // Without knowing the language, a word that is not in the answer can be the one that matters.
    [
      "a new word in another language",
      "Das Paket wurde auf dem Staging Server nicht ausgeliefert und alle Tests sind f\u00fcr jede Region fehlgeschlagen",
      "Das Paket wurde auf dem Staging Server ausgeliefert und alle Tests sind f\u00fcr jede Region erfolgreich gewesen",
    ],
    ["a single word", "Ready.", "Ready when you are."],
  ])("is false for %s", (_, speech, answer) => {
    expect(readsBack(speech, answer)).toBe(false);
  });
});
