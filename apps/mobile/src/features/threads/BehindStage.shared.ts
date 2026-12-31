import * as Atom from "effect/reactivity/Atom";
import type { ReactNode } from "react";

export interface BehindStageProps {
  readonly className?: string;
  readonly children: ReactNode;
}

export const isCoveredAtom = Atom.make(false).pipe(Atom.keepAlive);
