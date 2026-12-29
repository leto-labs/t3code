import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizeLiveVoiceCommand } from "@t3tools/shared/liveVoiceText";
import * as Effect from "effect/Effect";

import * as StageService from "../stage/StageService.ts";
import * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";
import {
  asksForNamedThread,
  asksForPreviousThread,
  cutAfterSwitch,
} from "./liveVoiceThreadMatch.ts";

interface ThreadSwitch {
  readonly pendingThreadId: ThreadId | undefined;
  readonly isCurrent: () => boolean;
  readonly find: (request: string) => Effect.Effect<ThreadId | undefined>;
  /** Set if the rest of "switch to Markets and check the fees" can go to the other thread. */
  readonly takesMore?: true;
}

export type RoutingAction =
  | { readonly kind: "agent" }
  | {
      readonly kind: "stage";
      readonly confirmation: string | null;
      readonly apply: Effect.Effect<number | undefined, StageService.StageError>;
    }
  | {
      readonly kind: "thread";
      /** Null means the user declined a proposed move. */
      readonly target: { readonly toThreadId: ThreadId } | { readonly query: string } | null;
      /** The request itself, and what else was asked for in the same breath. */
      readonly cut?: { readonly said: string; readonly more: string };
    };

const skippedThreadSwitch: LiveVoiceDecisions.DecisionDetails = {
  decisionsEnabled: false,
  decisionsStatus: "skipped",
  decisionsLatencyMs: null,
  selectedAction: "switch_thread",
  actionConfidence: null,
  needsAgentProbability: null,
  skipReason: "thread_switch_unavailable",
};

export const makeLiveVoiceRouter = Effect.gen(function* () {
  const stage = yield* StageService.StageService;
  const decisions = yield* LiveVoiceDecisions.LiveVoiceDecisions;

  const threadAskedFor = Effect.fn("LiveVoiceRouter.threadAskedFor")(function* (
    threadId: ThreadId,
    request: string,
    threadSwitch: ThreadSwitch,
  ) {
    if (!threadSwitch.isCurrent()) return undefined;
    const goesBack = asksForPreviousThread(request);
    if (!goesBack) {
      const { panes } = yield* stage.get(threadId);
      const open = panes.flatMap(({ items }) => items).map(LiveVoiceDecisions.itemName);
      if (!asksForNamedThread(request, open)) return undefined;
    }
    const found = yield* threadSwitch.find(request);
    return found !== undefined ? { threadId: found } : goesBack ? ("gone" as const) : undefined;
  });

  return Effect.fn("LiveVoiceRouter.route")(function* (input: {
    readonly threadId: ThreadId;
    readonly request: string;
    readonly threadSwitch?: ThreadSwitch;
    readonly timeoutMs?: number;
  }): Effect.fn.Return<{
    readonly action: RoutingAction;
    readonly details: LiveVoiceDecisions.DecisionDetails;
  }> {
    const { threadId, request, threadSwitch, timeoutMs } = input;
    const pending = threadSwitch?.pendingThreadId;
    const command = normalizeLiveVoiceCommand(request);
    const accept =
      pending !== undefined &&
      /^(?:(?:yes|yeah|yep|yup)(?:,? (?:switch|that one|go ahead))?|sure|correct|that['’]s right|ok|okay|confirm|do it|go ahead)(?:,? please)?$/u.test(
        command,
      );
    const decline =
      pending !== undefined &&
      /^(?:nope|nah|no(?:,? (?:thanks|thank you))?|(?:no,? )?(?:not that one|cancel|never mind|stay here|don[’']t (?:switch|move)))(?:,? please)?$/u.test(
        command,
      );
    let plain = accept
      ? { threadId: pending }
      : decline || threadSwitch === undefined
        ? undefined
        : yield* threadAskedFor(threadId, request, threadSwitch);
    let cut: ReturnType<typeof cutAfterSwitch>[number] | undefined;
    if (plain === undefined && !decline && threadSwitch?.takesMore === true)
      for (const candidate of cutAfterSwitch(request)) {
        const asked = yield* threadAskedFor(threadId, candidate.said, threadSwitch);
        if (asked === undefined || asked === "gone") continue;
        plain = asked;
        cut = candidate;
        break;
      }
    if (plain !== undefined || decline) {
      return {
        action:
          plain === "gone"
            ? { kind: "agent" }
            : {
                kind: "thread",
                target: plain === undefined ? null : { toThreadId: plain.threadId },
                ...(cut === undefined ? {} : { cut }),
              },
        details: {
          decisionsEnabled: false,
          decisionsStatus: "skipped",
          decisionsLatencyMs: null,
          selectedAction: "switch_thread",
          actionConfidence: null,
          needsAgentProbability: null,
          skipReason:
            accept || decline
              ? "confirmation"
              : plain === "gone"
                ? "no_previous_thread"
                : "thread_match",
        },
      };
    }

    if (threadSwitch === undefined && asksForPreviousThread(request))
      return { action: { kind: "agent" }, details: skippedThreadSwitch };

    const decide = decisions.decide(threadId, request);
    const { decision, details } = yield* timeoutMs === undefined
      ? decide
      : decide.pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              Effect.succeed({
                decision: null,
                details: {
                  decisionsEnabled: true,
                  decisionsStatus: "timeout" as const,
                  decisionsLatencyMs: timeoutMs,
                  selectedAction: null,
                  actionConfidence: null,
                  needsAgentProbability: null,
                  skipReason: "timeout",
                },
              }),
          }),
        );
    switch (decision?.kind) {
      case "stage":
        return {
          action: {
            kind: "stage",
            apply: decision.apply,
            confirmation: decision.needsAgent ? null : decision.confirmation,
          },
          details,
        };
      case "switch_thread":
        if (threadSwitch !== undefined && !decision.needsAgent)
          return { action: { kind: "thread", target: { query: request } }, details };
    }
    return { action: { kind: "agent" }, details };
  });
});
