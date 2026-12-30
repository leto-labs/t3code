import type { LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import { createLiveVoiceCaptions } from "@t3tools/client-runtime/live-voice-captions";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { liveVoiceCalls, useLiveVoiceRepliesMuted } from "../../state/liveVoice";

/** Whether this device shows them large enough for a room. */
export const useLargeLiveVoiceCaptions = () =>
  useLocalStorage("t3code:live-voice-large-captions:v1", false, Schema.Boolean);

/**
 * The last lines of what is being said: two beside the call's controls, or floating above them where
 * that is too narrow, and three over the Stage when large. In a narrow window a muted reply gets four,
 * since a line holds few letters there. Lines move up as they fill, so no word moves sideways.
 * Screen readers find them, but do not talk over the call to read them out. Pass a key for the target.
 */
export function LiveVoiceCaptions(props: {
  readonly target: LiveVoiceTarget;
  readonly isLarge: boolean;
  readonly canMute: boolean;
}) {
  const { target, isLarge } = props;
  const isMuted = useLiveVoiceRepliesMuted()[0] && props.canMute;
  const gt = useGT();
  const [captions] = useState(() => createLiveVoiceCaptions(liveVoiceCalls, target));
  const { user, reply } = useSyncExternalStore(captions.subscribe, captions.getSnapshot);
  if (user === "" && reply === "") return null;
  return (
    <div
      role="group"
      aria-label={gt`What is being said`}
      className={cn(
        "pointer-events-none w-full border shadow-lg transition-opacity duration-200 select-none starting:opacity-0 motion-reduce:transition-none",
        isLarge
          ? "max-w-[30em] bg-background"
          : "max-w-lg bg-background/95 rounded-xl px-3 py-1.5 text-base/6 sm:text-sm/5 @xl:border-0 @xl:p-0 @xl:shadow-none",
      )}
    >
      {/* From the bottom up, and what does not fit whole above the reply wraps out of view. */}
      <div
        className={cn(
          "flex flex-col-reverse flex-wrap overflow-hidden",
          isLarge ? "max-h-[3.9em]" : "max-h-12 sm:max-h-10",
          isMuted && "max-sm:max-h-[4lh]",
        )}
      >
        {user === "" ? null : (
          <p
            dir={textDirection(user)}
            className="order-1 w-full shrink-0 wrap-break-word text-muted-foreground"
          >
            {user}
          </p>
        )}
        {reply === "" ? null : (
          <p dir={textDirection(reply)} className="w-full shrink-0 wrap-break-word text-foreground">
            {reply}
          </p>
        )}
      </div>
    </div>
  );
}
