import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizeLiveVoiceCommand } from "@t3tools/shared/liveVoiceText";
import * as Effect from "effect/Effect";

import * as StageService from "../stage/StageService.ts";
import * as LiveVoiceDecisions from "./LiveVoiceDecisions.ts";
import {
  asksWhichModel,
  classifiedModelRequest,
  makeLiveVoiceModelSwitch,
  modelSwitchRequest,
  type ModelSwitchAction,
  type PendingModelSwitch,
} from "./liveVoiceModelSwitch.ts";
import {
  asksForNamedThread,
  asksForPreviousThread,
  cutAfterSwitch,
} from "./liveVoiceThreadMatch.ts";

interface ThreadSwitch {
  readonly isCurrent: () => boolean;
  readonly find: (request: string, exactTitleOnly: boolean) => Effect.Effect<ThreadId | undefined>;
  /** Set if the rest of the request can go to the thread the call moves to. */
  readonly takesMore?: true;
}

export type PendingVoiceChoice =
  | { readonly kind: "model"; readonly pick: PendingModelSwitch }
  | { readonly kind: "thread"; readonly threadId: ThreadId };

export type RoutingAction =
  | { readonly kind: "agent" }
  | ModelSwitchAction
  | {
      readonly kind: "stage";
      readonly confirmation: string | null;
      readonly apply: Effect.Effect<number | undefined, StageService.StageError>;
    }
  | {
      readonly kind: "thread";
      /** Null means the user declined a proposed move. */
      readonly target: { readonly toThreadId: ThreadId } | { readonly query: string } | null;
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
  const models = yield* makeLiveVoiceModelSwitch;

  const threadAskedFor = Effect.fn("LiveVoiceRouter.threadAskedFor")(function* (
    threadId: ThreadId,
    request: string,
    threadSwitch: ThreadSwitch,
    exactTitleOnly: boolean,
  ) {
    if (!threadSwitch.isCurrent()) return undefined;
    const goesBack = asksForPreviousThread(request);
    if (!goesBack) {
      const { panes } = yield* stage.get(threadId);
      const open = panes.flatMap(({ items }) => items).map(LiveVoiceDecisions.itemName);
      if (!asksForNamedThread(request, open)) return undefined;
    }
    const found = yield* threadSwitch.find(request, exactTitleOnly);
    return found !== undefined ? { threadId: found } : goesBack ? ("gone" as const) : undefined;
  });

  return Effect.fn("LiveVoiceRouter.route")(function* (input: {
    readonly threadId: ThreadId;
    readonly request: string;
    readonly threadSwitch?: ThreadSwitch;
    readonly timeoutMs?: number;
    readonly fast?: boolean;
    readonly pending: PendingVoiceChoice | undefined;
    readonly modelSwitch: {
      readonly commandId: CommandId;
      readonly isCurrent: () => boolean;
    };
  }): Effect.fn.Return<{
    readonly action: RoutingAction;
    readonly details: LiveVoiceDecisions.DecisionDetails;
  }> {
    const { threadId, request, threadSwitch, timeoutMs, modelSwitch } = input;
    const pending = input.pending?.kind === "thread" ? input.pending.threadId : undefined;
    const command = normalizeLiveVoiceCommand(request);
    const namesModel = /\bmodels?\b/u.test(command);
    const accepts =
      /^(?:(?:yes|yeah|yep|yup)(?:,? (?:switch|that one|go ahead))?|sure|correct|that['’]s right|ok|okay|confirm|do it|go ahead)(?:,? please)?$/u.test(
        command,
      );
    const declines =
      /^(?:nope|nah|no(?:,? (?:thanks|thank you))?|(?:no,? )?(?:not that one|cancel|never mind|forget it|stay here|don[’']t (?:switch|move)))(?:,? please)?$/u.test(
        command,
      );
    const accept = pending !== undefined && accepts;
    const decline = pending !== undefined && declines;
    const modelDetails: LiveVoiceDecisions.DecisionDetails = {
      ...skippedThreadSwitch,
      selectedAction: "switch_model",
      skipReason: "model_match",
    };
    const modelAction = (apply: ModelSwitchAction["apply"], details = modelDetails) => ({
      action: { kind: "model" as const, apply },
      details,
    });
    const pendingModel = input.pending?.kind === "model" ? input.pending.pick : undefined;
    const askName = Effect.succeed({
      confirmation: "Which model?",
      pending: { target: null, followUp: undefined },
    });
    if (pendingModel && declines)
      return modelAction(Effect.succeed({ confirmation: "Keeping this model." }));
    const applyModel = (
      target: NonNullable<PendingModelSwitch["target"]>,
      followUp: string | undefined,
    ) => models.apply(threadId, target, followUp, modelSwitch.commandId, modelSwitch.isCurrent);
    if (pendingModel?.target && accepts)
      return modelAction(applyModel(pendingModel.target, pendingModel.followUp));
    if (asksWhichModel(request)) return modelAction(askName);

    const resolveModel = Effect.fnUntraced(function* (source: "rule" | "answer" | "classified") {
      const byRule = source === "rule";
      const parsed = byRule ? modelSwitchRequest(request) : classifiedModelRequest(request);
      if (!parsed) return undefined;
      let target = yield* models.match(
        threadId,
        parsed.name,
        byRule ? ("partial" in parsed && parsed.partial ? "partial" : "exact") : "classified",
      );
      let followUp = parsed.followUp;
      if (!byRule && followUp !== undefined && target.kind === "none") {
        target = yield* models.match(threadId, request, "classified");
        followUp = undefined;
      }
      if (target.kind !== "match" && target.kind !== "unsure")
        return source === "classified" ? askName : undefined;
      return target.kind === "unsure"
        ? Effect.succeed({
            confirmation: `Did you mean ${target.label}?`,
            pending: { target, followUp },
          })
        : applyModel(target, followUp);
    });
    const plainModel = yield* resolveModel("rule");

    let plain = accept
      ? { threadId: pending }
      : decline || threadSwitch === undefined || namesModel
        ? undefined
        : yield* threadAskedFor(threadId, request, threadSwitch, plainModel !== undefined);
    let cut: ReturnType<typeof cutAfterSwitch>[number] | undefined;
    if (plain === undefined && !decline && threadSwitch?.takesMore === true)
      for (const candidate of cutAfterSwitch(request)) {
        if (/\bmodels?\b/u.test(normalizeLiveVoiceCommand(candidate.said))) continue;
        const asked = yield* threadAskedFor(
          threadId,
          candidate.said,
          threadSwitch,
          plainModel !== undefined,
        );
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

    if (plainModel !== undefined) return modelAction(plainModel);
    if (pendingModel?.target === null) {
      const answer = yield* resolveModel("answer");
      if (answer !== undefined) return modelAction(answer);
    }

    if (threadSwitch === undefined && asksForPreviousThread(request))
      return { action: { kind: "agent" }, details: skippedThreadSwitch };

    if (input.fast === false)
      return {
        action: { kind: "agent" },
        details: {
          ...modelDetails,
          selectedAction: null,
          skipReason: "disabled",
        },
      };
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
      case "switch_model": {
        const resolved = yield* resolveModel("classified");
        if (resolved) return modelAction(resolved, details);
        break;
      }
      case "switch_thread":
        if (threadSwitch !== undefined && !namesModel && !decision.needsAgent)
          return { action: { kind: "thread", target: { query: request } }, details };
    }
    return { action: { kind: "agent" }, details };
  });
});
