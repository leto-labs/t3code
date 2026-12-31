import type { ReactNode } from "react";

export interface StageFrameProps {
  readonly title: string;
  readonly subtitle: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}
