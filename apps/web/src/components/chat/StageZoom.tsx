import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { STAGE_SCALE, stageScale, stepStageScale } from "@t3tools/contracts/stage";
import { useGT } from "gt-react";
import { MinusIcon, PinIcon, PlusIcon } from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { cn } from "~/lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { stageEnvironment, zoomStagePanes } from "../../state/stage";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function StageZoom({
  scale,
  onScale,
  onReset,
  isAlone = false,
  onAlone,
  className,
}: {
  readonly scale: number;
  readonly onScale: (scale: number) => void;
  /** Where the way back is to another scale than 1. */
  readonly onReset?: (() => void) | undefined;
  /** Whether the pane has a zoom of its own, which these controls then change. */
  readonly isAlone?: boolean | undefined;
  readonly onAlone?: ((alone: boolean) => void) | undefined;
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
      {onAlone ? (
        <SharedTooltipTrigger
          label={gt`Zoom only this pane`}
          render={
            <Button
              variant={isAlone ? "secondary" : "ghost-muted"}
              size="icon-xs"
              aria-label={gt`Zoom only this pane`}
              aria-pressed={isAlone}
              // Two icons side by side need a wider gap for that.
              className="pointer-coarse:mr-1.5"
              onClick={() => onAlone(!isAlone)}
            />
          }
        >
          <PinIcon />
        </SharedTooltipTrigger>
      ) : null}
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
        data-zoom-percent
        aria-label={gt`Reset zoom (${{ percent }}%)`}
        disabled={scale === 1 && !onReset}
        onClick={onReset ?? (() => onScale(1))}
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

/** The scale of the pane that something on the Stage is in, and null for what is not on it. */
export const useStageScale = (threadRef: ScopedThreadRef, surfaceId: string | null) =>
  useStagePaneZoom(threadRef, surfaceId)?.scale ?? null;

/** How the pane of something on the Stage is zoomed, and what its zoom controls do. */
export function useStagePaneZoom(threadRef: ScopedThreadRef, surfaceId: string | null) {
  const zoom = useRightPanelStore(
    useShallow(({ byThreadKey }) => {
      const { stage } = selectThreadRightPanelState(byThreadKey, threadRef);
      const pane = stage?.panes.find(({ items }) => items.some(({ id }) => id === surfaceId));
      if (!stage || !pane) return null;
      const isAlone = pane.scale !== undefined;
      return {
        paneIndex: pane.paneIndex,
        scale: stageScale(stage, pane),
        isAlone,
        canBeAlone: isAlone || stage.panes.length > 1,
      };
    }),
  );
  if (!zoom) return null;
  const { paneIndex, scale, isAlone, canBeAlone } = zoom;
  return {
    scale,
    isAlone,
    onScale: (next: number) => zoomStagePanes(threadRef, next, isAlone ? paneIndex : undefined),
    onAlone: canBeAlone
      ? (alone: boolean) => zoomStagePanes(threadRef, alone ? scale : undefined, paneIndex)
      : undefined,
  };
}

/** Sizes a file, diff or page on the Stage, for a connection that may change the Stage. */
export function useStageZoom(threadRef: ScopedThreadRef, surfaceId: string | null) {
  const canEdit = useAtomValue(stageEnvironment.permissionAtom(threadRef.environmentId));
  const zoom = useStagePaneZoom(threadRef, surfaceId);
  return canEdit && zoom ? (
    <StageZoom
      {...zoom}
      // In a narrow header the percentage would take the place of the path or the branch.
      className="@max-xl:[&>[data-zoom-percent]]:hidden"
    />
  ) : null;
}
