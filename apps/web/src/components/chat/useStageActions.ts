import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { StageNavigation } from "@t3tools/contracts/stage";
import { useEffect, type RefObject } from "react";
import { stageEnvironment } from "../../state/stage";
import type { TimelineTurnNavigation } from "./MessagesTimeline";

const loadStageScreenshot = () => import("./stageScreenshot");
const loadStageScroll = () => import("./stageScroll");

export function useStageActions({
  active,
  threadRef: { environmentId, threadId },
  view,
  scrollChat,
  turnNavigationRef,
}: {
  active: boolean;
  threadRef: ScopedThreadRef;
  view: Window;
  scrollChat: (target: Extract<StageNavigation, { direction: string }>) => Promise<boolean>;
  turnNavigationRef: RefObject<TimelineTurnNavigation | null>;
}) {
  const canOperate = useAtomValue(stageEnvironment.permissionAtom(environmentId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe only while this thread owns a visible workspace
  useEffect(() => {
    if (!active || !canOperate) return;
    let stop: (() => void) | undefined;
    const follow = () => {
      stop?.();
      if (view.document.hidden) return;
      stop = stageEnvironment.followActions({ environmentId, threadId }, async (action, signal) => {
        if (action.kind === "screenshot") {
          const { captureStage } = await loadStageScreenshot();
          return captureStage(view, action.target, signal);
        }
        const { target } = action;
        if ("direction" in target) {
          if (target.pane !== undefined) {
            const { scrollStagePane } = await loadStageScroll();
            return scrollStagePane(view, target.pane, target);
          }
          turnNavigationRef.current?.clearJump();
          return (await scrollChat(target))
            ? { kind: "scroll", direction: target.direction }
            : { kind: "error", reason: "unavailable" };
        }
        const snippet = await turnNavigationRef.current?.jump(target.messageId, signal);
        return snippet == null
          ? { kind: "error", reason: "missing-message" }
          : { kind: "jump", messageId: target.messageId, snippet };
      });
    };
    follow();
    view.document.addEventListener("visibilitychange", follow);
    return () => {
      view.document.removeEventListener("visibilitychange", follow);
      stop?.();
    };
  }, [active, canOperate, environmentId, threadId, view, scrollChat, turnNavigationRef]);
}
