import type { ComponentProps } from "react";

import { cn } from "~/lib/utils";
import { VOICE_LEVEL_PILL_SURFACE } from "./VoiceInputPill";

/** The capsule that floats above the composer while it listens, for dictation and calls alike. */
export function VoiceLevelPill({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        VOICE_LEVEL_PILL_SURFACE,
        "flex h-8 items-center rounded-full px-0.75",
        // Rises into place from the composer below it.
        "origin-bottom transition-[opacity,translate,scale] duration-260 ease-out starting:translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
        className,
      )}
      {...props}
    />
  );
}
