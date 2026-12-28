import { describe, expect, it } from "@effect/vitest";
import { liveVoiceMessageId } from "@t3tools/contracts/liveVoice";

import { LiveVoiceTranscript, type LiveVoiceRow } from "./liveVoiceTranscript.ts";

type Line =
  | readonly [seconds: number, role: "user" | "assistant", text: string]
  /** Someone's words, and later the transcript that Codex finishes them with. */
  | readonly [
      seconds: number,
      "user begins" | "user ends" | "assistant begins" | "assistant ends",
      text: string,
    ]
  /** What Codex asks for, and what the thread should be asked instead. */
  | readonly [seconds: number, "handoff", input: string, request: string | "repeat" | "noise"]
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
      expect(request.type === "request" ? request.text : request.type).toBe(line[3]);
      if (request.type === "request")
        rows.set(request.messageId ?? `handoff at ${at}`, `request: ${request.text}`);
    } else if (line[1] === "user begins" || line[1] === "assistant begins")
      save(transcript.hear(line[1] === "user begins" ? "user" : "assistant", line[2], at));
    else if (line[1] === "user ends" || line[1] === "assistant ends")
      save(transcript.finish(line[1] === "user ends" ? "user" : "assistant", line[2], at));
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

const at = (time: string) => {
  const [hours = 0, minutes = 0, seconds = 0] = time.split(":").map(Number);
  return hours * 3_600 + minutes * 60 + seconds;
};
const REDRAW =
  "Okay, that's much cleaner. Okay. I want to see editing this and moving things around very quickly";
