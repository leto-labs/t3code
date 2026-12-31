// oxlint-disable effecttsgo/global-timers -- Captions follow a call that runs outside an Effect runtime.
import type { LiveVoiceActivity } from "./activity.ts";
import type { LiveVoiceTarget } from "./registry.ts";

/** What the user said last, then what the call says to that. Either can be empty. */
export interface LiveVoiceCaptions {
  readonly user: string;
  readonly reply: string;
}

/** The latest words of a call, as its engine has them. */
export interface LiveVoiceLatestWords {
  /** What the user is still saying. */
  readonly saying: string;
  /** What the user last finished. */
  readonly said: string;
  /** The latest reply, up to about where its voice is. */
  readonly reply: string;
  /** The latest reply once it is over, if it was muted and nobody has said anything since. */
  readonly read: string;
  /** The user talks over that reply, which nobody hears anymore. */
  readonly isTalkedOver: boolean;
}

interface CaptionedCalls {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getActivity: (target: LiveVoiceTarget) => LiveVoiceActivity;
  readonly getLatestWords: (target: LiveVoiceTarget) => LiveVoiceLatestWords;
}

const NO_CAPTIONS: LiveVoiceCaptions = { user: "", reply: "" };
/** Time to finish reading, once nobody speaks. */
const LINGER_MS = 4_000;
/** A reply's words can all be here long before its voice, which tells nobody how far it is. */
const VOICE_CHECK_MS = 300;

/**
 * What was last said on a call, for a view of its own, which has it also after the captions are gone
 * and after the user has looked elsewhere. Follows the call until `stop`.
 */
export function keepLiveVoiceExchange(calls: CaptionedCalls, target: LiveVoiceTarget) {
  const captions = createLiveVoiceCaptions(calls, target);
  const listeners = new Set<() => void>();
  let last = NO_CAPTIONS;
  const stop = captions.subscribe(() => {
    const now = captions.getSnapshot();
    if (now.user === "" && now.reply === "") return;
    // Captions let go of a question after a while, but an answer can take longer, or be put on hold.
    const isAnswering = now.user === "" && now.reply.startsWith(last.reply);
    last = isAnswering ? { ...now, user: last.user } : now;
    for (const listener of listeners) listener();
  });
  return {
    getSnapshot: (): LiveVoiceCaptions => last,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop,
  };
}

/** The words of a call for a view that does not show the thread. Runs while someone subscribes. */
export function createLiveVoiceCaptions(calls: CaptionedCalls, target: LiveVoiceTarget) {
  const listeners = new Set<() => void>();
  let shown = NO_CAPTIONS;
  let said = "";
  let stayed = false;
  let linger: ReturnType<typeof setTimeout> | undefined;
  let voiceChecks: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;

  const show = (next: LiveVoiceCaptions) => {
    if (next.user === shown.user && next.reply === shown.reply) return false;
    shown = next;
    for (const listener of listeners) listener();
    return true;
  };

  const update = () => {
    const isSpeaking = calls.getActivity(target) === "speaking";
    const words = calls.getLatestWords(target);
    const user = words.saying || (words.said === said ? "" : words.said);
    said = words.said;
    const reply = isSpeaking ? words.reply : words.read;
    let next = words.isTalkedOver && shown.reply !== "" ? NO_CAPTIONS : shown;
    if (reply !== "")
      // Words of the user that come late still belong above their answer.
      next = { user: shown.user === "" ? "" : user || shown.user, reply };
    else if (!isSpeaking && user !== "") next = { user, reply: "" };
    const changed = show(next);

    if (isSpeaking) voiceChecks ??= setInterval(update, VOICE_CHECK_MS);
    else {
      clearInterval(voiceChecks);
      voiceChecks = undefined;
    }
    const stays = isSpeaking || words.read !== "";
    if (stays || changed || stayed) clearTimeout(linger);
    if (!stays && (changed || stayed)) linger = setTimeout(() => show(NO_CAPTIONS), LINGER_MS);
    stayed = stays;
  };

  return {
    getSnapshot: (): LiveVoiceCaptions => shown,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      if (unsubscribe === undefined) {
        // What was said before is in the thread already.
        ({ said } = calls.getLatestWords(target));
        unsubscribe = calls.subscribe(update);
        update();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        unsubscribe?.();
        unsubscribe = undefined;
        clearTimeout(linger);
        clearInterval(voiceChecks);
        voiceChecks = undefined;
        stayed = false;
        shown = NO_CAPTIONS;
      };
    },
  };
}
