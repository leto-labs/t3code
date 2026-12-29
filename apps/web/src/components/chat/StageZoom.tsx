import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { STAGE_SCALE, stepStageScale } from "@t3tools/contracts/stage";
import { useGT } from "gt-react";
import { MinusIcon, PlusIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { isOnStage, selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { arrangeStage, stageEnvironment } from "../../state/stage";
import { Button } from "../ui/button";

export function StageZoom({
  scale,
  onScale,
  className,
}: {
  readonly scale: number;
  readonly onScale: (scale: number) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const percent = Math.round(scale * 100);
  return (
    <div
      role="group"
      aria-label={gt`Zoom`}
      // For a finger each button reaches 44 px, which the gaps keep apart.
      className={cn("flex shrink-0 items-center pointer-coarse:gap-2.5", className)}
    >
      <Button
        variant="ghost-muted"
        size="icon-xs"
        aria-label={gt`Zoom out`}
        disabled={scale <= STAGE_SCALE.min}
        onClick={() => onScale(stepStageScale(scale, "out"))}
      >
        <MinusIcon />
      </Button>
      <Button
        variant="ghost-muted"
        size="xs"
        aria-label={gt`Reset zoom (${{ percent }}%)`}
        disabled={scale === 1}
        onClick={() => onScale(1)}
      >
        <span className="w-9 text-center tabular-nums">{percent}%</span>
      </Button>
      <Button
        variant="ghost-muted"
        size="icon-xs"
        aria-label={gt`Zoom in`}
        disabled={scale >= STAGE_SCALE.max}
        onClick={() => onScale(stepStageScale(scale, "in"))}
      >
        <PlusIcon />
      </Button>
    </div>
  );
}

/** The scale of the Stage for what is on it, and null for what is not. */
export const useStageScale = (threadRef: ScopedThreadRef, surfaceId: string | null) =>
  useRightPanelStore(({ byThreadKey }) => {
    const panel = selectThreadRightPanelState(byThreadKey, threadRef);
    return isOnStage(panel, surfaceId) ? (panel.stage?.scale ?? 1) : null;
  });

/** Sizes a file, diff or page on the Stage, for a connection that may change the Stage. */
export function useStageZoom(threadRef: ScopedThreadRef, surfaceId: string | null) {
  const canEdit = useAtomValue(stageEnvironment.permissionAtom(threadRef.environmentId));
  const scale = useStageScale(threadRef, surfaceId);
  return canEdit && scale !== null ? (
    <StageZoom
      scale={scale}
      onScale={(next) => arrangeStage(threadRef, { scale: next })}
      // In a narrow header the percentage would take the place of the path or the branch.
      className="@max-xl:[&>:nth-child(2)]:hidden"
    />
  ) : null;
}
