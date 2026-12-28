import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as StageService from "../stage/StageService.ts";
import * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";

const threadId = ThreadId.make("thread-decisions");
const KEY = "sk-saved-key";
const vaultKey = { provider: SecretProviderId.make("work"), reference: "op://Work/OpenAI/key" };

interface Question {
  readonly type: string;
  readonly name: string;
  readonly choices?: ReadonlyArray<{ readonly value: string; readonly description: string }>;
}
interface SentBody {
  readonly model: string;
  readonly input: string;
  readonly questions: ReadonlyArray<Question>;
}

/** The answers as OpenAI documents them. */
const answers = (choice: string, confidence: number, agentProbability: number) => ({
  model: "gpt-6-luna",
  answers: [
    {
      type: "choice",
      name: "viewport_action",
      choice,
      confidence,
      probabilities: [{ value: choice, probability: confidence }],
    },
    { type: "predicate", name: "needs_coding_agent", probability: agentProbability },
  ],
  usage: { input_tokens: 42, output_tokens: 0, total_tokens: 42 },
});

const makeHarness = Effect.fnUntraced(function* (options: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const sent: Array<HttpClientRequest.HttpClientRequest> = [];
  const logged: Array<string> = [];
  const upstream = {
    reply: (): Effect.Effect<Response> => Effect.succeed(Response.json(answers("none", 1, 1))),
  };
  /** What the vault answers. It is asked again only for what it has not answered yet. */
  const vault = { reads: 0, read: Effect.succeed<string | undefined>("sk-vault-key") };
  let held: string | undefined;
  const context = yield* Layer.build(
    LiveVoiceDecisions.layer.pipe(
      Layer.provide(CloudSpeech.layer),
      Layer.provideMerge(StageService.layer),
      Layer.provideMerge(makePersistenceLayers().layerAll),
      Layer.provide(
        ServerSettings.layerTest(
          options.settings ?? {
            liveVoiceDecisionsEnabled: true,
            cloudSpeechCredentials: { openai: KEY },
          },
        ).pipe(Layer.orDie),
      ),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            sent.push(request);
            return Effect.map(Effect.suspend(upstream.reply), (response) =>
              HttpClientResponse.fromWeb(request, response),
            );
          }),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            read: (_references, options) =>
              Effect.suspend(() => {
                if (held !== undefined && options?.fresh !== true) return Effect.succeed([held]);
                vault.reads += 1;
                return Effect.map(vault.read, (value) => [(held = value)]);
              }),
            label: () => Effect.succeed("Work"),
            invalidate: () =>
              Effect.sync(() => {
                held = undefined;
              }),
          }),
        ),
      ),
      Layer.provide(NodeServices.layer),
    ),
  );
  return yield* Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [
        threadCreatedEvent(
          "decisions-thread",
          makeThread(threadId, DateTime.makeUnsafe(0), { worktreePath: "/work/tree" }),
        ),
      ],
    });
    const decisions = yield* LiveVoiceDecisions.LiveVoiceDecisions;
    return {
      stage: yield* StageService.StageService,
      sent,
      upstream,
      vault,
      logged,
      decide: (request: string) =>
        decisions
          .decide(threadId, request)
          .pipe(
            Effect.provide(
              Logger.layer([
                Logger.make(({ message }) => void logged.push(JSON.stringify(message))),
              ]),
            ),
          ),
      body: () => {
        const last = sent.at(-1)?.body;
        if (last?._tag !== "Uint8Array") throw new Error("Nothing was sent to OpenAI.");
        return JSON.parse(new TextDecoder().decode(last.body)) as SentBody;
      },
      bearer: () => sent.at(-1)?.headers.authorization,
    };
  }).pipe(Effect.provide(context));
});

