import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HtmlRenderOwners from "../../apps/server/src/htmlRender/HtmlRenderOwners.ts";
import * as EventSink from "../../apps/server/src/orchestration-v2/EventSink.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import * as CloudSpeech from "../../apps/server/src/speech/CloudSpeech.ts";
import * as StageService from "../../apps/server/src/stage/StageService.ts";
import * as Decisions from "../../apps/server/src/voice/LiveVoiceDecisions.ts";
import { VoiceActions } from "../../apps/server/src/voice/liveVoiceRouter.ts";
import { answerDecisions, readDecisionsBody } from "../../apps/server/testkit/DecisionsFixture.ts";
import { makeThread, threadCreatedEvent } from "../../apps/server/testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../apps/server/testkit/PersistenceLayers.ts";
import { cases, type VoiceCase } from "./cases.ts";

const threadId = ThreadId.make("current");
const app = { kind: "file", path: "src/app.ts" } as const;
const router = { kind: "file", path: "src/router.ts" } as const;
const page = { kind: "html", artifactId: "page", title: "Dashboard" } as const;
const diagram = { kind: "diagram", title: "Flow", source: "flowchart LR\n A-->B" } as const;
const screens = {
  single: [app],
  "page-code": [page, app],
  "both-zoomed": [page, app],
  files: [app, router],
  "page-diagram": [page, diagram],
  grid: [app, page, diagram, router],
};

const threads = [
  {
    threadId: ThreadId.make("markets"),
    title: "Fee table",
    project: "Markets RS",
    isLatest: true,
    isPrevious: false,
  },
  {
    threadId: ThreadId.make("previous"),
    title: "Review",
    project: "Core",
    isLatest: true,
    isPrevious: true,
  },
];

const Answers = Schema.fromJsonString(
  Schema.Struct({
    answers: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        choice: Schema.optional(Schema.String),
        confidence: Schema.optional(Schema.Number),
        probability: Schema.optional(Schema.Number),
        probabilities: Schema.optional(
          Schema.Array(Schema.Struct({ value: Schema.String, probability: Schema.Number })),
        ),
      }),
    ),
  }),
);

const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      model: Schema.String,
      sample: Schema.Int,
      passed: Schema.Boolean,
      route: Schema.String,
      scores: Schema.Record(Schema.String, Schema.Number),
    }),
  ),
);

const decodeAnswers = Schema.decodeEffect(Answers);
const decodeResults = Schema.decodeEffect(Results);
const encodeResults = Schema.encodeEffect(Results);

export function grade(fixture: VoiceCase, { decision, details }: Decisions.DecisionResult) {
  const action =
    decision === null
      ? "agent"
      : decision.kind === "stage"
        ? decision.action
        : decision.kind === "resume"
          ? "resume_presentation"
          : (decision.toThreadId ?? "other");
  const route =
    details.decisionsStatus !== "ok" ? "error" : action + (decision?.needsAgent ? "+agent" : "");
  if (fixture.note) {
    const actions = new VoiceActions();
    if (decision?.kind === "stage" && decision.summary) actions.record(decision.summary);
    if (!actions.take()?.text.includes(fixture.note))
      return { route: route + "-no-note", passed: false };
  }
  return { route, passed: route === fixture.expected };
}

