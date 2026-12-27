import { fitsLiveVoiceText } from "@t3tools/shared/liveVoiceText";

import { splitPromptIntoComposerSegments } from "../composerEditor/mentions.ts";

/**
 * Whether a draft's text is something to say to a live call. Commands, skills and references to
 * files or other context mean work for the thread's agent, and so does text too long for the call,
 * which would only hear its beginning.
 */
export function isLiveVoiceDraft(prompt: string): boolean {
  const text = prompt.trim();
  return (
    text !== "" &&
    !text.startsWith("/") &&
    fitsLiveVoiceText(text) &&
    splitPromptIntoComposerSegments(text).every((segment) => segment.type === "text")
  );
}
