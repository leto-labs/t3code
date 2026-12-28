import { describe, expect, it } from "@effect/vitest";
import { liveVoiceMessageId } from "@t3tools/contracts/liveVoice";

import { LiveVoiceTranscript, type LiveVoiceRow } from "./liveVoiceTranscript.ts";

type Line =
  | readonly [seconds: number, role: "user" | "assistant", text: string]
  /** The user's words, and later the transcript that Codex finishes them with. */
  | readonly [seconds: number, "user begins" | "user ends", text: string]
  /** What Codex asks for, and what the thread should be asked instead. */
  | readonly [seconds: number, "handoff", input: string, request: string | "repeat"]
  | readonly [seconds: number, "answer", text: string];

/** Plays a call the way Codex 0.180 reports it and returns the rows it leaves, oldest first. */
const play = (lines: ReadonlyArray<Line>): ReadonlyArray<string> => {
  let said = 0;
  const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", (said += 1)));
  const rows = new Map<string, string>();
  const save = (row: LiveVoiceRow | null) => {
    if (row !== null) rows.set(row.messageId, `${row.role}: ${row.text}`);
  };
  for (const line of lines) {
    const at = line[0] * 1_000;
    if (line[1] === "answer") transcript.willReadBack(line[2], at);
    else if (line[1] === "handoff") {
      const request = transcript.request(line[2], at);
      expect(request.type === "repeat" ? request.type : request.text).toBe(line[3]);
      if (request.type === "request")
        rows.set(request.messageId ?? `handoff at ${at}`, `request: ${request.text}`);
    } else if (line[1] === "user begins") save(transcript.hear("user", line[2], at));
    else if (line[1] === "user ends") save(transcript.finish("user", line[2], at));
    else {
      // A turn's words arrive before Codex calls it done, over about a third of a second each.
      const start = at - line[2].split(" ").length * 300;
      save(transcript.hear(line[1], line[2], start));
      save(transcript.finish(line[1], line[2], at));
    }
  }
  transcript.end((lines.at(-1)?.[0] ?? 0) * 1_000).forEach(save);
  return Array.from(rows.values());
};

const REQUEST = "Okay, two issues. You should send an agent to the codebase to find the button";

