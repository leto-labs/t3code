import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StageAction, StageActionResult } from "@t3tools/contracts/stage";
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
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import {
  answerDecisions,
  readDecisionsBody,
  type SpokenMeaning,
} from "../../testkit/DecisionsFixture.ts";
import * as HtmlRenderOwners from "../htmlRender/HtmlRenderOwners.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "../speech/CloudSpeech.ts";
import * as StageService from "../stage/StageService.ts";
import * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";

const threadId = ThreadId.make("thread-decisions");
const KEY = "sk-saved-key";
const vaultKey = { provider: SecretProviderId.make("work"), reference: "op://Work/OpenAI/key" };

const NO_SWITCH: Omit<typeof SWITCHES, "current"> & { readonly current: undefined } = {
  current: undefined,
  threads: [],
};

const makeHarness = Effect.fnUntraced(function* (options: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const sent: Array<HttpClientRequest.HttpClientRequest> = [];
  const logged: Array<string> = [];
  const upstream = {
    reply: (request: HttpClientRequest.HttpClientRequest): Effect.Effect<Response> =>
      Effect.succeed(answerDecisions(request, { work: 1 })),
  };
  /** What the vault answers. It is asked again only for what it has not answered yet. */
  const vault = { reads: 0, read: Effect.succeed<string | undefined>("sk-vault-key") };
  let held: string | undefined;
  const context = yield* Layer.build(
    LiveVoiceDecisions.layer.pipe(
      Layer.provide(CloudSpeech.layer),
      Layer.provideMerge(Layer.merge(StageService.layer, HtmlRenderOwners.layer)),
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
            const reply = Effect.suspend(() => upstream.reply(request));
            return Effect.map(reply, (response) => HttpClientResponse.fromWeb(request, response));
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
    yield* (yield* HtmlRenderOwners.HtmlRenderOwners).record(threadId, "page");
    const decisions = yield* LiveVoiceDecisions.LiveVoiceDecisions;
    return {
      stage: yield* StageService.StageService,
      sent,
      upstream,
      vault,
      logged,
      /** Has OpenAI make this of all that is said from here on. */
      means: (meaning: SpokenMeaning) => {
        upstream.reply = (request) => Effect.succeed(answerDecisions(request, meaning));
      },
      decide: (request: string, choices: typeof SWITCHES | typeof NO_SWITCH = NO_SWITCH) =>
        decisions
          .decide({ threadId, request, choices: Effect.succeed(choices) })
          .pipe(
            Effect.provide(
              Logger.layer([
                Logger.make(({ message }) => void logged.push(JSON.stringify(message))),
              ]),
            ),
          ),
      body: () => {
        const last = sent.at(-1);
        if (last === undefined) throw new Error("Nothing was sent to OpenAI.");
        return readDecisionsBody(last);
      },
      bearer: () => sent.at(-1)?.headers.authorization,
    };
  }).pipe(Effect.provide(context));
});

it.effect("a request that only moves the Stage needs no agent", () =>
  Effect.gen(function* () {
    const { stage, sent, means, decide, body, bearer, logged } = yield* makeHarness({});
    yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    yield* stage.show(threadId, { kind: "file", path: "src/b.ts" });
    yield* stage.show(threadId, { kind: "diff", pane: "new" });
    means({ viewport_action: "focus_item:file:src/a.ts", confidence: 0.9, work: 0.24 });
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
    expect(input).toContain('The user said (from speech recognition): "Go back to a dot t s"');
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
      "zoom_in",
      "make_bigger_pane_1",
      "make_bigger_pane_2",
      "zoom_out",
      "make_smaller_pane_1",
      "make_smaller_pane_2",
      "sidebar_show",
      "sidebar_hide",
      "layout_two_rows",
      "split_stage_pane",
      "focus_pane_1",
      "focus_item:file:src/a.ts",
    ]);
    expect(logged.join()).not.toContain(KEY);
  }).pipe(Effect.scoped),
);

