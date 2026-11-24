import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";
import { type CommandBuilder, projectionOf } from "../ThreadCommands.ts";

describe("Spec: Provider Switch & Context Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("hands conversation context to the new provider and back again across switches", () => {
    const t1 = Thread.ref("round-trip-switch");
    return story(
      Story.runningTurn(t1, "investigate memory leak"),
      Story.emit(Provider.assistantMessage(t1, "Found leak in cache.ts")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Codex -> Claude: old Codex thread unloads, Claude receives the Codex handoff context.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "patch cache.ts")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /Found leak in cache\.ts[\s\S]*patch cache\.ts/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.assistantMessage(t1, "Patched cache.ts cleanly")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Claude -> Codex: Claude unloads, Codex receives Claude's summary.
      Story.when(Thread.switchProvider(t1, codexModel)),
      Story.when(Thread.send(t1, "verify patch")),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Patched cache\.ts cleanly[\s\S]*verify patch/, {
        provider: codex,
        model: "gpt-5.4",
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });

  it.effect(
    "finishes earlier queued turns on the current provider before handing context to a switched queued turn",
    () => {
      const t1 = Thread.ref("queued-before-switch");
      return story(
        Story.runningTurn(t1, "codex turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2")),
        Story.when(Thread.queue(t1, "claude turn 3", { modelSelection: claudeModel })),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Turn 1 completes -> turn 2 still runs on Codex first.
        Story.emit(Provider.assistantMessage(t1, "codex answer 1")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "codex turn 2", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "codex answer 2")),
        Story.emit(Provider.turnCompleted(t1)),

        // Only after Codex finishes both turns does Codex unload and hand full context to Claude.
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /codex answer 2[\s\S]*claude turn 3/, {
          provider: claude,
          model: "claude-sonnet-4-6",
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts a clean context boundary on freshContext and never leaks earlier runs to a later provider",
    () => {
      const t1 = Thread.ref("fresh-context-boundary");
      return story(
        Story.runningTurn(t1, "secret earlier turn"),
        Story.emit(Provider.assistantMessage(t1, "TOP_SECRET_EARLIER_CONTEXT")),
        Story.emit(Provider.turnCompleted(t1)),

        // Fresh context starts a clean boundary on Codex.
        Story.when(Thread.send(t1, "clean slate task", { freshContext: true })),
        Story.turnStarts(t1, "clean slate task", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "Fresh answer only")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching to Claude after freshContext unloads both Codex threads and hands only post-boundary context.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue after fresh")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /Fresh answer only[\s\S]*continue after fresh/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const handoff = p.contextHandoffs.at(-1);
          assert.isDefined(handoff);
          assert.notInclude(handoff.summaryText, "TOP_SECRET_EARLIER_CONTEXT");
        }),
      );
    },
  );

  it.effect("automatically rotates a safeguards-refused session once on the same thread", () => {
    const t1 = Thread.ref("auto-safeguards-rotation");
    const rotation = Story.make({
      name: "auto-safeguards-rotation",
      defaultModel: claudeModel,
      providers: { claude: { driver: "claudeAgent", uniqueNativeThreadIds: true } },
    });
    const refusal = {
      code: "model_refusal",
      message: "API Error: Output blocked by content filtering policy. FLAGGED_REPLY",
    };
    const clientContinuation: CommandBuilder = {
      _tag: "CommandBuilder",
      threadId: t1,
      label: "request an automatic continuation from the client",
      build: Effect.fn("Story.clientSafeguardsContinuation")(function* (ctx, threadId) {
        const { runs } = yield* projectionOf(ctx.orchestrator, threadId);
        const failed = runs.findLast((run) => run.status === "failed");
        assert.isDefined(failed);
        return {
          type: "message.dispatch",
          commandId: ctx.nextCommandId("client-safeguards"),
          threadId,
          messageId: ctx.nextMessageId("client-safeguards"),
          safeguardsContinuationOfRunId: failed.id,
          text: "Continue the failed run",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        };
      }),
    };
    return rotation(
      Story.runningTurn(t1, "Reply BASELINE_OK and remember the constraint"),
      Story.emit(Provider.assistantMessage(t1, "BASELINE_OK")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "Apply the parser patch")),
      Story.turnStarts(t1, "Apply the parser patch"),
      Story.emit(Provider.turnFailed(t1, refusal)),
      Story.when(clientContinuation),
      Story.rejected(
        "OrchestratorDispatchError",
        /Safeguards continuation must be a server-created command/,
      ),
      Story.recoverSafeguards(t1),
      Story.turnStarts(
        t1,
        /^(?![\s\S]*FLAGGED_REPLY)[\s\S]*remember the constraint[\s\S]*BASELINE_OK[\s\S]*Apply the parser patch/,
      ),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "failed", "completed"]),
      Story.projection(t1, ({ attempts, contextHandoffs, runs }) => {
        assert.equal(runs[2]?.safeguardsContinuationOfRunId, runs[1]?.id);
        assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
        assert.isDefined(attempts[2]?.nativeThreadId);
        assert.notEqual(attempts[2]?.nativeThreadId, attempts[1]?.nativeThreadId);
        assert.lengthOf(contextHandoffs, 1);
      }),
    );
  });

  it.effect.each(["renewed", "refused-again", "other-error"] as const)(
    "renews a session refused by safeguards on the next prompt: %s",
    (scenario) => {
      const t1 = Thread.ref("refused-session");
      const renewal = Story.make({
        name: "refused-session",
        defaultModel: claudeModel,
        providers: { claude: { driver: "claudeAgent", uniqueNativeThreadIds: true } },
      });
      const refusal = {
        code: "model_refusal",
        message: "Claude's safeguards flagged this session. FLAGGED_REPLY",
      };
      return renewal(
        Story.when(Thread.create(t1, { title: "Refused Claude session" })),
        Story.when(Thread.send(t1, "Reply BASELINE_OK and remember the constraint")),
        Story.turnStarts(t1, "Reply BASELINE_OK and remember the constraint"),
        Story.emit(Provider.assistantMessage(t1, "BASELINE_OK")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "FLAGGED_PROMPT")),
        Story.turnStarts(t1, "FLAGGED_PROMPT"),
        Story.emit(
          Provider.turnFailed(
            t1,
            scenario === "other-error"
              ? { code: "other", message: "Internal server error" }
              : refusal,
          ),
        ),

        Story.when(Thread.send(t1, "carry on")),
        Story.turnStarts(
          t1,
          scenario === "other-error"
            ? "carry on"
            : /^(?![\s\S]*FLAGGED_)[\s\S]*remember the constraint[\s\S]*BASELINE_OK[\s\S]*carry on$/,
        ),
        Story.projection(t1, ({ attempts, contextHandoffs, runs, thread, turnItems }) => {
          assert.equal(thread.title, "Refused Claude session");
          assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
          if (scenario === "other-error") {
            assert.equal(attempts[2]?.nativeThreadId, attempts[1]?.nativeThreadId);
            assert.isEmpty(contextHandoffs);
          } else {
            assert.isDefined(attempts[2]?.nativeThreadId);
            assert.notEqual(attempts[2]?.nativeThreadId, attempts[1]?.nativeThreadId);
            assert.lengthOf(contextHandoffs, 1);
            assert.isTrue(
              turnItems.some(
                (item) =>
                  item.type === "handoff" &&
                  item.title === "Session renewed after a safeguards refusal",
              ),
            );
          }
        }),
        scenario === "refused-again"
          ? [
              Story.emit(Provider.turnFailed(t1, refusal)),
              Story.when(Thread.send(t1, "try once more")),
              Story.runs(t1, ["completed", "failed", "failed", "failed"]),
              Story.projection(t1, ({ contextHandoffs, turnItems }) => {
                assert.lengthOf(contextHandoffs, 1);
                const error = turnItems.findLast((item) => item.type === "error");
                assert.equal(error?.title, "Session blocked by safeguards");
                assert.include(error?.failure?.message, "Continue the work in a new thread");
              }),
            ]
          : [
              Story.emit(Provider.turnCompleted(t1)),
              Story.when(Thread.send(t1, "next step")),
              ...Story.turnStarts(t1, "next step"),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["completed", "failed", "completed", "completed"]),
              Story.projection(t1, ({ attempts }) =>
                assert.equal(attempts[3]?.nativeThreadId, attempts[2]?.nativeThreadId),
              ),
            ],
      );
    },
  );

  it.effect(
    "applies a same-provider model change on the next turn without unloading the thread",
    () => {
      const t1 = Thread.ref("same-provider-model-change");
      const nextCodexModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      };
      return story(
        Story.runningTurn(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.setModel(t1, nextCodexModel)),
        Story.when(Thread.send(t1, "second on mini")),
        Story.turnStarts(t1, "second on mini", { provider: codex, model: "gpt-5.4-mini" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );
});