// Each sequence is one that a real call produced, with other words.
describe("LiveVoiceTranscript", () => {
  it.each<readonly [string, ReadonlyArray<Line>, ReadonlyArray<string>]>([
    [
      "joins a request that Codex split at an acknowledgement",
      [
        [10, "user", " Okay, two issues. You should send an agent to the"],
        [10.5, "assistant", " Mm-hmm."],
        [16, "user", " codebase to find the button"],
        [16.1, "handoff", "codebase to find the button", REQUEST],
      ],
      [`request: ${REQUEST}`],
    ],
    [
      "hands over a request once when Codex sends only its last word, twice",
      [
        [10, "user", " Again, I don't know if we have "],
        [11, "handoff", "have", "Again, I don't know if we have"],
        [13, "handoff", "have", "repeat"],
      ],
      ["request: Again, I don't know if we have"],
    ],
    [
      "takes the same words as a new request once they are said again",
      [
        [10, "user", " Run the tests"],
        [10.1, "handoff", "Run the tests", "Run the tests"],
        [60, "user", " Run the tests"],
        [60.1, "handoff", "Run the tests", "Run the tests"],
      ],
      ["request: Run the tests", "request: Run the tests"],
    ],
    [
      "recognizes a request whose words Codex split differently",
      [
        [10, "user", " No, Sk ylark. Why do you not know this"],
        [
          10.4,
          "handoff",
          "No, Skylark. Why do you not know this",
          "No, Sk ylark. Why do you not know this",
        ],
      ],
      ["request: No, Sk ylark. Why do you not know this"],
    ],
    [
      "keeps a reply whole around interruptions, and neither side's noises",
      [
        [10, "assistant", " Yes, end the call and redial. Before that,"],
        [10.7, "user", " Wha"],
        [11.5, "assistant", " two easy checks:"],
        [12, "user", " [sigh"],
        [12.4, "assistant", "—"],
        [14, "assistant", " did the summary play, and did it repeat?"],
      ],
      [
        "assistant: Yes, end the call and redial. Before that, two easy checks: did the summary play, and did it repeat?",
        "user: Wha",
      ],
    ],
    [
      "keeps turns apart once the other side has taken the floor",
      [
        [10, "user", " Just say ready"],
        [11, "assistant", " Ready."],
        [15, "user", " Okay, the latency is fine"],
        [18, "assistant", " Good. Shall we look at the settings next?"],
        [19, "assistant", " They are on the voice page."],
      ],
      [
        "user: Just say ready",
        "assistant: Ready.",
        "user: Okay, the latency is fine",
        "assistant: Good. Shall we look at the settings next?",
        "assistant: They are on the voice page.",
      ],
    ],
    [
      "leaves out an answer read back in other words, but not what comes after",
      [
        [
          5,
          "answer",
          "**The lookup finished.** The account the sandbox uses has the Maple voice saved, and its catalog lists 21 voices with previews.",
        ],
        [
          20,
          "assistant",
          " Yes, the lookup finished. Maple is the voice saved on the account this sandbox uses, and the catalog",
        ],
        [20.5, "user", " Uh"],
        [23, "assistant", " lists 21 voices with previews."],
        [
          40,
          "assistant",
          " Is there anything else you would like to test before we wrap up today?",
        ],
      ],
      [
        "user: Uh",
        "assistant: Is there anything else you would like to test before we wrap up today?",
      ],
    ],
    [
      "never puts an answered request in front of the next one",
      [
        [10, "user", " Show my branch"],
        [11, "assistant", " You are on main."],
        [12, "user", " Run the tests"],
        [12.1, "handoff", "Run the tests", "Run the tests"],
      ],
      ["user: Show my branch", "assistant: You are on main.", "request: Run the tests"],
    ],
    [
      "does not take an old refusal for the request that later reverses it",
      [
        [10, "user", " Do not run the migration"],
        [12, "assistant", " Okay, I will leave it alone."],
        [70, "handoff", "Run the migration", "Run the migration"],
      ],
      [
        "user: Do not run the migration",
        "assistant: Okay, I will leave it alone.",
        "request: Run the migration",
      ],
    ],
    [
      "hands over all of a refusal that Codex clipped",
      [
        [10, "user", " Do not run the migration"],
        [10.5, "handoff", "run the migration", "Do not run the migration"],
      ],
      ["request: Do not run the migration"],
    ],
    [
      "does not take a refusal Codex has not finished for a request that comes long after it",
      [
        [10, "user begins", " Do not run the migration."],
        [15.1, "handoff", "run the migration", "run the migration"],
        [15.5, "user ends", " Do not run the migration."],
      ],
      ["request: run the migration", "user: Do not run the migration."],
    ],
    [
      "does not take a refusal Codex has not finished for the change of mind after a reply",
      [
        [10, "user begins", " Do not run the migration."],
        [12, "assistant", " Okay, I will leave it alone."],
        [14, "handoff", "run the migration", "run the migration"],
        [15, "user ends", " Do not run the migration."],
      ],
      [
        "assistant: Okay, I will leave it alone.",
        "request: run the migration",
        "user: Do not run the migration.",
      ],
    ],
    [
      "never puts an answered request in front of the next one when Codex finishes it late",
      [
        [10, "user begins", " Delete the old branch."],
        [12, "assistant", " It has work that is not merged."],
        [14, "user begins", " Run the tests"],
        [14.2, "handoff", "Run the tests", "Run the tests"],
        [15, "user ends", " Delete the old branch."],
        [16, "user ends", " Run the tests."],
      ],
      [
        "assistant: It has work that is not merged.",
        "user: Delete the old branch.",
        "request: Run the tests",
      ],
    ],
    [
      "keeps a sentence whole when the call talks over it",
      [
        [10, "user begins", " Okay, so I have to click. Can"],
        [10.7, "assistant", " Yes, I hear you."],
        [10.8, "user begins", " you hear me?"],
        [11, "handoff", "Can you hear me?", "Okay, so I have to click. Can you hear me?"],
        [12, "user ends", " Okay, so I have to click. Can you hear me?"],
      ],
      ["assistant: Yes, I hear you.", "request: Okay, so I have to click. Can you hear me?"],
    ],
    [
      "does not repeat two requests that both come before their transcripts",
      [
        [10, "handoff", "Check the logs", "Check the logs"],
        [11, "handoff", "Run the tests", "Run the tests"],
        [12, "user", " Check the logs."],
        [13, "user", " Run the tests."],
        [30, "handoff", "Lint it", "Lint it"],
        [31, "handoff", "Then deploy", "Then deploy"],
        [32, "user", " Lint it. Then deploy to staging."],
      ],
      [
        "request: Check the logs",
        "request: Run the tests",
        "request: Lint it",
        "request: Then deploy",
        "user: to staging.",
      ],
    ],
    [
      "does not take a transcript that comes late for one more request",
      [
        [10, "handoff", "Check the logs", "Check the logs"],
        [11, "user begins", " Check the logs."],
        [11.5, "handoff", "Check the logs", "repeat"],
        [12, "user begins", " And run the tests."],
        [12.5, "handoff", "run the tests", "And run the tests."],
        [13, "user ends", " Check the logs. And run the tests."],
      ],
      ["request: Check the logs", "request: And run the tests."],
    ],
    [
      "does not repeat a request whose transcript comes after it",
      [
        [10, "handoff", "Run the tests", "Run the tests"],
        [12, "user", " Um, run the tests."],
        [20, "user", " Thanks"],
      ],
      ["request: Run the tests", "user: Thanks"],
    ],
    [
      "finds a late transcript that Codex split, but not in a word of its own",
      [
        [10, "handoff", "Run the tests on main", "Run the tests on main"],
        [11, "user", " Run the tests"],
        [12, "user", " on main"],
        [30, "handoff", "Stop the server", "Stop the server"],
        [31, "user", " Stop"],
      ],
      ["request: Run the tests on main", "request: Stop the server", "user: Stop"],
    ],
    [
      "keeps what a late transcript says beyond the request",
      [
        [10, "handoff", "Run the tests", "Run the tests"],
        [12, "user", " Run the tests, then lint"],
        [40, "handoff", "Deploy it", "Deploy it"],
        [41, "user", " Do not deploy it"],
      ],
      ["request: Run the tests", "user: then lint", "request: Deploy it", "user: Do not deploy it"],
    ],
    [
      "keeps the user's own yes, but not the call's",
      [
        [10, "assistant", " Shall I run the tests?"],
        [12, "user", " Uh-huh."],
        [13, "assistant", " Mm-hmm."],
      ],
      ["assistant: Shall I run the tests?", "user: Uh-huh."],
    ],
    [
      "keeps a reply that shares an answer's words but not its outcome",
      [
        [
          5,
          "answer",
          "The build finished. The package deployment succeeded on staging and the smoke tests passed.",
        ],
        [
          20,
          "assistant",
          " The build finished, but the package deployment failed on staging, so the smoke tests never ran.",
        ],
      ],
      [
        "assistant: The build finished, but the package deployment failed on staging, so the smoke tests never ran.",
      ],
    ],
    [
      "keeps the call's own words when no answer says them",
      [
        [5, "answer", "The build passes."],
        [
          8,
          "assistant",
          " Good question, let me separate the voice model from the image handling.",
        ],
      ],
      ["assistant: Good question, let me separate the voice model from the image handling."],
    ],
  ])("%s", (_, lines, rows) => {
    expect(play(lines)).toEqual(rows);
  });

  it("saves only what a request left out when the user kept talking", () => {
    const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", 1));
    transcript.hear("user", " Check the logs and", 0);
    expect(transcript.request("Check the logs and", 500)).toMatchObject({
      text: "Check the logs and",
    });
    transcript.hear("user", " then the database", 800);
    expect(transcript.finish("user", " Check the logs, and then the database", 1_500)?.text).toBe(
      "then the database",
    );
  });

  it("completes a request that Codex made before the transcript had all of it", () => {
    const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", 1));
    transcript.hear("user", " Run the", 0);
    expect(transcript.request("Run the tests", 100)).toMatchObject({ text: "Run the tests" });
    transcript.hear("user", " tests", 200);
    expect(transcript.finish("user", " Run the tests", 1_000)).toBeNull();
  });

  it.each(["Run the tests.", "Run the test.", "Run the checks."])(
    "keeps what the user went on to say before Codex finished with %j",
    (final) => {
      const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", 1));
      transcript.hear("user", " Run the tests do not deploy", 0);
      expect(transcript.finish("user", final, 1_000)?.text).toBe(final);
      // The user hangs up before Codex finishes the rest.
      expect(transcript.end(2_000).map(({ text }) => text)).toEqual([`${final} do not deploy`]);
    },
  );

  // Each Stop is one more pause, as in a call.
  const paused = () => {
    let [said, pauses] = [0, 0];
    const transcript = new LiveVoiceTranscript(
      () => liveVoiceMessageId("call", (said += 1)),
      () => pauses,
    );
    return {
      transcript,
      hear: (text: string, at: number) => transcript.hear("user", text, at),
      finish: (text: string, at: number) => transcript.finish("user", text, at),
      stop: (at: number) => {
        transcript.hear("user", "Stop", at - 200);
        transcript.finish("user", "Stop", at);
        pauses += 1;
      },
    };
  };

  it.each([
    ["a finished Stop", true],
    ["a Stop that is still being said", false],
  ])("knows that a clipped request was made before %s", (_, finished) => {
    const { transcript, hear, finish, stop } = paused();
    hear("Could you run the tests", 1_000);
    const row = finish("Could you run the tests", 1_500);
    if (finished) stop(2_200);
    else hear("Stop", 2_000);
    expect(transcript.request("Run the tests", 2_500)).toEqual({
      type: "request",
      messageId: row?.messageId,
      text: "Could you run the tests",
      heardIn: 0,
    });
    // An open Stop is newer than that request, so it must still count.
    if (!finished) finish("Stop", 2_600);
    expect(transcript.finishedLate).toBe(false);
  });

  it("does not take a clipped request for one the user has moved on from", () => {
    const { transcript, hear, finish, stop } = paused();
    hear("Could you run the tests", 1_000);
    finish("Could you run the tests", 1_500);
    stop(2_200);
    hear("Show my branch", 2_500);
    finish("Show my branch", 2_800);
    expect(transcript.request("Run the tests", 3_000)).toMatchObject({
      messageId: null,
      heardIn: 1,
    });
  });

  it.each([
    [" ", false],
    ["... ", false],
    ["Please", true],
  ])("tells by words before a request whether a Stop is late, given %j", (before, late) => {
    const { transcript, hear, finish, stop } = paused();
    stop(1_000);
    hear(before, 1_500);
    expect(transcript.request("What passed?", 1_600)).toMatchObject({ heardIn: 1 });
    hear(late ? " no" : "Please no", 2_000);
    finish(`${late ? "" : before}Please no`, 2_300);
    expect(transcript.finishedLate).toBe(late);
  });

  it("starts the next turn with words that came before Codex finished this one", () => {
    let said = 0;
    const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", (said += 1)));
    transcript.hear("assistant", " All done. Next", 0);
    expect(transcript.finish("assistant", " All done.", 1_000)?.text).toBe("All done.");
    transcript.hear("assistant", " up is lint.", 2_000);
    expect(transcript.end(3_000).map(({ text }) => text)).toEqual(["Next up is lint."]);
  });
});
