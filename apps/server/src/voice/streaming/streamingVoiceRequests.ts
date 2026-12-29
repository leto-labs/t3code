import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  liveVoiceHandoffMessageId,
  type LiveVoiceRpcError,
  type LiveVoiceSwitchThreadResult,
} from "@t3tools/contracts/liveVoice";
import type * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isLiveVoiceBackchannel } from "@t3tools/shared/liveVoiceText";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type { LiveVoiceDecision, VoiceSwitch } from "../LiveVoiceDecisions.ts";
import type { SpokenModel } from "../liveVoiceModels.ts";
import { MOVE_REFUSALS, MOVE_WORDS } from "../liveVoiceMove.ts";
import { makeLiveVoiceRouter, switchedNote } from "../liveVoiceRouter.ts";
import type { StreamingVoiceOutput } from "./streamingVoiceOutput.ts";
import {
  confirmationId,
  type CallPosition,
  type SpokenRequest,
  type StreamingVoiceTurns,
} from "./streamingVoiceTurns.ts";

const ROUTING_TIMEOUT_MS = 600;
/** More than anyone leaves unanswered by talking on. */
const MAX_WAITING_REQUESTS = 100;

/** What asked for a move: something said on the call, or the request that an agent works on. */
export type MoveAsker =
  | {
      readonly type: "spoken";
      /** Runs in the same step as the move, and returns the request that `words` answer. */
      readonly accept: (words: string, threadId: ThreadId) => SpokenRequest;
    }
  | { readonly type: "agent"; readonly messageId: MessageId | undefined };

/** What to say to a request without the agent, "handled" when nothing is left to do, or "agent". */
type Answer =
  | {
      readonly words: string;
      /** What it asks for besides. */
      readonly left?: VoiceSwitch | undefined;
    }
  | "handled"
  | "agent";

interface Route {
  /** The thread that the request was made on, or that the call has moved to for it. */
  readonly threadId: ThreadId;
  readonly log: (route: string, status: string) => Effect.Effect<void>;
}

/** What a request still asks for once this part of it is done. */
const leftOf = (decision: VoiceSwitch, done: "toThreadId" | "model"): VoiceSwitch | undefined => {
  const left = { ...decision, [done]: undefined };
  return left.model !== undefined || left.needsAgent ? left : undefined;
};

/**
 * What the user says on a call, one request after the other. Each goes to the thread the call is on
 * when its turn comes, so that whatever follows "switch to Markets" is for Markets.
 */