it.effect("a request that only moves the Stage needs no agent", () =>
  Effect.gen(function* () {
    const { stage, sent, upstream, decide, body, bearer, logged } = yield* makeHarness({});
    yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    yield* stage.show(threadId, { kind: "diff", pane: "new" });
    upstream.reply = () =>
      Effect.succeed(Response.json(answers("focus_item:file:src/a.ts", 0.9, 0.24)));
    const { decision, details } = yield* decide("Go back to a dot t s");
    expect(details).toMatchObject({
      selectedAction: "focus_item",
      actionConfidence: 0.9,
      needsAgentProbability: 0.24,
    });
    expect(decision).toMatchObject({ needsAgent: false, confirmation: "Showing a.ts." });
    // Deciding alone moves nothing.
    expect((yield* stage.get(threadId)).activePane).toBe(2);
    expect(decision?.kind).toBe("stage");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* decision.apply;
    expect((yield* stage.get(threadId)).activePane).toBe(1);

    expect(sent).toHaveLength(1);
    expect([sent[0]!.method, sent[0]!.url, bearer()]).toEqual([
      "POST",
      "https://api.openai.com/v1/decisions",
      `Bearer ${KEY}`,
    ]);
    const { model, input, questions } = body();
    expect(model).toBe("gpt-6-luna");
    expect(input).toContain("Pane 2 (focused): the diff");
    expect(input).toContain('The user said: "Go back to a dot t s"');
    expect(questions.map(({ type, name }) => [type, name])).toEqual([
      ["choice", "viewport_action"],
      ["predicate", "needs_coding_agent"],
    ]);
    expect(questions[0]?.choices?.map(({ value }) => value)).toEqual([
      "none",
      "layout_stage",
      "layout_split",
      "layout_chat",
      "sidebar_show",
      "sidebar_hide",
      "layout_one_row",
      "layout_two_rows",
      "layout_three_rows",
      "layout_four_rows",
      "equalize_panes",
      "open_diff",
      "close_active_pane",
      "close_all_panes",
      "focus_pane_1",
      "focus_pane_2",
      "focus_item:file:src/a.ts",
      "focus_item:diff",
      "pause",
      "switch_thread",
    ]);
    expect(logged.join()).not.toContain(KEY);
  }).pipe(Effect.scoped),
);

it.effect("routes exact commands without a Decisions request or key", () =>
  Effect.gen(function* () {
    const { stage, decide, sent } = yield* makeHarness({ settings: {} });
    yield* stage.show(threadId, {
      kind: "file",
      path: "src/a.ts",
      foldedRanges: [{ startLine: 2, endLine: 10 }],
    });
    for (const command of [
      "Hide Sidebar!",
      "open sidebar",
      "2 rows",
      "clear folds",
      "full screen stage",
      "show chat",
      "close stage",
    ]) {
      const { decision, details } = yield* decide(command);
      expect(details).toMatchObject({ decisionsEnabled: false, skipReason: "exact_match" });
      if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
      yield* decision.apply;
      if (command === "Hide Sidebar!" || command === "open sidebar") {
        const snapshot = yield* stage.get(threadId);
        expect(snapshot.sidebarRequest).toMatchObject({
          visible: command === "open sidebar",
          revision: snapshot.revision,
        });
      }
      if (command === "2 rows") expect((yield* stage.get(threadId)).rows).toBe(2);
      if (command === "clear folds")
        expect((yield* stage.get(threadId)).panes[0]?.items[0]).not.toHaveProperty("foldedRanges");
      if (command === "full screen stage")
        expect((yield* stage.get(threadId)).layout).toBe("stage");
      if (command === "show chat") expect((yield* stage.get(threadId)).layout).toBe("split");
      if (command === "close stage") expect((yield* stage.get(threadId)).layout).toBe("chat");
    }
    expect((yield* decide("Stop, please.")).decision).toMatchObject({
      kind: "pause",
      needsAgent: false,
    });
    expect((yield* decide("don't stop the loop")).decision).toBeNull();
    expect(sent).toHaveLength(0);
  }).pipe(Effect.scoped),
);

it.effect("only balances multiple Stage panes and keeps their contents and scale", () =>
  Effect.gen(function* () {
    const { stage, decide, sent } = yield* makeHarness({ settings: {} });
    yield* stage.show(threadId, {
      kind: "diagram",
      title: "Flow",
      source: "flowchart LR\n A --> B",
    });
    expect(yield* decide("balance panes")).toMatchObject({
      details: { selectedAction: "equalize_panes", skipReason: "action_unavailable" },
      decision: null,
    });
    for (const path of ["a.ts", "b.ts", "c.ts"]) {
      yield* stage.show(threadId, { kind: "file", path, pane: "new" });
    }
    for (const command of [
      "Balance panes",
      "equalize panes",
      "equal width panes",
      "Rebalance them to be all equal width.",
    ]) {
      const before = yield* stage.setLayout(threadId, {
        rows: 2,
        columnRatios: [6, 4],
        rowRatios: [7, 3],
        scale: 1.5,
      });
      const { decision, details } = yield* decide(command);
      expect(details).toMatchObject({
        selectedAction: "equalize_panes",
        skipReason: "exact_match",
      });
      if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
      expect(decision.needsAgent).toBe(false);
      expect(yield* decision.apply).toBe(before.revision + 1);
      expect(yield* stage.get(threadId)).toMatchObject({
        columnRatios: [0.5, 0.5],
        rowRatios: [0.5, 0.5],
        scale: 1.5,
        panes: before.panes,
      });
    }
    for (const [command, rows] of [
      ["three rows", 3],
      ["4 rows", 4],
    ] as const) {
      const { decision } = yield* decide(command);
      if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
      yield* decision.apply;
      expect((yield* stage.get(threadId)).rows).toBe(rows);
    }
    expect((yield* decide("balance panes and run the tests")).decision).toBeNull();
    expect(sent).toHaveLength(0);
  }).pipe(Effect.scoped),
);