it.effect("never offers what is already so", () =>
  Effect.gen(function* () {
    const { stage, decide, body, means } = yield* makeHarness({});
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
    absent(
      ["layout_chat", "zoom_in", "stage_scroll_down", "details_show", "details_hide"],
      yield* offered(),
    );
    const { revision } = yield* stage.get(threadId);
    const desktop = Symbol();
    const phone = Symbol();
    for (const client of [desktop, phone])
      yield* stage
        .subscribe(threadId, client)
        .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
    const report = {
      baseRevision: revision,
      window: { sheet: "none", scalesCode: true, detailsVisible: false },
    } as const;
    yield* stage.syncFromClient(threadId, { ...report, onCall: false }, desktop);
    const detailsChoices = Effect.fnUntraced(function* () {
      return (yield* offered()).filter((value) => value.startsWith("details_"));
    });
    expect(yield* detailsChoices()).toEqual([]);
    yield* stage.syncFromClient(threadId, { ...report, onCall: true }, desktop);
    expect(yield* detailsChoices()).toEqual(["details_show"]);
    yield* stage.setLayout(threadId, { layout: "stage" });
    expect(yield* detailsChoices()).toEqual([]);
    yield* stage.setLayout(threadId, { layout: "split" });
    means({ viewport_action: "details_show", confidence: 0.9, work: 0.9 });
    const { decision } = yield* decide("Show the details and tell me which branch this is.");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    expect(decision).toMatchObject({
      isEarly: true,
      needsAgent: true,
      summary: "Thread details are open.",
    });
    yield* decision.apply;
    const requested = yield* stage.get(threadId);
    expect(requested.detailsRequest?.visible).toBe(true);
    expect(yield* detailsChoices()).toEqual(["details_hide"]);
    yield* stage.syncFromClient(
      threadId,
      {
        baseRevision: requested.revision,
        onCall: true,
        window: { sheet: "none", scalesCode: false },
      },
      phone,
    );
    expect(yield* detailsChoices()).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("offers one diagram's actions by what each would change on that screen", () =>
  Effect.gen(function* () {
    const { stage, decide, means, body } = yield* makeHarness({});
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
        .filter((value) => value !== "none");
    });
    const act = Effect.fnUntraced(function* (choice: string) {
      means({ viewport_action: choice, confidence: 0.9, work: 0 });
      const { decision } = yield* decide("Do it");
      if (decision?.kind !== "stage") throw new Error(`${choice} was not offered.`);
      yield* decision.apply;
      return (yield* stage.get(threadId)).layout;
    });
    yield* stage.show(threadId, { kind: "diagram", title: "Flow", source: "flowchart LR\n A-->B" });
    const zoomAndClose = ["close_active_pane", "zoom_in", "zoom_out"];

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
    const { stage, decide, means, body } = yield* makeHarness({});
    means({ viewport_action: "close_tab", confidence: 0.9, work: 0 });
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
    const { stage, decide, means } = yield* makeHarness({});
    means({ viewport_action: "split_stage_pane", confidence: 0.9, work: 0 });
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
    const { stage, decide, means, body } = yield* makeHarness({});
    const act = Effect.fnUntraced(function* (choice: string) {
      means({ viewport_action: choice, confidence: 0.9, work: 0 });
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
    expect((yield* act("zoom_in"))?.scale).toBe(1.25);
    expect((yield* act("zoom_reset"))?.scale).toBe(1);
    expect((yield* act("zoom_in"))?.scale).toBe(1.25);
    expect((yield* act("zoom_out"))?.scale).toBe(1);
    expect(yield* act("zoom_reset")).toBeNull();
    // Larger than what is looked at, which has a zoom of its own, and not than the rest.
    yield* stage.setLayout(threadId, { scale: 1.8, scalePane: 1 });
    const larger = yield* act("zoom_in");
    expect(larger?.scale).toBe(2.25);
    expect(larger?.panes[0]).not.toHaveProperty("scale");
    yield* act("zoom_reset");
    yield* stage.setLayout(threadId, { scale: 1.8, scalePane: 1 });
    expect((yield* act("zoom_reset"))?.panes[0]).not.toHaveProperty("scale");
    for (const kind of ["file", "diagram", "html"] as const) {
      if (kind === "diagram")
        yield* stage.show(threadId, { kind, source: "flowchart LR\n A --> B" });
      if (kind === "html") yield* stage.show(threadId, { kind, artifactId: "page" });
      yield* stage.setLayout(threadId, { scale: 2.25 });
      expect(yield* act("zoom_in")).toBeNull();
      expect((yield* act("zoom_reset"))?.scale).toBe(1);
    }
    yield* act("zoom_in");
    expect(body().questions[0]!.choices!.find(({ value }) => value === "zoom_in")).toMatchObject({
      description: "Zoom in on the page to make it bigger",
    });
    // The Android app draws code and pages at a size of its own.
    for (const item of [
      { kind: "file", path: "a.ts" },
      { kind: "html", artifactId: "page" },
    ] as const) {
      const { revision } = yield* stage.show(threadId, item);
      yield* stage.syncFromClient(threadId, {
        baseRevision: revision,
        window: { sheet: "open", scalesCode: false },
      });
      expect(yield* act("zoom_in")).toBeNull();
    }
  }).pipe(Effect.scoped),
);

it.effect("zooms only the named pane from its own size and never guesses a target", () =>
  Effect.gen(function* () {
    const { stage, decide, means, body } = yield* makeHarness({});
    yield* stage.show(threadId, { kind: "html", artifactId: "page" });
    yield* stage.show(threadId, { kind: "file", path: "src/app.ts", pane: "new" });
    const before = yield* stage.setLayout(threadId, { activePane: 1, scalePane: 2, scale: 1.25 });
    means({ viewport_action: "make_bigger_pane_2" });
    const { decision } = yield* decide("Can you zoom in on the code pane?");
    if (decision?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* decision.apply;
    const after = yield* stage.get(threadId);
    expect(after.scale).toBe(before.scale);
    expect(after.activePane).toBe(1);
    expect(after.panes).toEqual([before.panes[0], { ...before.panes[1], scale: 1.5 }]);
    expect(decision.confirmation).toContain("app.ts");
    expect(decision.summary).toBe("Zoomed pane 2 (app.ts) to 150%.");
    const choices = body().questions[0]!.choices!;
    expect(choices.find(({ value }) => value === "make_bigger_pane_2")?.description).toContain(
      "the pane on the right bigger. Zoom in on the code",
    );
    expect(choices.filter(({ value }) => value.startsWith("zoom_reset"))).toHaveLength(1);
    means({ viewport_action: "zoom_reset" });
    const reset = (yield* decide("Reset the zoom of the code")).decision;
    if (reset?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* reset.apply;
    expect(reset.summary).toBe("Reset zoom in pane 2 (app.ts) to 100%.");
    expect((yield* stage.get(threadId)).panes[1]).not.toHaveProperty("scale");
    means({ viewport_action: "zoom_in" });
    const all = (yield* decide("Zoom in")).decision;
    if (all?.kind !== "stage") throw new Error("Expected a Stage decision.");
    expect(all.confirmation).toBe("Both panes are larger.");
    yield* all.apply;
    const together = yield* stage.get(threadId);
    expect(together.scale).toBe(1.25);
    expect(together.panes[1]).not.toHaveProperty("scale");

    // At the limit on the page, the code still has room to grow.
    yield* stage.setLayout(threadId, { scalePane: 1, scale: 2.25 });
    means({ viewport_action: "make_bigger_pane_1" });
    expect((yield* decide("Zoom in on the page")).decision).toBeNull();
    means({ viewport_action: "make_bigger_pane_2" });
    const late = (yield* decide("Zoom in on the right")).decision;
    if (late?.kind !== "stage") throw new Error("Expected a Stage decision.");
    yield* stage.setLayout(threadId, { swapPanes: [1, 2] });
    expect((yield* Effect.flip(late.apply))._tag).toBe("StageChangedError");
  }).pipe(Effect.scoped),
);

it.effect("keeps the other panes in place when a browser tab covers the first one", () =>
  Effect.gen(function* () {
    const { stage, decide, body } = yield* makeHarness({});
    for (const path of ["a.ts", "b.ts", "c.ts", "d.ts"])
      yield* stage.show(threadId, { kind: "file", path, pane: "new" });
    const { revision, panes } = yield* stage.setLayout(threadId, { rows: 2 });
    yield* stage.syncFromClient(threadId, {
      baseRevision: revision,
      viewport: {
        viewportWidth: 1400,
        chatWidthPct: 35,
        rowRatios: [0.5, 0.5],
        columnRatios: [0.5, 0.5],
        panes: panes.slice(1).map(({ paneIndex, activeItemId }) => ({
          paneIndex,
          itemId: activeItemId!,
          widthPx: 450,
        })),
      },
    });
    yield* decide("Zoom in on the top right");
    const choices = body().questions[0]!.choices!;
    const bigger = (pane: number) =>
      choices.find(({ value }) => value === `make_bigger_pane_${pane}`);
    expect(bigger(1)).toBeUndefined();
    expect(bigger(2)?.description).toContain("top right");
    expect(bigger(3)?.description).toContain("bottom left");
  }).pipe(Effect.scoped),
);

it.effect.each([
  ["Stage file", { kind: "file", path: "a.csv" }],
  ["diff", { kind: "diff" }],
  ["HTML page", { kind: "html", artifactId: "page" }],
  ["diagram", { kind: "diagram", source: "flowchart LR\n A-->B" }],
] as const)("scrolls a focused %s only where it moves, and not on a phone", ([name, item]) =>
  Effect.gen(function* () {
    const { stage, decide, means, body } = yield* makeHarness({});
    const scroll = Effect.fnUntraced(function* (direction: "up" | "down") {
      means({ viewport_action: `stage_scroll_${direction}`, confidence: 0.9, work: 0 });
      const { decision } = yield* decide("Scroll");
      return decision?.kind === "stage" ? decision : undefined;
    });
    yield* stage.show(threadId, { kind: "file", path: "b.ts" });
    const shown = yield* stage.show(threadId, { ...item, pane: "new" });
    // Nobody is there to scroll it.
    expect(yield* scroll("down")).toBeUndefined();
    const asked: Array<StageAction> = [];
    let answer: () => StageActionResult | undefined;
    yield* stage.actions.subscribe(threadId).pipe(
      Stream.runForEach(({ action, requestId }) => {
        asked.push(action);
        const result = answer();
        return result ? stage.actions.reply({ threadId, requestId, result }) : Effect.void;
      }),
      Effect.forkScoped({ startImmediately: true }),
    );
    for (const direction of ["up", "down"] as const) {
      answer = () => ({ kind: "scroll", direction, pane: 2 });
      const decision = (yield* scroll(direction))!;
      expect(decision).toMatchObject({ isEarly: false, confirmation: "Scrolled." });
      expect(yield* decision.apply).toBeUndefined();
      expect(asked.at(-1)).toEqual({ kind: "navigate", target: { direction, pages: 1, pane: 2 } });
      expect(body().questions[0]!.choices).toContainEqual({
        value: `stage_scroll_${direction}`,
        description: `Scroll the focused ${name} ${direction} by one page (only a simple scroll, not to the top, bottom, end, or a specific place, section, line, or symbol)`,
      });
    }
    expect(yield* stage.get(threadId)).toEqual(shown);

    const down = (yield* scroll("down"))!;
    answer = () => ({ kind: "error", reason: "at-end" });
    expect(yield* Effect.flip(down.apply)).toMatchObject({ reason: "at-end" });
    // A client that knows nothing of panes has scrolled the chat.
    answer = () => ({ kind: "scroll", direction: "down" });
    expect(yield* Effect.flip(down.apply)).toMatchObject({ reason: "invalid" });
    // One that never answers costs a second, also where nothing may interrupt the change.
    answer = () => undefined;
    const waiting = yield* down.apply.pipe(Effect.uninterruptible, Effect.flip, Effect.forkScoped);
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(waiting))._tag).toBe("TimeoutError");
    const { length } = asked;
    const { revision } = yield* stage.setLayout(threadId, { activePane: 1 });
    expect((yield* Effect.flip(down.apply))._tag).toBe("StageChangedError");
    expect(asked).toHaveLength(length);

    yield* stage.syncFromClient(threadId, {
      baseRevision: revision,
      activePane: 2,
      window: { sheet: "open", scalesCode: false },
    });
    expect(yield* scroll("down")).toBeUndefined();
  }).pipe(Effect.scoped),
);

it.effect("balances several Stage panes and keeps their contents and scale", () =>
  Effect.gen(function* () {
    const { stage, decide, means } = yield* makeHarness({});
    means({ viewport_action: "equalize_panes", confidence: 0.9, work: 0 });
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
  ["zoom_in", { scale: 1.25 }, 0.5],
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
      const { stage, means, decide } = yield* makeHarness({});
      for (let pane = 1; pane <= panes; pane++)
        yield* stage.show(threadId, { kind: "file", path: `src/${pane}.ts`, pane: "new" });
      const answer = (confidence: number) => {
        means({ viewport_action: choice, confidence: confidence, work: 0.25 });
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

const [fees, venues] = [ThreadId.make("fees"), ThreadId.make("venues")];
const [before, voice] = [ThreadId.make("before"), ThreadId.make("voice")];
const offered = (
  id: ThreadId,
  title: string,
  project: string | null,
  { isLatest = false, isPrevious = false } = {},
): LiveVoiceDecisions.ThreadChoice => ({ threadId: id, title, project, isLatest, isPrevious });
const SWITCHES = {
  current: offered(threadId, "Fee audit", "markets-rs"),
  threads: [
    offered(fees, "Fix the fee table", "markets-rs", { isLatest: true }),
    offered(before, "Order book rewrite", "core", { isLatest: true, isPrevious: true }),
    offered(venues, "Compare venues", "markets-rs"),
    offered(voice, "Voice notes", null, { isLatest: true }),
  ],
};

it.effect("asks everything in one request", () =>
  Effect.gen(function* () {
    const { stage, decide, body, sent } = yield* makeHarness({});
    yield* stage.show(threadId, { kind: "diff" });
    yield* decide("Switch to Markets RS", SWITCHES);
    expect(sent).toHaveLength(1);
    const { input, questions } = body();
    expect(input).toBe(
      'Layout: chat and stage side by side.\nPane 1: the diff\nThe user said (from speech recognition): "Switch to Markets RS"',
    );
    expect(questions.map(({ name, choices }) => [name, choices?.map(Object.values)])).toEqual([
      ["viewport_action", expect.anything()],
      [
        "thread",
        [
          ["none", 'Stay on this thread: "Fee audit" (in markets-rs)'],
          ["t1", '"Fix the fee table" (most recent in markets-rs)'],
          [
            "previous",
            `Go back to the thread this call was on before: "Order book rewrite" (most recent in core), e.g. 'switch back', 'switchback', 'go back', 'previous thread'`,
          ],
          ["t3", '"Compare venues" (in markets-rs)'],
          ["t4", '"Voice notes"'],
        ],
      ],
      ["needs_coding_agent", undefined],
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each<readonly [SpokenMeaning, object | null, string | null]>([
  [{ thread: "t1", confidence: 0.7 }, { toThreadId: fees, needsAgent: false }, "switch_thread"],
  [{ thread: "previous" }, { toThreadId: before, needsAgent: false }, "switch_thread"],
  [{ thread: "t3", work: 0.25 }, { toThreadId: venues, needsAgent: true }, "switch_thread"],
  // What the call can't do on the other thread is left for the agent there.
  [
    { thread: "t1", viewport_action: "open_diff" },
    { toThreadId: fees, needsAgent: true },
    "switch_thread",
  ],
  [{ thread: "t1", confidence: 0.69 }, null, "switch_thread"],
  [{ thread: "t9" }, null, null],
  // Below that, the answer is noise.
  [{ thread: ["t1", 0.24] }, null, "none"],
])("switches only to what it offered and is sure enough of (%#)", ([meaning, switched, action]) =>
  Effect.gen(function* () {
    const { means, decide } = yield* makeHarness({});
    means(meaning);
    const { decision, details } = yield* decide("Do that", SWITCHES);
    if (switched === null) expect(decision).toBeNull();
    else expect(decision).toMatchObject({ kind: "switch", ...switched });
    expect(details.selectedAction).toBe(action);
  }).pipe(Effect.scoped),
);

it.effect("an empty Stage never covers the chat, so the agent finds something to show", () =>
  Effect.gen(function* () {
    const { stage, means, decide, body } = yield* makeHarness({});
    for (const choice of ["layout_stage", "layout_split", "close_active_pane", "close_all_panes"]) {
      means({ viewport_action: choice, confidence: 1, work: 0 });
      expect((yield* decide("Maximize the code")).decision, choice).toBeNull();
    }
    expect(body().input).toContain("Nothing is open on the stage.");
    expect((yield* stage.get(threadId)).revision).toBe(0);
    means({ viewport_action: "open_diff", confidence: 1, work: 0 });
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

type Reply = (request: HttpClientRequest.HttpClientRequest) => Response | null;
const answered = (choice: string) => [
  { type: "choice", name: "viewport_action", choice, confidence: 1 },
  { type: "predicate", name: "needs_coding_agent", probability: 0 },
];
it.effect.each<readonly [string, Reply]>([
  ["sees no change to the Stage", (request) => answerDecisions(request, {})],
  [
    "names something that is not open",
    (request) => answerDecisions(request, { viewport_action: "focus_pane_3" }),
  ],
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
          answered("none")[1],
        ],
      }),
  ],
  [
    "answers one question twice",
    () =>
      Response.json({
        answers: [...answered("layout_stage"), answered("none")[1]],
      }),
  ],
  [
    "refuses one question",
    () =>
      Response.json({
        answers: [answered("layout_stage")[0], { type: "refusal", name: "needs_coding_agent" }],
      }),
  ],
  ["takes longer than a call can wait", () => null],
])("leaves the request to the agent when OpenAI %s", ([, reply]) =>
  Effect.gen(function* () {
    const { stage, sent, upstream, decide, logged } = yield* makeHarness({});
    const { revision } = yield* stage.show(threadId, { kind: "file", path: "src/a.ts" });
    upstream.reply = (request) => {
      const response = reply(request);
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
    const { stage, means, decide } = yield* makeHarness({});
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
      means({ viewport_action: choice, confidence: 1, work: 0 });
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
