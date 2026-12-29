import { useMediaQuery } from "../hooks/useMediaQuery";
import { useOwnerWindow } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { T } from "gt-react";
import { type ReactNode } from "react";

import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "./ui/sheet";

export function RightPanelSheet(props: {
  animationDurationMs: number;
  /** Leaves no strip of what is behind it. */
  fullWidth?: boolean;
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  const view = useOwnerWindow();
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  // Focus would go back to the message box, which opens the keyboard of a touch screen.
  const focusConversation = () => {
    queueMicrotask(() =>
      view.document
        .querySelector<HTMLElement>(
          '[data-workspace-area="conversation"] [data-workspace-focus-default]',
        )
        ?.focus({ preventScroll: true }),
    );
    return false;
  };
  return (
    <Sheet
      open={props.open}
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        // Base UI's dismiss handler fires on held Esc repeats after a nested popup closes.
        if (eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
          return eventDetails.cancel();
        }
        props.onClose();
      }}
    >
      <SheetPopup
        transitionDurationMs={props.animationDurationMs}
        side="right"
        showCloseButton={false}
        keepMounted
        finalFocus={isCoarsePointer ? focusConversation : undefined}
        className={cn(
          "wco:mt-(--workspace-topbar-height) wco:h-[calc(100%-var(--workspace-topbar-height))] wco:max-h-[calc(100%-var(--workspace-topbar-height))]",
          props.fullWidth
            ? "w-full max-w-full"
            : "w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0",
        )}
      >
        <SheetHeader className="sr-only">
          <SheetTitle>
            <T>Workspace panel</T>
          </SheetTitle>
        </SheetHeader>
        {props.children}
      </SheetPopup>
    </Sheet>
  );
}
