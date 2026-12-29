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
import { MOVE_REFUSALS, MOVE_WORDS } from "../liveVoiceMove.ts";
import { asksWhichModel, modelSwitchRequest } from "../liveVoiceModelSwitch.ts";
import {
  makeLiveVoiceRouter,
  type PendingVoiceChoice,
  type RoutingAction,
} from "../liveVoiceRouter.ts";
import { mayMoveCall } from "../liveVoiceThreadMatch.ts";
import type { StreamingVoiceOutput } from "./streamingVoiceOutput.ts";
import {
  confirmationId,
  type CallPosition,
  type SpokenRequest,
  type StreamingVoiceTurns,
} from "./streamingVoiceTurns.ts";

const ROUTING_TIMEOUT_MS = 600;
/** How long "Did you mean …?" waits for a yes, as on a Codex call. */
const QUESTION_WAIT_MS = 30_000;
/** More than anyone leaves unanswered by talking on. */
const MAX_WAITING_REQUESTS = 100;

export type MoveTarget = { readonly toThreadId: ThreadId } | { readonly query: string };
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
      readonly proposed?: PendingVoiceChoice;
      /** What else was asked for in the same breath. */
      readonly more?: string | undefined;
    }
  | "handled"
  | "agent";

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
    /** Whether Decisions can be asked. */
    readonly canDecide: Effect.Effect<boolean>;
    readonly findThread: (
      request: string,
      exactTitleOnly: boolean,
    ) => Effect.Effect<ThreadId | undefined>;
    readonly switchThread: (
      target: MoveTarget,
      asker: MoveAsker,
    ) => Effect.Effect<LiveVoiceSwitchThreadResult, LiveVoiceRpcError>;
    /** Called once more requests wait than this call will ever get answered. */
    readonly onOverload: () => void;
  }) {
    const { callId, output, position } = input;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const routeRequest = yield* makeLiveVoiceRouter;
    const scope = yield* Effect.scope;
    const asks = yield* Queue.unbounded<Effect.Effect<void>, Cause.Done>();
    const ending = yield* Deferred.make<"stopped">();
    const stopped = () => Deferred.isDoneUnsafe(ending);
    const made = new Set<MessageId>();
    /** What no thread and no answer of the call itself has taken yet. */
    const waiting = new Set<SpokenRequest>();

    const makeRequest = (text: string, speechEndedAt: number): SpokenRequest => {
      const number = made.size + 1;
      const messageId = liveVoiceHandoffMessageId(position.threadId, `${callId}:${number}`);
      made.add(messageId);
      return { number, messageId, text, speechEndedAt, direct: {} };
    };
    /** What follows "and" in "switch to Markets and check the fees", said at the same time. */
    const makeRest = (text: string, { speechEndedAt }: SpokenRequest) => {
      const rest = makeRequest(text, speechEndedAt);
      waiting.add(rest);
      return rest;
    };

    /** The choice a request can answer, once the question began to be heard. */
    const proposalFor = ({ speechEndedAt }: SpokenRequest): PendingVoiceChoice | undefined => {
      const askedAt = position.question?.firstAudioAt;
      return askedAt !== undefined &&
        speechEndedAt >= askedAt &&
        speechEndedAt - askedAt <= QUESTION_WAIT_MS
        ? position.question?.direct.proposed
        : undefined;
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
      { cut, target }: Extract<RoutingAction, { readonly kind: "thread" }>,
    ): Effect.fn.Return<Answer> {
      if (target === null) return { words: MOVE_WORDS.declined };
      const from = position.threadId;
      let movedTo: ThreadId | undefined;
      let rest: SpokenRequest | undefined;
      const switched = yield* Effect.raceFirst(
        input
          .switchThread(target, {
            type: "spoken",
            accept: (words, threadId) => {
              movedTo = threadId;
              request.direct.confirmation = words;
              waiting.delete(request);
              rest = cut && makeRest(cut.more, request);
              return request;
            },
          })
          .pipe(Effect.result),
        Deferred.await(ending),
      );
      if (movedTo !== undefined) {
        yield* saveRow(from, request.messageId, "user", cut?.said ?? request.text);
        const words = request.direct.confirmation ?? "";
        yield* saveRow(movedTo, confirmationId(request), "assistant", words);
        if (rest !== undefined) yield* handle(rest);
        return "handled";
      }
      if (switched === "stopped" || stopped()) {
        // No agent can move a call that is over. The next one asks the user to say it again.
        yield* saveRow(from, request.messageId, "user", request.text);
        return "handled";
      }
      if (switched._tag === "Failure") return { words: switched.failure.message };
      const { candidates, status, thread } = switched.success;
      if (status === "already-there" && thread !== undefined)
        return { words: MOVE_WORDS.alreadyThere(thread.title), more: cut?.more };
      // It was there when it was found, or when the call asked about it.
      if (status === "not-found" && "toThreadId" in target) return { words: MOVE_REFUSALS.gone };
      const [candidate] = candidates ?? [];
      return status === "unsure" && candidate !== undefined
        ? {
            words: MOVE_WORDS.unsure(candidate.title),
            proposed: { kind: "thread", threadId: candidate.threadId },
          }
        : "agent";
    });

    const route = Effect.fn("StreamingVoice.route")(function* (
      request: SpokenRequest,
      proposed: PendingVoiceChoice | undefined,
      canDecide: boolean,
    ): Effect.fn.Return<Answer> {
      const { threadId } = position;
      const turns = input.turns();
      const started = yield* Clock.currentTimeMillis;
      const isHere = () => !stopped() && position.threadId === threadId;
      const routed = stopped()
        ? "stopped"
        : yield* Effect.raceFirst(
            routeRequest({
              threadId,
              request: request.text,
              timeoutMs: ROUTING_TIMEOUT_MS,
              fast: canDecide,
              pending: proposed,
              modelSwitch: {
                commandId: CommandId.make(
                  `live-voice:model:${threadId}:${callId}:${request.number}`,
                ),
                isCurrent: isHere,
              },
              threadSwitch: {
                isCurrent: isHere,
                find: input.findThread,
                takesMore: true,
              },
            }),
            Deferred.await(ending),
          );
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      const action = routed === "stopped" ? undefined : routed.action;
      const log = (route: string, status: string) =>
        Effect.logInfo("streaming_voice.handoff.routed", {
          callId,
          turn: request.number,
          route,
          action: routed === "stopped" ? null : routed.details.selectedAction,
          status,
          elapsedMs,
        });
      if (action?.kind === "thread") {
        const answer = yield* switchThread(request, action);
        yield* log(
          answer === "agent" ? "agent_only" : "thread_only",
          request.direct.confirmation !== undefined ? "moved" : stopped() ? "stopped" : "stayed",
        );
        return answer;
      }
      if (action?.kind === "model") {
        const model = yield* turns.betweenWrites(
          Effect.gen(function* () {
            if (!isHere()) return undefined;
            const result = yield* action.apply;
            if (result.pick && isHere()) {
              turns.selectModel(result.pick);
              const { commandId, selection } = result.pick;
              output.send({ type: "model-pick", threadId, pick: { commandId, selection } });
            }
            return result;
          }),
        );
        if (model === undefined) return "agent";
        yield* log(model.followUp ? "both" : "model_only", "applied");
        return {
          words: model.confirmation,
          ...(model.pending ? { proposed: { kind: "model", pick: model.pending } as const } : {}),
          more: model.followUp,
        };
      }
      // A decision about the Stage of a thread that the call has left meanwhile is out of date.
      const stage =
        !stopped() && position.threadId === threadId && action?.kind === "stage"
          ? action
          : undefined;
      const applied = stage
        ? yield* stage.apply.pipe(
            Effect.result,
            Effect.catchDefect(() => Effect.undefined),
          )
        : undefined;
      const isApplied = applied?._tag === "Success";
      const words = isApplied ? (stage?.confirmation ?? null) : null;
      const status =
        stage !== undefined && !isApplied
          ? applied?._tag === "Failure" && applied.failure._tag === "StageChangedError"
            ? "stale_revision"
            : "stage_error"
          : routed === "stopped" || (stopped() && stage === undefined)
            ? "stopped"
            : routed.details.decisionsStatus;
      // Without Decisions, only what sounds like a move gets here.
      if (canDecide)
        yield* log(!isApplied ? "agent_only" : words === null ? "both" : "stage_only", status);
      return words === null ? "agent" : { words };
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

    const handle: (request: SpokenRequest) => Effect.Effect<void> = Effect.fn(
      "StreamingVoice.handleRequest",
    )(function* (request) {
      // Opens a connection that ended while nobody spoke, so that the answer need not wait for it.
      if (!stopped()) yield* output.connect.pipe(Effect.ignore, Effect.forkIn(scope));
      yield* input.awaitEarlier(position.threadId);
      const canDecide = stopped()
        ? false
        : yield* Effect.raceFirst(input.canDecide, Effect.as(Deferred.await(ending), false));
      // An agent can move the call while the routing setting is read.
      const { threadId } = position;
      const turns = input.turns();
      const proposed = proposalFor(request);
      position.question = undefined;
      const answer =
        canDecide ||
        proposed !== undefined ||
        mayMoveCall(request.text) ||
        asksWhichModel(request.text) ||
        modelSwitchRequest(request.text) !== undefined
          ? yield* route(request, proposed, canDecide).pipe(
              Effect.catchDefect(() =>
                Effect.succeed<Answer>(waiting.has(request) ? "agent" : "handled"),
              ),
            )
          : "agent";
      if (answer === "handled") return;
      if (answer === "agent") return yield* send(request);
      request.direct.confirmation = answer.words;
      if (answer.proposed !== undefined) request.direct.proposed = answer.proposed;
      yield* saveRow(threadId, request.messageId, "user", request.text);
      yield* saveRow(threadId, confirmationId(request), "assistant", answer.words);
      waiting.delete(request);
      if (position.threadId === threadId) yield* turns.confirm(request);
      if (answer.more !== undefined) yield* handle(makeRest(answer.more, request));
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
        if (isLiveVoiceBackchannel(request.text) && proposalFor(request) === undefined) {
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
