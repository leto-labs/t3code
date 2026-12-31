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
  /** Streaming identifies each reply and Codex counts them across transcript updates. */
  readonly replyId?: string | number | undefined;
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
  return followWords(calls, target, true);
}

/** The words of a call for a view that does not show the thread. Runs while someone subscribes. */
export function createLiveVoiceCaptions(calls: CaptionedCalls, target: LiveVoiceTarget) {
  return followWords(calls, target, false);
}

function followWords(calls: CaptionedCalls, target: LiveVoiceTarget, keepExchange: boolean) {
  const listeners = new Set<() => void>();
  let shown = NO_CAPTIONS;
  let replyId: LiveVoiceLatestWords["replyId"];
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
    let next = !keepExchange && words.isTalkedOver && shown.reply !== "" ? NO_CAPTIONS : shown;
    if (reply !== "") {
      const newReply =
        shown.reply !== "" && words.replyId !== undefined && words.replyId !== replyId;
      replyId = words.replyId ?? replyId;
      // Words of the user that come late still belong above their answer.
      next = { user: newReply || shown.user === "" ? "" : user || shown.user, reply };
    } else if (!isSpeaking && user !== "") next = { user, reply: "" };
    const changed = show(next);

    if (isSpeaking) voiceChecks ??= setInterval(update, VOICE_CHECK_MS);
    else {
      clearInterval(voiceChecks);
      voiceChecks = undefined;
    }
    if (keepExchange) return;
    const stays = isSpeaking || words.read !== "";
    if (stays || changed || stayed) clearTimeout(linger);
    if (!stays && (changed || stayed)) linger = setTimeout(() => show(NO_CAPTIONS), LINGER_MS);
    stayed = stays;
  };

  const start = () => {
    // What was said before is in the thread already.
    ({ said } = calls.getLatestWords(target));
    unsubscribe = calls.subscribe(update);
    update();
  };
  const stop = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    clearTimeout(linger);
    clearInterval(voiceChecks);
    voiceChecks = undefined;
    stayed = false;
    shown = NO_CAPTIONS;
  };
  if (keepExchange) start();
  return {
    stop,
    getSnapshot: (): LiveVoiceCaptions => shown,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      if (!keepExchange && unsubscribe === undefined) start();
      return () => {
        listeners.delete(listener);
        if (!keepExchange && listeners.size === 0) stop();
      };
    },
  };
}
