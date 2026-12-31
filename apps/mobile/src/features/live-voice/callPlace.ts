import { useAtomValue } from "@effect/atom-react";
import type { LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NavigationRouteContext } from "@react-navigation/native";
import * as Atom from "effect/reactivity/Atom";
import { use, useSyncExternalStore } from "react";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { isWorkspaceOverlayRoute } from "../layout/workspace-overlay-routes";
import { setStageOpen, useShownStage } from "../threads/shownStage";

/** Where a call shows itself: over the app, on the Stage, or beside its thread's messages. */
export type CallPlace = "call" | "stage" | "chat";

/** Where the user lands when the Stage closes. */
const homeAtom = Atom.make<Exclude<CallPlace, "stage">>("call").pipe(Atom.keepAlive);

/** The user's choice for the Stage and the chat. The Call view always has the controls. */
export const areControlsOpenAtom = Atom.make(true).pipe(Atom.keepAlive);

export const threadPlaceKey = ({ environmentId, threadId }: LiveVoiceTarget) =>
  scopedThreadKey(environmentId, threadId);

export function setCallPlace(target: LiveVoiceTarget, place: CallPlace) {
  setStageOpen(threadPlaceKey(target), place === "stage");
  if (place !== "stage") appAtomRegistry.set(homeAtom, place);
}

/** A call starts in its own view, with its controls open wherever the user goes from there. */
export function beginCallPlace(target: LiveVoiceTarget) {
  setCallPlace(target, "call");
  appAtomRegistry.set(areControlsOpenAtom, true);
}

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
export function useCallPlace(target: LiveVoiceTarget | undefined) {
  const key = target === undefined ? null : threadPlaceKey(target);
  const isShown = useSyncExternalStore(subscribeRoute, shownThreadKey) === key && key !== null;
  const home = useAtomValue(homeAtom);
  const stage = useShownStage(isShown ? key : null);
  const place: CallPlace | null = !isShown ? null : stage?.isOpen ? "stage" : home;
  return { place, hasStage: stage !== null };
}
