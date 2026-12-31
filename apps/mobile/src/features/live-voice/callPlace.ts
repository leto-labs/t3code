import type { LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NavigationRouteContext } from "@react-navigation/native";
import { use, useSyncExternalStore } from "react";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { isWorkspaceOverlayRoute } from "../layout/workspace-overlay-routes";
import { useShownStage } from "../threads/shownStage";

/** Where a call shows itself: on the Stage, or beside its thread's messages. */
export type CallPlace = "stage" | "chat";

const threadPlaceKey = ({ environmentId, threadId }: LiveVoiceTarget) =>
  scopedThreadKey(environmentId, threadId);

const subscribeRoute = (listener: () => void) => rootNavigationRef.addListener("state", listener);

/** The page or sheet on top. */
function shownRoute() {
  const state = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
  return state?.routes[state.index];
}

function shownThreadKey(): string | null {
  const route = shownRoute();
  if (route?.name !== "Thread") return null;
  const { environmentId, threadId } = (route.params ??
    {}) as ReactNavigation.RootParamList["Thread"] & {};
  if (typeof environmentId !== "string" || typeof threadId !== "string") return null;
  return scopedThreadKey(EnvironmentId.make(environmentId), ThreadId.make(threadId));
}

/** Whether nothing lies over the page that this is drawn in, or over the workspace's shell. */
export function useIsOnTop(): boolean {
  const key = use(NavigationRouteContext)?.key;
  return useSyncExternalStore(subscribeRoute, () => {
    const route = shownRoute();
    if (route === undefined) return false;
    return key === undefined ? !isWorkspaceOverlayRoute(route.name) : route.key === key;
  });
}

/** Null while the user is anywhere but on the call's thread. */
export function useCallPlace(target: LiveVoiceTarget | undefined): CallPlace | null {
  const key = target === undefined ? null : threadPlaceKey(target);
  const isShown = useSyncExternalStore(subscribeRoute, shownThreadKey) === key && key !== null;
  const stage = useShownStage(isShown ? key : null);
  return !isShown ? null : stage?.isOpen ? "stage" : "chat";
}