const SHARED = "Okay, and do we have a shared type for like the core shared, uh, fields";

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
    // From here on, the user's words and what Codex handed over are from one recorded call.
    [
      "asks only for what a request adds to the one before it",
      [
        [at("9:26:10.5"), "user begins", ` ${REDRAW}`],
        [at("9:26:11.123"), "handoff", REDRAW, REDRAW],
        [at("9:26:14.2"), "user begins", " .I want to see how quickly things can move"],
        [
          at("9:26:14.621"),
          "handoff",
          `${REDRAW} .I want to see how quickly things can move`,
          "I want to see how quickly things can move",
        ],
        [at("9:26:15.266"), "user ends", ` ${REDRAW} .I want to see how quickly things can move`],
      ],
      [`request: ${REDRAW}`, "request: I want to see how quickly things can move"],
    ],
    [
      "asks only for what is new each time a request grows",
      [
        [at("9:59:45.5"), "user begins", ` ${SHARED}`],
        [at("9:59:46.054"), "handoff", SHARED, SHARED],
        [at("9:59:50.2"), "user begins", " somewhere in the code base"],
        [
          at("9:59:50.66"),
          "handoff",
          `${SHARED} somewhere in the code base`,
          "somewhere in the code base",
        ],
        [at("9:59:52"), "handoff", `${SHARED} somewhere in the code base`, "repeat"],
        [at("9:59:57.57"), "user ends", ` ${SHARED} somewhere in the code base`],
      ],
      [`request: ${SHARED}`, "request: somewhere in the code base"],
    ],
    [
      "hands over what the user has just asked in place of a click",
      [
        [at("9:55:47.483"), "user", " Uh"],
        [at("9:55:52"), "user", " Pull that up"],
        [at("9:55:56"), "assistant", " The two mappings differ in where they keep the names."],
        [at("9:56:05"), "user", " Pull that up the pane"],
        [at("9:56:09"), "assistant", " One keeps them in the lake."],
        [at("9:56:18.5"), "user begins", " [click"],
        [at("9:56:18.905"), "handoff", "[click", "Pull that up the pane"],
        [at("9:56:24.151"), "user ends", " [click"],
      ],
      [
        "user: Uh Pull that up",
        "assistant: The two mappings differ in where they keep the names.",
        "request: Pull that up the pane",
        "assistant: One keeps them in the lake.",
      ],
    ],
    [
      "hands over nothing for a click that follows no request",
      [
        [10, "user", " Pull that up"],
        [10.1, "handoff", "Pull that up", "Pull that up"],
        [21, "user", " Uh"],
        [22, "handoff", "[click", "noise"],
        [60, "user", " Check the logs"],
        [85, "handoff", "[grunt", "noise"],
      ],
      ["request: Pull that up", "user: Uh", "user: Check the logs"],
    ],
    [
      "never joins two answers across a request, also when the first one breaks off",
      [
        [
          at("9:54:55"),
          "assistant begins",
          " Yes. Lake name maps headers. For example, local timestamp becomes available",
        ],
        [
          at("9:55:02.683"),
          "assistant ends",
          " Yes. Lake name maps headers. For example, local timestamp becomes available",
        ],
        [at("9:55:03"), "assistant begins", " nanoseconds, and amount becomes quantity. It"],
        [
          at("9:55:06"),
          "user begins",
          " So can you pull up how we do this for like Datab ento, for example",
        ],
        [
          at("9:55:07.181"),
          "user ends",
          " So can you pull up how we do this for like Datab ento, for example",
        ],
        [
          at("9:55:07.901"),
          "handoff",
          "So can you pull up how we do this for like Databento, for example",
          "So can you pull up how we do this for like Datab ento, for example",
        ],
        [at("9:55:09"), "assistant begins", "\n\n"],
        [at("9:55:09.101"), "assistant ends", " nanoseconds, and amount becomes quantity. It\n\n"],
        [at("9:55:10"), "assistant begins", " I’ll pull up the Databento path"],
        [
          at("9:55:27.482"),
          "assistant ends",
          " I’ll pull up the Databento path and compare its normalization with Tardis.",
        ],
      ],
      [
        "assistant: Yes. Lake name maps headers. For example, local timestamp becomes available nanoseconds, and amount becomes quantity. It",
        "request: So can you pull up how we do this for like Datab ento, for example",
        "assistant: I’ll pull up the Databento path and compare its normalization with Tardis.",
      ],
    ],
    [
      "keeps a request whole when Codex names its end once more after the answer",
      [
        [at("10:01:05.8"), "user begins", " Switch threads"],
        [at("10:01:06.013"), "user ends", " Switch threads"],
        [at("10:01:08.257"), "handoff", "threads", "Switch threads"],
        [at("10:01:17.841"), "handoff", "threads", "repeat"],
      ],
      ["request: Switch threads"],
    ],
    [
      "asks for what follows a request that was only punctuation",
      [
        [0.1, "user", " Run the build"],
        [0.101, "handoff", "...", "Run the build"],
        [0.2, "handoff", "Explain this", "Explain this"],
      ],
      ["request: Run the build", "request: Explain this"],
    ],
    [
      "never takes a click for something older than the last request",
      [
        [10, "user", " Delete the branch."],
        [11, "handoff", "Delete that branch", "Delete that branch"],
        [13, "handoff", "[click", "noise"],
      ],
      ["user: Delete the branch.", "request: Delete that branch"],
    ],
    [
      "never takes a click for what the user has taken back",
      [
        [10, "user", " Run the build"],
        [12, "assistant", " Shall I use the release profile?"],
        [14, "user", " Never mind."],
        [15, "handoff", "[click", "noise"],
        [30, "user", " Run the build"],
        [31, "user", " no, forget it"],
        [32, "handoff", "[click", "noise"],
        [50, "user", " Run the build, actually never mind"],
        [51, "handoff", "...", "noise"],
        [70, "user", " Don't stop the build"],
        [71, "handoff", "[click", "Don't stop the build"],
      ],
      [
        "user: Run the build",
        "assistant: Shall I use the release profile?",
        "user: Never mind.",
        "user: Run the build no, forget it",
        "user: Run the build, actually never mind",
        "request: Don't stop the build",
      ],
    ],
    [
      "never takes a click for older words that Codex has not finished, or finishes later",
      [
        [10, "user begins", " Delete the branch."],
        [11, "handoff", "Delete that branch", "Delete that branch"],
        [11.5, "handoff", "[click", "noise"],
        [12, "user begins", " [click"],
        [12.5, "handoff", "[click", "noise"],
        [13, "user ends", " Delete the branch. [click"],
        [13.5, "handoff", "[click", "noise"],
      ],
      ["request: Delete that branch", "user: Delete the branch. [click"],
    ],
    [
      "never takes a click for a sentence that began before the last request",
      [
        [10, "user", " Check the logs"],
        [11, "assistant", " They are long. Which part?"],
        [13, "user", " Delete the branch"],
        [13.5, "handoff", "Check the logs", "Check the logs"],
        [15, "user begins", " and the tag"],
        [15.5, "handoff", "[click", "noise"],
        [16, "user ends", " and the tag"],
        [16.5, "handoff", "[click", "noise"],
      ],
      [
        "request: Check the logs",
        "assistant: They are long. Which part?",
        "user: Delete the branch and the tag",
      ],
    ],
    [
      "takes each click for what was said since the one before it",
      [
        [10, "user", " Pull up the logs"],
        [11, "handoff", "[click", "Pull up the logs"],
        [12, "handoff", "[click", "noise"],
        [14, "user", " Run the build"],
        [15, "handoff", "[click", "Run the build"],
        [17, "user begins", " Show the diff"],
        [18, "handoff", "[click", "Show the diff"],
        [19, "user ends", " Show the diff"],
        [20, "handoff", "[click", "noise"],
        [21, "handoff", "click the first tab", "click the first tab"],
      ],
      [
        "request: Pull up the logs",
        "request: Run the build",
        "request: Show the diff",
        "request: click the first tab",
      ],
    ],
    [
      "takes the same words as a new request when they are said again at once",
      [
        [10, "user", " Run tests"],
        [10.1, "handoff", "Run tests", "Run tests"],
        [11, "user", " Run tests"],
        [11.1, "handoff", "Run tests", "Run tests"],
        [12, "handoff", "Run tests", "repeat"],
      ],
      ["request: Run tests", "request: Run tests"],
    ],
    [
      "does not cut a name in two for beginning like the last request",
      [
        [10, "handoff", "Run tests", "Run tests"],
        [12, "handoff", "Run tests.ts", "Run tests.ts"],
        [14, "handoff", "Run tests.ts, then lint", "then lint"],
      ],
      ["request: Run tests", "request: Run tests.ts", "request: then lint"],
    ],
    [
      "keeps an answer apart when the request for it is handed over only during or after it",
      [
        [10, "assistant", " The table has nine rows. It"],
        [11, "assistant begins", " also"],
        [11.2, "user begins", " Open lib"],
        [11.4, "assistant ends", " also"],
        [11.6, "user ends", " Open lib"],
        [12, "assistant", " I’ll open the library."],
        [12.5, "handoff", "Open lib", "Open lib"],
        [14, "assistant begins", " Then"],
        [14.2, "assistant ends", " Then"],
        [15, "assistant begins", " Here are the logs."],
        [15.5, "handoff", "Show logs", "Show logs"],
        [16, "assistant ends", " Here are the logs."],
      ],
      [
        "assistant: The table has nine rows. It also",
        "request: Open lib",
        "assistant: I’ll open the library.",
        "assistant: Then",
        "request: Show logs",
        "assistant: Here are the logs.",
      ],
    ],
  ])("%s", (_, lines, rows) => {
    expect(play(lines)).toEqual(rows);
  });

  it("orders a request and an answer by which came first, also when the clock steps back", () => {
    let said = 0;
    const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", (said += 1)));
    transcript.finish("assistant", " The build ran. It", 5_000);
    expect(transcript.request("Open lib", 4_000)).toMatchObject({ text: "Open lib" });
    expect(transcript.finish("assistant", " Opening the library.", 4_500)?.text).toBe(
      "Opening the library.",
    );
  });

  it("knows a request again after a move, but asks the new thread for all of a longer one", () => {
    const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", 1));
    transcript.request("switch back", 1_000);
    const { next } = transcript.leave(1_100);
    expect(next.request("switch back", 1_500)).toEqual({ type: "repeat" });
    expect(next.request("switch back to stage verification V8", 3_000)).toMatchObject({
      text: "switch back to stage verification V8",
    });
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

  it("starts the next turn with words that came before Codex finished this one", () => {
    let said = 0;
    const transcript = new LiveVoiceTranscript(() => liveVoiceMessageId("call", (said += 1)));
    transcript.hear("assistant", " All done. Next", 0);
    expect(transcript.finish("assistant", " All done.", 1_000)?.text).toBe("All done.");
    transcript.hear("assistant", " up is lint.", 2_000);
    expect(transcript.end(3_000).map(({ text }) => text)).toEqual(["Next up is lint."]);
  });
});
