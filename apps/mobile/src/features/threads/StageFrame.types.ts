import type { ReactNode } from "react";

export interface StageFrameProps {
  readonly title: string;
  readonly subtitle: string;
  readonly onClose: () => void;
  /** During a call, whose switcher leads away from the Stage. Then a page has no bar of its own. */
  readonly isCompact: boolean;
  readonly children: ReactNode;
}
