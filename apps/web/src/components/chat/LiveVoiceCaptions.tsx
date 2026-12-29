import type { LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import { createLiveVoiceCaptions } from "@t3tools/client-runtime/live-voice-captions";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { liveVoiceCalls } from "../../state/liveVoice";

/**
 * The last two lines of what is being said, over a view that covers the chat. Lines move up as they
 * fill, so no word moves sideways. Screen readers find them, but do not talk over the call to read
 * them out. Pass a key for the target.
 */
export function LiveVoiceCaptions({ target }: { readonly target: LiveVoiceTarget }) {
  const gt = useGT();
  const [captions] = useState(() => createLiveVoiceCaptions(liveVoiceCalls, target));
  const { user, reply } = useSyncExternalStore(captions.subscribe, captions.getSnapshot);
  if (user === "" && reply === "") return null;
  return (
    <div
      role="group"
      aria-label={gt`What is being said`}
      className="pointer-events-none w-[min(32rem,calc(100%-1.5rem))] rounded-xl border bg-background/95 px-3 py-1.5 text-base/6 shadow-lg transition-opacity duration-200 select-none starting:opacity-0 motion-reduce:transition-none sm:text-sm/5"
    >
      {/* From the bottom up, and what does not fit whole above the reply wraps out of view. */}
      <div className="flex max-h-12 flex-col-reverse flex-wrap overflow-hidden sm:max-h-10">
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