const command = Command.make(
  "voice-decisions",
  {
    out: Flag.String("out"),
    model: Flag.String("model").pipe(Flag.withDefault("")),
    baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
    filter: Flag.String("case").pipe(Flag.withDefault("")),
    samples: Flag.Int("samples").pipe(Flag.withDefault(3)),
    dry: Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
  },
  ({ out, model, baseline, filter, samples, dry }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixtures = cases.filter(({ id }) => !filter || filter.split(",").includes(id));
      if (!fixtures.length || samples < 1 || samples > 10)
        return yield* Effect.fail("Check --case and --samples (1 to 10).");
      const key = dry ? Redacted.make("offline") : yield* Config.Redacted("OPENAI_API_KEY");
      const prior = baseline
        ? yield* fs.readFileString(baseline).pipe(Effect.flatMap(decodeResults))
        : [];
      const client = yield* HttpClient.HttpClient;
      let scores: Record<string, number> = {};
      let actualModel = "";
      let status = 0;
      const transport = HttpClient.make((request) =>
        Effect.gen(function* () {
          const body = readDecisionsBody(request);
          actualModel = model || body.model;
          const response = dry
            ? HttpClientResponse.fromWeb(request, answerDecisions(request, {}))
            : yield* client.execute(
                model ? HttpClientRequest.bodyJsonUnsafe(request, { ...body, model }) : request,
              );
          status = response.status;
          if (status !== 200) return response;
          const raw = yield* response.text.pipe(Effect.orDie);
          const { answers } = yield* decodeAnswers(raw).pipe(Effect.orDie);
          for (const { name, choices } of body.questions) {
            const answer = answers.find((a) => a.name === name);
            if (answer?.probability !== undefined) scores[name] = answer.probability;
            for (const { value } of choices ?? []) {
              const probability =
                answer?.probabilities?.find((p) => p.value === value)?.probability ??
                (answer?.choice === value ? answer.confidence : undefined);
              if (probability !== undefined) scores[name + "." + value] = probability;
            }
          }
          return HttpClientResponse.fromWeb(request, new Response(raw));
        }),
      );
      const layer = Decisions.layer.pipe(
        Layer.provide(Layer.mock(CloudSpeech.CloudSpeech)({ apiKey: () => Effect.succeed(key) })),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, transport)),
        Layer.provideMerge(Layer.merge(StageService.layer, HtmlRenderOwners.layer)),
        Layer.provideMerge(makePersistenceLayers().layerAll),
        Layer.provide(
          ServerSettings.layerTest({
            liveVoiceDecisionsEnabled: true,
            cloudSpeechCredentials: { openai: "fixture" },
          }),
        ),
      );
      const results: Array<(typeof Results.Type)[number]> = [];
      const summary: string[] = [];
      yield* Effect.gen(function* () {
        const decisions = yield* Decisions.LiveVoiceDecisions;
        const stage = yield* StageService.StageService;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            threadCreatedEvent(
              "voice-eval",
              makeThread(threadId, DateTime.makeUnsafe(0), { worktreePath: "/home/user/acme/app" }),
            ),
          ],
        });
        yield* (yield* HtmlRenderOwners.HtmlRenderOwners).record(threadId, page.artifactId);
        yield* stage.setLayout(threadId, { sidebarVisible: true });
        const windowClient = Symbol();
        let previous: keyof typeof screens | undefined;
        for (const fixture of fixtures) {
          const screen = fixture.screen ?? "single";
          if (screen !== previous) {
            if (previous) yield* stage.close(threadId, { all: true });
            for (const item of screens[screen])
              yield* stage.show(threadId, { ...item, pane: "new" });
            if (screen === "both-zoomed")
              yield* stage.setLayout(threadId, { scalePane: 1, scale: 1.5 });
            yield* stage.setLayout(threadId, {
              activePane: screen === "files" || screen === "grid" ? 2 : 1,
              rows: screen === "grid" ? 2 : 1,
              ...(screen === "page-code" || screen === "both-zoomed"
                ? { scalePane: 2, scale: 1.25 }
                : {}),
            });
            previous = screen;
          }
          yield* stage.syncFromClient(
            threadId,
            {
              baseRevision: (yield* stage.get(threadId)).revision,
              onCall: true,
              window: { sheet: "none", scalesCode: true, detailsVisible: fixture.detailsVisible },
            },
            windowClient,
          );
          for (let sample = 1; sample <= samples; sample++) {
            scores = {};
            status = 0;
            const result = yield* decisions.decide({
              threadId,
              request: fixture.text,
              timeoutMs: 10_000,
              choices: Effect.succeed({
                current: {
                  threadId,
                  title: "Voice",
                  project: "App",
                  isLatest: true,
                  isPrevious: false,
                },
                threads,
                // A revision that still asks about models needs a catalog, to compare it with this one.
                models: [],
                resume: fixture.waiting ? Effect.succeed(true) : undefined,
              }),
            });
            if (result.details.decisionsStatus !== "ok")
              return yield* Effect.fail(
                `Decision failed for ${fixture.id} (HTTP ${status}, ${result.details.skipReason}).`,
              );
            results.push({
              id: fixture.id,
              sample,
              model: actualModel,
              scores,
              ...grade(fixture, result),
            });
          }
          const count = (rows: typeof results) =>
            rows.filter((row) => row.id === fixture.id && row.passed).length;
          const earlier = prior.filter((row) => row.id === fixture.id && row.model === actualModel);
          if (baseline && earlier.length !== samples)
            return yield* Effect.fail("Baseline model or sample count differs.");
          const line = `${fixture.id} ${baseline ? count(earlier) + " -> " : ""}${count(results)}/${samples} ${count(results) * 2 > samples ? "pass" : "fail"}`;
          summary.push(line);
          yield* Console.log(line);
        }
      }).pipe(Effect.provide(layer));
      yield* fs.makeDirectory(out, { recursive: true });
      yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeResults(results));
      summary.unshift(
        dry
          ? "Offline fixture only. No model calls."
          : `${results.length} Decisions requests to ${actualModel}. See provider billing for cost.`,
      );
      yield* fs.writeFileString(path.join(out, "summary.txt"), summary.join("\n") + "\n");
    }),
);

if (import.meta.main) {
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    Effect.scoped,
    NodeRuntime.runMain,
  );
}