it.effect.each([
  ["layout_stage", { layout: "stage" }],
  ["layout_chat", { layout: "chat" }],
  ["open_diff", { layout: "split", panes: [{ activeItemId: "diff" }] }],
  ["close_active_pane", { layout: "chat", panes: [] }],
  ["close_all_panes", { layout: "chat", panes: [] }],
  ["focus_pane_1", { activePane: 1 }],
] as const)("moves the Stage for %s, also when the agent has more to do", ([choice, expected]) =>
  Effect.gen(function* () {
    const { stage, upstream, decide } = yield* makeHarness({});
    yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    upstream.reply = () => Effect.succeed(Response.json(answers(choice, 0.7, 0.25)));
    const { decision } = yield* decide("Do that and run the tests");
    expect(decision?.needsAgent).toBe(true);
    expect(decision?.kind).toBe("stage");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* decision.apply;
    expect(yield* stage.get(threadId)).toMatchObject(expected);
  }).pipe(Effect.scoped),
);

it.effect("an empty Stage never covers the chat, so the agent finds something to show", () =>
  Effect.gen(function* () {
    const { stage, upstream, decide, body } = yield* makeHarness({});
    for (const choice of ["layout_stage", "layout_split", "close_active_pane", "close_all_panes"]) {
      upstream.reply = () => Effect.succeed(Response.json(answers(choice, 1, 0)));
      const { decision } = yield* decide("Maximize the code");
      if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
      expect((yield* Effect.flip(decision.apply))._tag, choice).toBe("StageTargetError");
    }
    expect(body().input).toContain("Nothing is open on the stage.");
    expect((yield* stage.get(threadId)).revision).toBe(0);
    upstream.reply = () => Effect.succeed(Response.json(answers("open_diff", 1, 0)));
    const { decision } = yield* decide("Show me the diff");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* decision.apply;
  }).pipe(Effect.scoped),
);

it.effect("offers at most eight open items, the one in view last", () =>
  Effect.gen(function* () {
    const { stage, decide, body } = yield* makeHarness({});
    yield* Effect.forEach(Array.from({ length: 11 }), (_, index) =>
      stage.show(threadId, {
        kind: "file",
        path: `${index}.ts`,
        pane: index === 0 ? "active" : index === 6 ? "new" : undefined,
      }),
    );
    yield* decide("Anything");
    const items = () =>
      body()
        .questions[0]!.choices!.map(({ value }) => value)
        .filter((value) => value.startsWith("focus_item:"));
    expect(items()).toEqual(Array.from({ length: 8 }, (_, index) => `focus_item:file:${index}.ts`));
    yield* stage.close(threadId, { paneIndex: 1 });
    yield* decide("Anything");
    expect(items().at(-1)).toBe("focus_item:file:10.ts");
    expect(items()).toHaveLength(5);
  }).pipe(Effect.scoped),
);

const refusal = { type: "refusal", name: "needs_coding_agent" };
it.effect.each<readonly [string, () => Response | null]>([
  ["is unsure", () => Response.json(answers("layout_stage", 0.69, 0))],
  ["sees no change to the Stage", () => Response.json(answers("none", 0.99, 0))],
  ["names something that is not open", () => Response.json(answers("focus_pane_3", 0.99, 0))],
  ["fails", () => new Response("secret upstream text", { status: 500 })],
  ["limits the rate", () => new Response(null, { status: 429 })],
  ["answers with no JSON", () => new Response("<html>")],
  ["answers with other JSON", () => Response.json({ answers: "none" })],
  [
    "leaves out how sure it is",
    () =>
      Response.json({
        answers: [
          { type: "choice", name: "viewport_action", choice: "layout_stage" },
          answers("none", 1, 0).answers[1],
        ],
      }),
  ],
  [
    "answers one question twice",
    () =>
      Response.json({
        answers: [...answers("layout_stage", 1, 0).answers, answers("none", 1, 1).answers[1]],
      }),
  ],
  [
    "refuses one question",
    () => Response.json({ answers: [answers("layout_stage", 1, 0).answers[0], refusal] }),
  ],
  ["takes longer than a call can wait", () => null],
])("leaves the request to the agent when OpenAI %s", ([, reply]) =>
  Effect.gen(function* () {
    const { stage, sent, upstream, decide, logged } = yield* makeHarness({});
    const { revision } = yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    upstream.reply = () => {
      const response = reply();
      return response === null ? Effect.never : Effect.succeed(response);
    };
    const deciding = yield* decide("Private request").pipe(Effect.forkScoped);
    yield* TestClock.adjust("1500 millis");
    const { decision, details } = yield* Fiber.join(deciding);
    expect(decision).toBeNull();
    expect(details.skipReason).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect((yield* stage.get(threadId)).revision).toBe(revision);
    for (const secret of [KEY, "Private request", "secret upstream text"])
      expect(JSON.stringify({ logged, details })).not.toContain(secret);
  }).pipe(Effect.scoped),
);