export const makeStreamingVoiceRequests = Effect.fn("StreamingVoice.makeRequests")(
  function* (input: {
    readonly callId: string;
    readonly output: StreamingVoiceOutput;
    readonly position: CallPosition;
    /** Those of the thread the call is on. */
    readonly turns: () => StreamingVoiceTurns;
    /** Outlives the call, since what was said on it is sent in any case. */
    readonly requestScope: Scope.Scope;
    /** Held for each thread while something is sent there, by whichever call. */
    readonly sending: KeyedLock.KeyedLock<ThreadId>;
    /** Waits until the calls that ended on a thread before this one have sent all that was said. */
    readonly awaitEarlier: (threadId: ThreadId) => Effect.Effect<void>;
    readonly switchThread: (
      toThreadId: ThreadId,
      asker: MoveAsker,
    ) => Effect.Effect<LiveVoiceSwitchThreadResult, LiveVoiceRpcError>;
    /** Called once more requests wait than this call will ever get answered. */
    readonly onOverload: () => void;
  }) {
    const { callId, output, position } = input;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const router = yield* makeLiveVoiceRouter;
    const scope = yield* Effect.scope;
    const asks = yield* Queue.unbounded<Effect.Effect<void>, Cause.Done>();
    const ending = yield* Deferred.make<"stopped">();
    const stopped = () => Deferred.isDoneUnsafe(ending);
    const made = new Set<MessageId>();
    /** What no thread and no answer of the call itself has taken yet. */
    const waiting = new Set<SpokenRequest>();

    const makeRequest = (text: string, speechEndedAt: number, note?: string): SpokenRequest => {
      const number = made.size + 1;
      const messageId = liveVoiceHandoffMessageId(position.threadId, `${callId}:${number}`);
      made.add(messageId);
      return { number, messageId, text, speechEndedAt, note, direct: {} };
    };
    /** The same words again, for what they ask for besides the switch that `words` told of. */
    const makeRest = ({ note, speechEndedAt, text }: SpokenRequest, words: string) => {
      const notes = [note, switchedNote(words)].filter((note) => note !== undefined);
      const rest = makeRequest(text, speechEndedAt, notes.join("\n"));
      waiting.add(rest);
      return rest;
    };

    const saveRow = (
      threadId: ThreadId,
      messageId: MessageId,
      role: "user" | "assistant",
      text: string,
    ) =>
      threads
        .dispatch({
          type: "voice.transcript.append",
          commandId: CommandId.make(`${messageId}:transcript`),
          threadId,
          messageId,
          role,
          text,
        })
        .pipe(
          Effect.asVoid,
          Effect.catchCause(() =>
            Effect.logWarning("Streaming voice could not save a transcript row.", { callId }),
          ),
        );

    /** Moves the call, or says why it stays. */
    const switchThread = Effect.fn("StreamingVoice.switchThread")(function* (
      request: SpokenRequest,
      toThreadId: ThreadId,
      left: VoiceSwitch | undefined,
      log: Route["log"],
    ): Effect.fn.Return<Answer> {
      const from = position.threadId;
      let movedTo: ThreadId | undefined;
      let rest: SpokenRequest | undefined;
      const switched = yield* Effect.raceFirst(
        input
          .switchThread(toThreadId, {
            type: "spoken",
            accept: (words, threadId) => {
              movedTo = threadId;
              request.direct.confirmation = words;
              waiting.delete(request);
              rest = left && makeRest(request, words);
              return request;
            },
          })
          .pipe(Effect.result),
        Deferred.await(ending),
      );
      if (movedTo !== undefined) {
        yield* log(left === undefined ? "thread_only" : "both", "moved");
        yield* saveRow(from, request.messageId, "user", request.text);
        const words = request.direct.confirmation ?? "";
        yield* saveRow(movedTo, confirmationId(request), "assistant", words);
        if (rest !== undefined && left !== undefined)
          yield* act(rest, left, { threadId: movedTo, log });
        return "handled";
      }
      yield* log("thread_only", stopped() ? "stopped" : "stayed");
      if (switched === "stopped" || stopped()) {
        // No agent can move a call that is over. The next one asks the user to say it again.
        yield* saveRow(from, request.messageId, "user", request.text);
        return "handled";
      }
      if (switched._tag === "Failure") return { words: switched.failure.message };
      const { status, thread } = switched.success;
      return status === "already-there" && thread !== undefined
        ? { words: MOVE_WORDS.alreadyThere(thread.title), left }
        : { words: MOVE_REFUSALS.gone };
    });

    const switchModel = Effect.fn("StreamingVoice.switchModel")(function* (
      { number }: SpokenRequest,
      model: SpokenModel,
      left: VoiceSwitch | undefined,
      { log, threadId }: Route,
    ): Effect.fn.Return<Answer> {
      const turns = input.turns();
      const isHere = () => !stopped() && position.threadId === threadId;
      const commandId = CommandId.make(`live-voice:model:${threadId}:${callId}:${number}`);
      const switched = yield* turns.betweenWrites(
        Effect.gen(function* () {
          if (!isHere()) return undefined;
          const result = yield* router.applyModel(threadId, model, commandId, isHere);
          if (result.pick && isHere()) {
            turns.selectModel(result.pick);
            const { selection } = result.pick;
            output.send({ type: "model-pick", threadId, pick: { commandId, selection } });
          }
          return result;
        }),
      );
      if (switched === undefined) return "agent";
      const { pick, words } = switched;
      yield* log(pick && left ? "both" : "model_only", pick ? "applied" : "refused");
      return { words, left: pick && left };
    });

    /** Does what the call can do itself. */
    const answer = Effect.fn("StreamingVoice.answer")(function* (
      request: SpokenRequest,
      decision: LiveVoiceDecision,
      route: Route,
    ): Effect.fn.Return<Answer> {
      const { log, threadId } = route;
      if (decision.kind === "switch") {
        const { model, toThreadId } = decision;
        if (toThreadId !== undefined)
          return yield* switchThread(request, toThreadId, leftOf(decision, "toThreadId"), log);
        return model === undefined
          ? "agent"
          : yield* switchModel(request, model, leftOf(decision, "model"), route);
      }
      // A decision about the Stage of a thread that the call has left meanwhile is out of date.
      if (stopped() || position.threadId !== threadId) {
        yield* log("agent_only", stopped() ? "stopped" : "moved");
        return "agent";
      }
      const applied = yield* decision.apply.pipe(
        Effect.result,
        Effect.catchDefect(() => Effect.undefined),
      );
      if (applied?._tag !== "Success") {
        const isStale = applied?.failure._tag === "StageChangedError";
        yield* log("agent_only", isStale ? "stale_revision" : "stage_error");
        return "agent";
      }
      yield* log(decision.needsAgent ? "both" : "stage_only", "ok");
      return decision.needsAgent ? "agent" : { words: decision.confirmation };
    });

    /** Sends a request once nothing that was said earlier is still on its way to its thread. */
    const send = Effect.fn("StreamingVoice.sendRequest")(function* (request: SpokenRequest) {
      while (true) {
        const { threadId } = position;
        yield* input.awaitEarlier(threadId);
        const isSent = yield* input.sending.withLock(
          threadId,
          Effect.suspend(() => {
            // An agent can move the call at any time.
            if (position.threadId !== threadId) return Effect.succeed(false);
            waiting.delete(request);
            return input
              .turns()
              .send(request)
              .pipe(
                Effect.flatMap((isSent) =>
                  isSent ? Effect.void : saveRow(threadId, request.messageId, "user", request.text),
                ),
                Effect.as(true),
              );
          }),
        );
        if (isSent) return;
      }
    });

    /** Does what the call can do itself, and leaves the rest to the agent of the thread it is on then. */
    const act: (
      request: SpokenRequest,
      decision: LiveVoiceDecision | null,
      route: Route,
    ) => Effect.Effect<void> = Effect.fnUntraced(function* (request, decision, route) {
      const { threadId } = route;
      const answered =
        decision === null
          ? "agent"
          : yield* answer(request, decision, route).pipe(
              Effect.catchDefect(() =>
                Effect.succeed<Answer>(waiting.has(request) ? "agent" : "handled"),
              ),
            );
      if (answered === "handled") return;
      if (answered === "agent") return yield* send(request);
      const { left, words } = answered;
      const rest = left && makeRest(request, words);
      request.direct.confirmation = words;
      // The agent's prompt shows it too, and so does the thread that the call has left for it.
      if (request.note === undefined && left?.needsAgent !== true)
        yield* saveRow(threadId, request.messageId, "user", request.text);
      yield* saveRow(threadId, confirmationId(request), "assistant", words);
      waiting.delete(request);
      if (position.threadId === threadId) yield* input.turns().confirm(request);
      if (rest !== undefined && left !== undefined) yield* act(rest, left, route);
    });

    const handle = Effect.fn("StreamingVoice.handleRequest")(function* (request: SpokenRequest) {
      // Opens a connection that ended while nobody spoke, so that the answer need not wait for it.
      if (!stopped()) yield* output.connect.pipe(Effect.ignore, Effect.forkIn(scope));
      yield* input.awaitEarlier(position.threadId);
      const { previousThreadId, threadId } = position;
      const started = yield* Clock.currentTimeMillis;
      const routed = stopped()
        ? undefined
        : yield* Effect.raceFirst(
            router.route({
              threadId,
              previousThreadId,
              request: request.text,
              timeoutMs: ROUTING_TIMEOUT_MS,
            }),
            Effect.as(Deferred.await(ending), undefined),
          );
      const log = Effect.fnUntraced(function* (route: string, status: string) {
        yield* Effect.logInfo("streaming_voice.handoff.routed", {
          callId,
          turn: request.number,
          route,
          action: routed?.details.selectedAction ?? null,
          status,
          elapsedMs: (yield* Clock.currentTimeMillis) - started,
        });
      });
      const decision = routed?.decision ?? null;
      // Nothing was asked while Decisions is off.
      if (decision === null && routed?.details.decisionsLatencyMs !== null)
        yield* log("agent_only", routed?.details.decisionsStatus ?? "stopped");
      yield* act(request, decision, { threadId, log });
    });

    const enqueue = (work: Effect.Effect<void>) => {
      Queue.offerUnsafe(
        asks,
        work.pipe(
          // Causes can quote what was said, so this names only the kind of failure.
          Effect.catchCause((cause) =>
            Effect.logWarning("Streaming voice could not handle a request.", {
              callId,
              error: Cause.hasInterruptsOnly(cause) ? "Interrupted" : "Defect",
            }),
          ),
        ),
      );
    };

    const asking = yield* Queue.take(asks).pipe(
      Effect.flatten,
      Effect.forever,
      Effect.catchIf(Cause.isDone, () => Effect.void),
      Effect.forkIn(input.requestScope),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => Queue.endUnsafe(asks)));

    return {
      /**
       * Takes a finished sentence, before anyone hears that it is finished. Nothing in here waits, so
       * that no end of the call can come in between. Returns the id of its row, unless it is only a
       * sound, such as "[cough]".
       */
      hear: Effect.fnUntraced(function* (said: string, speechEndedAt: number) {
        if (!/[\p{L}\p{N}]/u.test(said.replace(/\[[^\]]*\]?/gu, ""))) return undefined;
        const request = makeRequest(said.trim(), speechEndedAt);
        if (isLiveVoiceBackchannel(request.text)) {
          const { threadId } = position;
          const answers = yield* output.isMidSpeech.pipe(
            Effect.map((isMid) => {
              // The end of the call, or a move, also ends the speech that it was said over.
              const isAnswer = !isMid && !stopped() && position.threadId === threadId;
              if (isAnswer) waiting.add(request);
              return isAnswer;
            }),
            Effect.forkIn(scope, { startImmediately: true }),
          );
          enqueue(
            Effect.flatMap(Fiber.join(answers), (isAnswer) =>
              isAnswer ? handle(request) : Effect.void,
            ),
          );
        } else {
          waiting.add(request);
          enqueue(handle(request));
        }
        if (
          Math.max(waiting.size + input.turns().openCount(), Queue.sizeUnsafe(asks)) >
          MAX_WAITING_REQUESTS
        )
          input.onOverload();
        return request.messageId;
      }),
      /** Goes on with what earlier calls asked a thread. Only once the call is on its own. */
      resume: (turns: StreamingVoiceTurns) => {
        for (const turn of turns.owed)
          enqueue(
            Effect.suspend(() => input.awaitEarlier(position.threadId)).pipe(
              Effect.andThen(turns.resume(turn)),
            ),
          );
      },
      waiting: (): ReadonlyArray<SpokenRequest> => Array.from(waiting),
      owns: (messageId: MessageId) => made.has(messageId),
      stopAccepting: () => {
        Deferred.doneUnsafe(ending, Effect.succeed("stopped"));
        Queue.endUnsafe(asks);
      },
      /** Done once everything that was said has been sent. */
      finished: Effect.asVoid(Fiber.await(asking)),
    };
  },
);

export type StreamingVoiceRequests = Effect.Success<ReturnType<typeof makeStreamingVoiceRequests>>;
