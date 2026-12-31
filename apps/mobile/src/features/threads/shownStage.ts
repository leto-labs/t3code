import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";

interface ShownStage {
  readonly threadKey: string;
  readonly isOpen: boolean;
}

/** The Stage of the thread on screen, while it has something to show. */
const shownStageAtom = Atom.make<ShownStage | null>(null).pipe(Atom.keepAlive);

export const useShownStage = (threadKey: string | null) =>
  useAtomValue(shownStageAtom, (stage) =>
    stage !== null && stage.threadKey === threadKey ? stage : null,
  );

export const useIsStageOpen = (threadKey: string | null) =>
  useShownStage(threadKey)?.isOpen === true;

export function isStageOpen(threadKey: string) {
  const stage = appAtomRegistry.get(shownStageAtom);
  return stage?.threadKey === threadKey && stage.isOpen;
}

export function showStage(threadKey: string, isOpen: boolean) {
  appAtomRegistry.update(shownStageAtom, (stage) =>
    stage?.threadKey === threadKey && stage.isOpen === isOpen ? stage : { threadKey, isOpen },
  );
}

/** Opens or closes what the thread on screen has on its Stage. */
export function setStageOpen(threadKey: string, isOpen: boolean) {
  appAtomRegistry.update(shownStageAtom, (stage) =>
    stage?.threadKey === threadKey ? { threadKey, isOpen } : stage,
  );
}

export function forgetStage(threadKey: string) {
  appAtomRegistry.update(shownStageAtom, (stage) =>
    stage?.threadKey === threadKey ? null : stage,
  );
}
