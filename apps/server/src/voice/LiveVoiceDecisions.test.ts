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
  readonly instructions: string;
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
    yield* stage.show(threadId, { kind: "file", path: "src/b.ts" });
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
      "layout_split_half",
      "layout_chat",
      "close_active_pane",
      "close_all_panes",
      "sidebar_show",
      "sidebar_hide",
      "layout_two_rows",
      "split_stage_pane",
      "focus_pane_1",
      "focus_item:file:src/a.ts",
      "switch_thread",
      "switch_model",
    ]);
    expect(logged.join()).not.toContain(KEY);
  }).pipe(Effect.scoped),
);

it.effect("never offers what is already so", () =>
  Effect.gen(function* () {
    const { stage, decide, body } = yield* makeHarness({});
    const offered = Effect.fnUntraced(function* () {
      yield* decide("Do something");
      return body().questions[0]!.choices!.map(({ value }) => value);
    });
    const absent = (values: ReadonlyArray<string>, choices: ReadonlyArray<string>) =>
      expect(values.filter((value) => choices.includes(value))).toEqual([]);
    // The recorded failure: "switch back" became a layout that an empty Stage already had.
    absent(["layout_chat", "layout_split_half", "split_stage_pane"], yield* offered());
    yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    yield* stage.setLayout(threadId, { chatWidthPct: 50, sidebarVisible: false });
    absent(["layout_split", "layout_split_half", "sidebar_hide"], yield* offered());
    yield* stage.setLayout(threadId, { layout: "stage", rows: 2, sidebarVisible: true });
    absent(["layout_stage", "layout_two_rows", "sidebar_show"], yield* offered());
    yield* stage.setLayout(threadId, { layout: "chat" });
    absent(["layout_chat", "stage_scale_up", "stage_scroll_down"], yield* offered());
  }).pipe(Effect.scoped),
);

it.effect("offers one diagram's actions by what each would change on that screen", () =>
  Effect.gen(function* () {
    const { stage, decide, upstream, body } = yield* makeHarness({});
    const report = Effect.fnUntraced(function* (sheet: "none" | "open" | "closed") {
      const { revision } = yield* stage.get(threadId);
      const desktop = { sidebar: { widthPx: 256, widthRatio: 0.2, clamped: false } };
      yield* stage.syncFromClient(threadId, {
        baseRevision: revision,
        window: { sheet, scalesCode: true },
        ...(sheet === "none" ? { sidebarVisible: true, ...desktop } : { sidebarVisible: false }),
      });
    });
    const offered = Effect.fnUntraced(function* () {
      yield* decide("Anything");
      return body()
        .questions[0]!.choices!.map(({ value }) => value)
        .filter((value) => !["none", "switch_thread", "switch_model"].includes(value));
    });
    const act = Effect.fnUntraced(function* (choice: string) {
      upstream.reply = () => Effect.succeed(Response.json(answers(choice, 0.9, 0)));
      const { decision } = yield* decide("Do it");
      if (decision?.kind !== "stage") throw new Error(`${choice} was not offered.`);
      yield* decision.apply;
      return (yield* stage.get(threadId)).layout;
    });
    yield* stage.show(threadId, { kind: "diagram", title: "Flow", source: "flowchart LR\n A-->B" });
    const zoomAndClose = ["close_active_pane", "stage_scale_up", "stage_scale_down"];

    yield* report("none");
    const beside = [
      "layout_split_half",
      "layout_chat",
      ...zoomAndClose,
      "sidebar_hide",
      "open_diff",
    ];
    expect(yield* offered()).toEqual(["layout_stage", ...beside]);
    // Nobody has set a width, and the one that the client has picked is a half already.
    const { revision } = yield* stage.get(threadId);
    yield* stage.syncFromClient(threadId, {
      baseRevision: revision,
      viewport: { viewportWidth: 1_400, chatWidthPct: 50, panes: [] },
    });
    expect(yield* offered()).not.toContain("layout_split_half");
    expect(yield* act("layout_stage")).toBe("stage");
    expect(yield* offered()).toEqual(["layout_split", ...beside]);
    expect(yield* act("layout_chat")).toBe("chat");
    // One way back beside the chat, for what the model has to know is open still.
    expect(yield* offered()).toEqual(["stage_show", "layout_stage", "sidebar_hide", "open_diff"]);
    expect(body().input).toContain(
      "the Stage is minimized (the open items below are ready to show again).\nPane 1: the",
    );
    expect(yield* act("stage_show")).toBe("split");

    // The recorded failure: on a phone, two layouts seemed to show the chat, and one did not.
    for (const layout of ["split", "stage"] as const) {
      yield* stage.setLayout(threadId, { layout });
      yield* report("open");
      expect(yield* offered(), layout).toEqual(["layout_chat", ...zoomAndClose, "open_diff"]);
      expect(body().input).toContain("the Stage covers the chat");
      expect(yield* act("layout_chat"), layout).toBe("chat");
      expect(yield* offered(), layout).toEqual(["stage_show", "open_diff"]);
      expect(yield* act("stage_show"), layout).toBe("split");
    }
    // The Android app can close the sheet for itself alone, and opens it for another layout only.
    yield* report("closed");
    yield* stage.setLayout(threadId, { scale: 1.25 });
    expect(yield* offered()).toEqual(["stage_show", "open_diff"]);
    expect(yield* act("stage_show")).toBe("stage");
    expect(yield* offered()).toContain("layout_chat");
  }).pipe(Effect.scoped),
);