it.effect.each([
  ["the setting is off", { cloudSpeechCredentials: { openai: KEY } }],
  ["no OpenAI key is saved", { liveVoiceDecisionsEnabled: true }],
  [
    "only another provider's key is saved",
    { liveVoiceDecisionsEnabled: true, cloudSpeechCredentials: { xai: KEY } },
  ],
] as const)("asks OpenAI nothing while %s", ([, settings]) =>
  Effect.gen(function* () {
    const { sent, vault, decide } = yield* makeHarness({ settings });
    const { decision, details } = yield* decide("Maximize the code");
    expect(decision).toBeNull();
    expect(details).toMatchObject({
      decisionsStatus: "liveVoiceDecisionsEnabled" in settings ? "skipped" : "disabled",
      skipReason: "liveVoiceDecisionsEnabled" in settings ? "no_api_key" : "disabled",
      decisionsLatencyMs: null,
    });
    expect(sent).toEqual([]);
    expect(vault.reads).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("reads a key from its vault for each request, so a rotated one works at once", () =>
  Effect.gen(function* () {
    const { sent, vault, decide, bearer } = yield* makeHarness({
      settings: { liveVoiceDecisionsEnabled: true, cloudSpeechCredentials: { openai: vaultKey } },
    });
    yield* decide("Maximize the code");
    expect(bearer()).toBe("Bearer sk-vault-key");
    vault.read = Effect.succeed("sk-rotated-key");
    yield* decide("Maximize the code");
    expect(bearer()).toBe("Bearer sk-rotated-key");
    expect(vault.reads).toBe(2);

    // A locked vault takes longer than a call can wait.
    vault.read = Effect.never;
    const deciding = yield* decide("Maximize the code").pipe(Effect.forkScoped);
    yield* TestClock.adjust("1500 millis");
    expect((yield* Fiber.join(deciding)).details).toMatchObject({
      decisionsStatus: "timeout",
      decisionsLatencyMs: 1500,
      skipReason: "timeout",
    });
    expect(sent).toHaveLength(2);
  }).pipe(Effect.scoped),
);

it.effect("does nothing once the Stage has changed since the user spoke", () =>
  Effect.gen(function* () {
    const { stage, upstream, decide } = yield* makeHarness({});
    yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    yield* stage.show(threadId, { kind: "diff", pane: "new" });
    for (const choice of [
      "layout_stage",
      "layout_chat",
      "open_diff",
      "close_active_pane",
      "close_all_panes",
      "focus_pane_1",
      "focus_item:diff",
    ]) {
      upstream.reply = () => Effect.succeed(Response.json(answers(choice, 1, 0)));
      const { decision } = yield* decide("Close that one");
      // The agent opens a file while OpenAI decides, so another pane has the focus now.
      const after = yield* stage.show(threadId, { kind: "file", path: "src/b.ts", pane: 1 });
      if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
      expect((yield* Effect.flip(decision.apply))._tag, choice).toBe("StageChangedError");
      expect(yield* stage.get(threadId), choice).toEqual(after);
    }
  }).pipe(Effect.scoped),
);

it.effect("stops reading an answer that is too long, whatever length it claims", () =>
  Effect.gen(function* () {
    const { upstream, decide } = yield* makeHarness({});
    let read = 0;
    let cancelled = false;
    upstream.reply = () =>
      Effect.sync(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull: (controller) => {
                read += 1;
                controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
              },
              cancel: () => {
                cancelled = true;
              },
            }),
            { headers: { "content-length": "2" } },
          ),
      );
    const { decision, details } = yield* decide("Maximize the code");
    expect(decision).toBeNull();
    expect(details).toMatchObject({ decisionsStatus: "error", skipReason: "answer" });
    expect(cancelled).toBe(true);
    expect(read).toBeLessThan(10);
  }).pipe(Effect.scoped),
);