it.effect("closes only the tab in view", () =>
  Effect.gen(function* () {
    const { stage, decide, upstream, body } = yield* makeHarness({});
    upstream.reply = () => Effect.succeed(Response.json(answers("close_tab", 0.9, 0)));
    yield* stage.show(threadId, { kind: "file", path: "a.ts" });
    yield* stage.show(threadId, { kind: "diagram", source: "flowchart LR\n A-->B" });
    const { decision } = yield* decide("Close this");
    expect(body().questions[0]!.choices!.map(({ value }) => value)).not.toContain(
      "close_active_pane",
    );
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* decision.apply;
    expect((yield* stage.get(threadId)).panes).toMatchObject([
      { activeItemId: "file:a.ts", items: [{ path: "a.ts" }] },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("splits off a background tab, with its highlight, into a pane of its own", () =>
  Effect.gen(function* () {
    const { stage, decide, upstream } = yield* makeHarness({});
    upstream.reply = () => Effect.succeed(Response.json(answers("split_stage_pane", 0.9, 0)));
    yield* stage.show(threadId, { kind: "file", path: "a.ts", startLine: 3, label: "Here" });
    const [marked] = (yield* stage.get(threadId)).panes[0]!.items;
    expect((yield* decide("Open another pane")).details.skipReason).toBe("unknown_action");
    yield* stage.show(threadId, { kind: "file", path: "b.ts" });
    const { decision } = yield* decide("Split the screen in two, open up another pane");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* decision.apply;
    expect(yield* stage.get(threadId)).toMatchObject({
      layout: "split",
      activePane: 2,
      panes: [{ activeItemId: "file:b.ts" }, { activeItemId: "file:a.ts", items: [marked] }],
    });
    // Decided on tabs that the agent changes before it is applied.
    yield* stage.show(threadId, { kind: "file", path: "c.ts", pane: 1 });
    const late = yield* decide("And another one");
    const after = yield* stage.close(threadId, { paneIndex: 2 });
    if (late.decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    expect((yield* Effect.flip(late.decision.apply))._tag).toBe("StageChangedError");
    expect(yield* stage.get(threadId)).toEqual(after);
  }).pipe(Effect.scoped),
);

it.effect("zooms and scrolls the focused file from what the user's screen shows", () =>
  Effect.gen(function* () {
    const { stage, decide, upstream, body } = yield* makeHarness({});
    const act = Effect.fnUntraced(function* (choice: string) {
      upstream.reply = () => Effect.succeed(Response.json(answers(choice, 0.9, 0)));
      const { decision } = yield* decide("Do it");
      if (decision?.kind !== "stage") return null;
      yield* decision.apply;
      return yield* stage.get(threadId);
    });
    const measure = Effect.fnUntraced(function* (startLine: number, endLine: number) {
      const { revision } = yield* stage.get(threadId);
      yield* stage.syncFromClient(threadId, {
        baseRevision: revision,
        viewport: {
          viewportWidth: 1_200,
          chatWidthPct: 35,
          panes: [
            {
              paneIndex: 1,
              itemId: "file:a.ts",
              widthPx: 700,
              visibleLines: { startLine, endLine },
            },
          ],
        },
      });
    });
    yield* stage.show(threadId, { kind: "file", path: "a.ts", startLine: 3 });
    // Nothing says yet where the file is scrolled to.
    expect(yield* act("stage_scroll_down")).toBeNull();
    yield* measure(1, 40);
    const down = yield* act("stage_scroll_down");
    expect(down?.panes[0]?.items[0]).toMatchObject({
      highlight: { startLine: 3 },
      reveal: { line: 40, alignment: "top" },
    });
    // It is at the top, so there is nowhere up to go.
    expect(body().questions[0]!.choices!.map(({ value }) => value)).not.toContain(
      "stage_scroll_up",
    );
    yield* measure(40, 80);
    expect((yield* act("stage_scroll_up"))?.panes[0]?.items[0]).toMatchObject({
      reveal: { line: 40, alignment: "bottom" },
    });
    expect((yield* act("stage_scale_up"))?.scale).toBe(1.25);
    // One step out is the normal size, so a reset would be the same.
    expect(yield* act("stage_scale_reset")).toBeNull();
    expect((yield* act("stage_scale_down"))?.scale).toBe(1);
    expect(yield* act("stage_scale_reset")).toBeNull();
    for (const kind of ["file", "diagram"] as const) {
      if (kind === "diagram")
        yield* stage.show(threadId, { kind, source: "flowchart LR\n A --> B" });
      yield* stage.setLayout(threadId, { scale: 2.25 });
      expect(yield* act("stage_scale_up")).toBeNull();
      expect((yield* act("stage_scale_reset"))?.scale).toBe(1);
    }
    // The Android app draws code at a size of its own.
    const { revision } = yield* stage.show(threadId, { kind: "file", path: "a.ts" });
    yield* stage.syncFromClient(threadId, {
      baseRevision: revision,
      window: { sheet: "open", scalesCode: false },
    });
    expect(yield* act("stage_scale_up")).toBeNull();
  }).pipe(Effect.scoped),
);

it.effect("balances several Stage panes and keeps their contents and scale", () =>
  Effect.gen(function* () {
    const { stage, decide, upstream } = yield* makeHarness({});
    upstream.reply = () => Effect.succeed(Response.json(answers("equalize_panes", 0.9, 0)));
    yield* stage.show(threadId, { kind: "file", path: "a.ts" });
    // With one pane there is nothing to balance.
    expect(yield* decide("Can you even those out?")).toMatchObject({
      details: { skipReason: "unknown_action" },
      decision: null,
    });
    for (const path of ["b.ts", "c.ts"])
      yield* stage.show(threadId, { kind: "file", path, pane: "new" });
    const before = yield* stage.setLayout(threadId, {
      rows: 2,
      columnRatios: [6, 4],
      rowRatios: [7, 3],
      scale: 1.5,
    });
    const { decision } = yield* decide("Can you even those out?");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    expect(yield* decision.apply).toBe(before.revision + 1);
    expect(yield* stage.get(threadId)).toMatchObject({
      columnRatios: [0.5, 0.5],
      rowRatios: [0.5, 0.5],
      scale: 1.5,
      panes: before.panes,
    });
  }).pipe(Effect.scoped),
);

it.effect.each([
  ["layout_stage", { layout: "stage" }, 0.5],
  ["layout_chat", { layout: "chat" }, 0.5],
  ["stage_scale_up", { scale: 1.25 }, 0.5],
  ["open_diff", { layout: "split", panes: [{ activeItemId: "diff" }] }, 0.5],
  ["sidebar_hide", { sidebarRequest: { visible: false } }, 0.5],
  ["focus_pane_1", { activePane: 1 }, 0.5, 3],
  ["layout_three_rows", { rows: 3 }, 0.5, 3],
  ["close_active_pane", { layout: "chat", panes: [] }, 0.7],
  ["close_all_panes", { layout: "chat", panes: [] }, 0.7, 3],
] as const)(
  "moves the Stage for %s once OpenAI is sure enough, also when the agent has more to do",
  ([choice, expected, minConfidence, panes = 1]) =>
    Effect.gen(function* () {
      const { stage, upstream, decide } = yield* makeHarness({});
      for (let pane = 1; pane <= panes; pane++)
        yield* stage.show(threadId, { kind: "file", path: `src/${pane}.ts`, pane: "new" });
      const answer = (confidence: number) => {
        upstream.reply = () => Effect.succeed(Response.json(answers(choice, confidence, 0.25)));
        return decide("Do that and run the tests");
      };
      const unsure = yield* answer(minConfidence - 0.01);
      expect(unsure.decision).toBeNull();
      expect(unsure.details.skipReason).toBe("below_threshold");
      const { decision } = yield* answer(minConfidence);
      expect(decision?.needsAgent).toBe(true);
      if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
      yield* decision.apply;
      expect(yield* stage.get(threadId)).toMatchObject(expected);
    }).pipe(Effect.scoped),
);

it.effect(
  "uses the model switch's confidence floor and lists model switches as direct actions",
  () =>
    Effect.gen(function* () {
      const { upstream, decide, body } = yield* makeHarness({});
      upstream.reply = () => Effect.succeed(Response.json(answers("switch_model", 0.69, 0)));
      const unsure = yield* decide("Switch to Opus");
      expect(unsure.decision).toBeNull();
      expect(unsure.details.skipReason).toBe("below_threshold");
      upstream.reply = () => Effect.succeed(Response.json(answers("switch_model", 0.7, 0)));
      expect((yield* decide("Switch to Opus")).decision).toEqual({
        kind: "switch_model",
        needsAgent: false,
      });
      const [action, needsAgent] = body().questions;
      const choice = action?.choices?.find(({ value }) => value === "switch_model");
      expect(Object.keys(choice ?? {})).toEqual(["value", "description"]);
      expect(needsAgent?.instructions).toContain(
        "opening the diff, switching the model, or moving the call to another thread",
      );
    }).pipe(Effect.scoped),
);

it.effect("an empty Stage never covers the chat, so the agent finds something to show", () =>
  Effect.gen(function* () {
    const { stage, upstream, decide, body } = yield* makeHarness({});
    for (const choice of ["layout_stage", "layout_split", "close_active_pane", "close_all_panes"]) {
      upstream.reply = () => Effect.succeed(Response.json(answers(choice, 1, 0)));
      expect((yield* decide("Maximize the code")).decision, choice).toBeNull();
    }
    expect(body().input).toContain("Nothing is open on the stage.");
    expect((yield* stage.get(threadId)).revision).toBe(0);
    upstream.reply = () => Effect.succeed(Response.json(answers("open_diff", 1, 0)));
    const { decision } = yield* decide("Show me the diff");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* decision.apply;
  }).pipe(Effect.scoped),
);

it.effect("offers at most eight tabs, and never the one in view", () =>
  Effect.gen(function* () {
    const { stage, decide, body } = yield* makeHarness({});
    yield* Effect.forEach(Array.from({ length: 11 }), (_, index) =>
      stage.show(threadId, {
        kind: "file",
        path: `${index}.ts`,
        pane: index === 0 ? "active" : index === 9 ? "new" : undefined,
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
    expect(items()).toEqual(["focus_item:file:9.ts"]);
  }).pipe(Effect.scoped),
);

const refusal = { type: "refusal", name: "needs_coding_agent" };
it.effect.each<readonly [string, () => Response | null]>([
  ["is unsure of a move to another thread", () => Response.json(answers("switch_thread", 0.69, 0))],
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
      "close_active_pane",
      "close_all_panes",
      "focus_pane_2",
      "close_tab",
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
