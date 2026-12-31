import type { LiveVoiceModelPick } from "@t3tools/contracts/liveVoice";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  LiveVoiceCallStatus,
  LiveVoiceCueTiming,
  LiveVoiceEvent,
  LiveVoiceHandoffConfig,
  LiveVoiceHandoffTiming,
  LiveVoiceReportTimingInput,
} from "@t3tools/contracts/liveVoice";
import { liveVoiceEventName } from "@t3tools/contracts/liveVoice";
import {
  endsSentence,
  isLiveVoiceBackchannel,
  isLiveVoiceHum,
  mayBeLiveVoiceBackchannel,
  splitLiveVoiceText,
  startsMidSentence,
} from "@t3tools/shared/liveVoiceText";

import { toServerClock } from "../clock.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { PreparedConnection } from "../connection/model.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { type LiveVoiceActivity, liveVoiceActivity } from "./activity.ts";
import { LiveVoiceCall, type LiveVoiceMedia, type LiveVoicePeer, type VoiceCall } from "./call.ts";
import type { LiveVoiceLatestWords } from "./captions.ts";
import {
  StreamingVoiceCall,
  streamingVoiceError,
  type StreamingVoiceCallDependencies,
} from "./streamingCall.ts";
import type { StreamingVoiceSnapshot } from "./streamingSession.ts";
import { LiveVoiceClientTelemetry, PLAYBACK_LEVEL } from "./telemetry.ts";

export { followLiveVoiceActivity, type LiveVoiceActivity, messagesAtWork } from "./activity.ts";

interface LiveVoiceHandoff {
  readonly kind: "handoff" | "checkin";
  readonly text: string;
  readonly done: boolean;
  readonly deliveredByServer?: boolean | undefined;
  readonly timing?: LiveVoiceHandoffTiming | undefined;
}

export interface LiveVoicePhrase {
  readonly role: "user" | "assistant";
  readonly text: string;
  /** The saved row's id, once the phrase is finished. */
  readonly messageId?: MessageId;
  /**
   * Said on the streaming engine, and more than words in progress. It can name the row of a reply
   * that still goes on, or no row at all.
   */
  readonly streamed?: true;
}

/** What phrases are compared with to know when their rows are there. */
export interface LiveVoiceRow {
  readonly item: { readonly type: string; readonly text?: string; readonly messageId?: string };
}

/** What is being said on a call. */
export interface LiveVoiceWords {
  readonly callId: string;
  readonly phrases: ReadonlyArray<LiveVoicePhrase>;
  /** The phrases that no row of the thread holds yet, where their ids alone do not tell. */
  readonly unsaved?: (rows: ReadonlyArray<LiveVoiceRow>) => ReadonlyArray<LiveVoicePhrase>;
}

export interface LiveVoiceServerCall {
  readonly callId: string;
  readonly status: LiveVoiceCallStatus;
  /** The Codex account the server chose. Older servers do not say. */
  readonly providerInstanceId?: ProviderInstanceId;
  readonly error?: string;
  /** Closed on its own rather than by someone. */
  readonly dropped?: boolean;
  readonly handoffs: ReadonlyMap<string, LiveVoiceHandoff>;
  readonly modelPick?: LiveVoiceModelPick | undefined;
  /** The last step of a presentation that changed the Stage. */
  readonly cue?: LiveVoiceCueTiming;
  /** How many turns the call has begun to speak. Codex ends one at every interruption. */
  readonly turns: number;
  /** How many of them by their words began a reply, rather than went on with an interrupted one. */
  readonly replies: number;
  /** Whether its last words left a sentence open. */
  readonly unfinished: boolean;
  /** Phrases in progress, then the last few finished ones until their rows load. */
  readonly phrases: ReadonlyArray<LiveVoicePhrase>;
}

/** The environment's calls folded from its event stream; only the latest value matters. */
export interface LiveVoiceServerState {
  /** False until the subscription's snapshot arrives. */
  readonly synced: boolean;
  readonly calls: ReadonlyMap<ThreadId, LiveVoiceServerCall>;
}

export const EMPTY_LIVE_VOICE_SERVER_STATE: LiveVoiceServerState = {
  synced: false,
  calls: new Map(),
};

const KEPT_FINISHED_PHRASES = 4;

const openPhrase = (
  phrases: ReadonlyArray<LiveVoicePhrase>,
  role: LiveVoicePhrase["role"],
): LiveVoicePhrase | undefined =>
  phrases.find((phrase) => phrase.role === role && phrase.messageId === undefined);

/** Counts what the call begins to say. The sound of listening is none of it. */
const countTurns = (
  { phrases, replies, turns, unfinished }: LiveVoiceServerCall,
  event: Extract<LiveVoiceEvent, { readonly type: "transcript" }>,
): Pick<LiveVoiceServerCall, "replies" | "turns" | "unfinished"> => {
  if (event.role !== "assistant") return { replies, turns, unfinished };
  const open = openPhrase(phrases, "assistant");
  const before = open?.text ?? "";
  // A turn can come only once it is complete, and then without its words when the thread has them.
  const after = event.done ? before || event.text : before + event.text;
  const begins = isLiveVoiceHum(before) && (!isLiveVoiceHum(after) || (event.done && !open));
  const continues = after === "" || (unfinished && startsMidSentence(after));
  return {
    turns: turns + (begins ? 1 : 0),
    replies: replies + (begins && !continues ? 1 : 0),
    unfinished: isLiveVoiceHum(after) ? unfinished : !endsSentence(after),
  };
};

function appendPhrase(
  phrases: ReadonlyArray<LiveVoicePhrase>,
  event: Extract<LiveVoiceEvent, { readonly type: "transcript" }>,
): ReadonlyArray<LiveVoicePhrase> {
  const open = phrases.findIndex(
    (phrase) => phrase.role === event.role && phrase.messageId === undefined,
  );
  const previous = open === -1 ? "" : phrases[open]!.text;
  const remaining = open === -1 ? phrases : phrases.filter((_, index) => index !== open);
  // Codex puts the space between two words at the start of the second one, also of the first.
  if (!event.done)
    return [...remaining, { role: event.role, text: (previous + event.text).trimStart() }];
  if (event.messageId === undefined) return remaining;
  // A phrase can finish again with more in it.
  const finished = remaining.filter(
    (phrase) => phrase.messageId !== undefined && phrase.messageId !== event.messageId,
  );
  const inProgress = remaining.filter((phrase) => phrase.messageId === undefined);
  return [
    ...finished.slice(-(KEPT_FINISHED_PHRASES - 1)),
    { role: event.role, text: event.text, messageId: event.messageId },
    ...inProgress,
  ];
}

export function reduceLiveVoiceEvent(
  state: LiveVoiceServerState,
  event: LiveVoiceEvent,
): LiveVoiceServerState {
  if (event.type === "snapshot") {
    return {
      synced: true,
      calls: new Map(
        event.calls.map((call) => [
          call.threadId,
          {
            callId: call.callId,
            status: call.status,
            ...(call.providerInstanceId === undefined
              ? {}
              : { providerInstanceId: call.providerInstanceId }),
            ...(call.modelPick ? { modelPick: call.modelPick } : {}),
            handoffs: new Map(call.handoffs.map(({ handoffId, ...rest }) => [handoffId, rest])),
            // Goes on from the last count, so a reconnect is never taken for a new reply.
            turns: state.calls.get(call.threadId)?.turns ?? 0,
            replies: state.calls.get(call.threadId)?.replies ?? 0,
            unfinished: state.calls.get(call.threadId)?.unfinished ?? false,
            phrases: [],
          },
        ]),
      ),
    };
  }
  if (event.type === "switched") {
    const calls = new Map(state.calls);
    const moved = calls.get(event.fromThreadId);
    if (moved?.callId !== event.callId) return state;
    calls.delete(event.fromThreadId);
    // The phrases were said in the other thread, which keeps them.
    return {
      ...state,
      calls: calls.set(event.threadId, { ...moved, phrases: [], modelPick: undefined }),
    };
  }
  const previous = state.calls.get(event.threadId);
  const same = previous?.callId === event.callId ? previous : undefined;
  const base: LiveVoiceServerCall = same ?? {
    callId: event.callId,
    status: "active",
    handoffs: new Map(),
    turns: 0,
    replies: 0,
    unfinished: false,
    phrases: [],
  };
  const next: LiveVoiceServerCall =
    event.type === "status"
      ? {
          ...base,
          status: event.status,
          ...(event.modelPick ? { modelPick: event.modelPick } : {}),
          ...(event.providerInstanceId === undefined
            ? {}
            : { providerInstanceId: event.providerInstanceId }),
          ...(event.error === undefined ? {} : { error: event.error }),
          ...(event.dropped === undefined ? {} : { dropped: event.dropped }),
          ...(event.cue === undefined ? {} : { cue: event.cue }),
        }
      : event.type === "handoff"
        ? {
            ...base,
            handoffs: new Map(base.handoffs).set(event.handoffId, {
              kind: event.kind,
              text: event.text,
              done: event.done,
              deliveredByServer: event.deliveredByServer,
              timing: event.timing,
            }),
          }
        : {
            ...base,
            ...countTurns(base, event),
            phrases: appendPhrase(base.phrases, event),
          };
  return { ...state, calls: new Map(state.calls).set(event.threadId, next) };
}

/**
 * Codex's client-managed handoff lane, for results the server could not have Codex speak itself.
 * It needs this client awake, and Codex does not split these frames.
 */
const encodeHandoffResult = (handoffId: string, text: string): ReadonlyArray<string> =>
  splitLiveVoiceText(text).map((piece) =>
    JSON.stringify({
      type: "delegation.context.append",
      delegation_item_id: handoffId,
      channel: "speakable",
      content: [{ type: "input_text", text: piece }],
    }),
  );

export interface LiveVoiceTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

interface LiveVoiceAttempt extends LiveVoiceTarget {
  readonly attemptId: string;
}

export interface LiveVoiceCallView {
  /** Stays with the call when it moves to another thread. The next one there has another. */
  readonly id: string;
  readonly state: "starting" | "active" | "held" | "stopping";
  /** The streaming engine takes no typed text, so all of it goes to the thread. */
  readonly takesText?: false;
  /** The Codex account the call runs on, once the server says. */
  readonly providerInstanceId: ProviderInstanceId | null;
  /** The media path dropped and may come back, or T3's connection, which Codex Live needs too. */
  readonly reconnecting: boolean;
  /** Until the user turns it back on, wherever the call goes and whatever Hold does. */
  readonly microphoneMuted: boolean;
}

/** The server moved a call of this client to another thread. */
export interface LiveVoiceMove extends LiveVoiceTarget {
  /** False while the call is on hold or being ended: whoever did that is busy elsewhere. */
  readonly show: boolean;
}

export interface LiveVoiceStartRequest extends LiveVoiceTarget {
  readonly handoffConfig?: LiveVoiceHandoffConfig;
  /** Creates a draft's thread through the same launch as its first message. */
  readonly ensureThread?: () => Promise<void>;
}

export interface LiveVoicePeerEvents {
  /** The media connection cannot recover. */
  readonly onFailed: () => void;
  readonly onReconnecting: (reconnecting: boolean) => void;
  readonly onSpeech?: (event: "started" | "stopped") => void;
  /** The provider began a reply. Its words can come later, or not tell that it is a new one. */
  readonly onReply?: () => void;
  /** Each event on the provider's data channel, by its type alone. */
  readonly onMediaEvent?: (type: string) => void;
}

type Frame = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Frame => typeof value === "object" && value !== null;
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** What the data channel has told of the call so far. */
export interface LiveVoiceMediaState {
  latestItem?: string | undefined;
  latestResponse?: string | undefined;
}

/** Events that begin or carry a reply, any of which can be the first to name it. */
const REPLY_START = new Set(["response.created", "response.started", "turn.created"]);
const REPLY_EVENT =
  /^(?:response\..+\.delta|turn\.delta|output_transcript\.added|output_audio(?:_buffer|\.playback)\.started)$/u;
const LONGEST_FRAME = 256 * 1024;

const parseFrame = (message: string): Frame | undefined => {
  if (message.length > LONGEST_FRAME) return undefined;
  try {
    const frame: unknown = JSON.parse(message);
    return isRecord(frame) ? frame : undefined;
  } catch {
    return undefined;
  }
};

/** Local media events arrive directly from WebRTC, without a trip through the T3 server. */
export function readLiveVoiceMediaEvent(
  message: string,
  events: LiveVoicePeerEvents,
  state: LiveVoiceMediaState,
): void {
  const frame = parseFrame(message);
  const type = liveVoiceEventName(frame?.type);
  events.onMediaEvent?.(type);
  if (frame === undefined) return;
  const item = text(frame.item_id);
  if (type === "input_audio_buffer.speech_started" || type === "input_audio.speech_started") {
    state.latestItem = item;
    events.onSpeech?.("started");
  } else if (
    type === "input_audio_buffer.speech_stopped" ||
    type === "input_audio.speech_stopped"
  ) {
    if (!item || !state.latestItem || item === state.latestItem) events.onSpeech?.("stopped");
  } else if (REPLY_START.has(type) || REPLY_EVENT.test(type)) {
    const response =
      text(frame.response_id) ??
      (isRecord(frame.response) ? text(frame.response.id) : undefined) ??
      text(frame.turn_id) ??
      (isRecord(frame.turn) ? text(frame.turn.id) : undefined);
    if (response === undefined ? REPLY_START.has(type) : response !== state.latestResponse) {
      state.latestResponse = response;
      events.onReply?.();
    }
  }
}

/** What calls on the streaming engine need of an app. */
export interface StreamingVoicePlatform<Stream> {
  /** Asked at every press of Call. */
  readonly isChosen: (environmentId: EnvironmentId) => boolean;
  /** Whether this device shows replies without their voice. After a change, `syncRepliesMuted`. */
  readonly areRepliesMuted: () => boolean;
  readonly openDevices: StreamingVoiceCallDependencies<Stream>["openDevices"];
  /** Null while T3 is looking for a connection. */
  readonly getConnection: (environmentId: EnvironmentId) => PreparedConnection | null;
  readonly getUrl: (prepared: PreparedConnection | null, signal: AbortSignal) => Promise<string>;
  readonly createSocket: StreamingVoiceCallDependencies<Stream>["createSocket"];
  /** One request failed, and the call goes on. */
  readonly reportTurnError: (target: LiveVoiceTarget, message: string) => void;
  /** The call itself failed. `reportDropped` tells of a lost connection. */
  readonly reportFailed: (target: LiveVoiceTarget, error: Error) => void;
}

export interface LiveVoicePlatform<Stream> {
  /** Applies a draft pick and can release that exact pick once the call leaves its thread. */
  readonly selectModel?: (
    target: LiveVoiceTarget,
    selection: ModelSelection,
  ) => void | (() => void);
  /** Without it, every call runs on Codex Live, whatever the settings say. */
  readonly streaming?: StreamingVoicePlatform<Stream>;
  readonly acquireMedia: (signal: AbortSignal) => Promise<LiveVoiceMedia<Stream>>;
  readonly createPeer: (events: LiveVoicePeerEvents) => LiveVoicePeer<Stream>;
  /**
   * Reports the microphone's loudness, 0 to 1, at a steady pace until stopped. `level` is eased for
   * a meter, which stretches a click into something like a word, and `loudness` is not.
   */
  readonly startMeter: (
    stream: Stream,
    onLevel: (level: number, loudness?: number) => void,
  ) => () => void;
  readonly newAttemptId: () => string;
  readonly prepare: (target: LiveVoiceAttempt) => Promise<void>;
  readonly start: (
    target: LiveVoiceAttempt,
    input: {
      readonly offerSdp: string;
      /** The dropped call this one goes on with. */
      readonly rejoinOf?: string;
      readonly handoffConfig?: LiveVoiceHandoffConfig;
    },
  ) => Promise<{ readonly callId: string; readonly answerSdp: string }>;
  readonly configure: (target: LiveVoiceTarget, config: LiveVoiceHandoffConfig) => Promise<void>;
  /** `attemptId` is the same when a message is sent again, so the server takes it once. */
  readonly sendText: (target: LiveVoiceTarget, text: string, attemptId: string) => Promise<void>;
  readonly stop: (target: LiveVoiceAttempt & { readonly dropped?: boolean }) => Promise<void>;
  /** Follows server state, the T3 link, and the local catalog until the returned function runs. */
  readonly followServerState: (
    environmentId: EnvironmentId,
    onState: (state: LiveVoiceServerState) => void,
    onLink: (connected: boolean) => void,
    onCatalog: (catalog: EnvironmentCatalogState) => void,
  ) => () => void;
  readonly reportTiming?: (environmentId: EnvironmentId, input: LiveVoiceReportTimingInput) => void;
  /** A call ended without anyone ending it, and can be rejoined. */
  readonly reportDropped: (target: LiveVoiceTarget, error: string | undefined) => void;
}

interface Entry<Stream> {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  /** Changes, with the key, when the server moves the call to another thread. */
  threadId: ThreadId;
  key: string;
  readonly call: VoiceCall<Stream>;
  /** The same call, if it runs on the streaming engine. Its own socket tells of it, not the feed. */
  readonly streaming: StreamingVoiceCall<Stream> | undefined;
  state: LiveVoiceCallView["state"];
  callId: string | null;
  /** The server state has shown this call, so its absence now means it ended. */
  seen: boolean;
  providerInstanceId: ProviderInstanceId | null;
  lastModelPick?: LiveVoiceModelPick["commandId"];
  releaseModelPick?: (() => void) | undefined;
  peerReconnecting: boolean;
  microphoneMuted: boolean;
  /** The reply the user talked over, whose rest nobody hears. */
  bargeIn: BargeIn | undefined;
  /** The user's voice while it is loud enough to be meant for the call. */
  voice: Voice | undefined;
  /** How loud that is. Raised when the call turns out to have heard itself. */
  voiceLevel: number;
  /** Counts the replies that ended a silence, so nothing begun before one silences it. */
  heardAgain: number;
  /** Runs from when the provider hears speech until it has lasted. */
  speechTimer: ReturnType<typeof setTimeout> | undefined;
  /** What the user was last heard saying, while it lasts, and what they last finished. */
  userPhrase: LiveVoicePhrase | undefined;
  userRow: LiveVoicePhrase | undefined;
  /** Whether they began it while the call was talking. Words can also arrive late. */
  talksOver: boolean;
  /** When the reply began that the call is in the middle of, by its words. */
  replyingSince: number | undefined;
  /** When the microphone was last measured, and when it last heard anything like a voice. */
  measuredAt: number;
  voiceHeardAt: number;
  /** The call's `turns` and what it was last saying, and when that last changed. */
  turns: number;
  assistantPhrase: LiveVoicePhrase | undefined;
  assistantAt: number;
  /** The user is saying something, by their voice over a reply or by words of any other kind. */
  userTalks: boolean;
  /** Whether words that are still open are heard. Not those of a reply that was cut off. */
  wordsCount: boolean;
  /** Follows a reply until its voice is over, where its words do not tell. */
  playback: { heard: boolean; timer: ReturnType<typeof setTimeout> } | undefined;
  /** Runs from when a result is there until the call begins to say it. */
  resultTimer: ReturnType<typeof setTimeout> | undefined;
  handoffConfig: LiveVoiceHandoffConfig | undefined;
  sentConfig: string | null;
  configuring: { retryOnFailure: boolean } | null;
  /** Newest last, and changed in place, so a meter that remounts draws the same call. */
  readonly levels: Float32Array;
  stopMeter: (() => void) | null;
  view: LiveVoiceCallView | null;
  readonly delivered: Set<string>;
  readonly telemetry: LiveVoiceClientTelemetry | undefined;
  /** As the server last told them, to see what is new. */
  handoffs: LiveVoiceServerCall["handoffs"] | undefined;
  cue: LiveVoiceCueTiming | undefined;
}

interface Voice {
  readonly since: number;
  at: number;
  samples: number;
  playing: boolean;
  peak: number;
  /** Since when, and until when, it is as loud as someone who means to be heard. */
  highSince: number | undefined;
  highAt: number;
}

/**
 * A voice alone silences the speaker at once. If it turns out to be only "okay" or the call's
 * own echo, the speaker can come back before the next reply.
 */
interface BargeIn {
  /** The call's `replies` then. With any other count, that reply is over. */
  readonly replies: number;
  readonly at: number;
  confirmed: boolean;
  voiceAt: number;
  peak: number;
}

/** More levels than any meter draws at once. */
const LEVEL_HISTORY = 128;
const SILENT_LEVELS = new Float32Array(LEVEL_HISTORY);
/** Room noise below this draws as silence. */
const SILENCE = 0.015;
/** Louder than what is left of the call's own voice after echo cancellation, or than typing. */
const BARGE_IN_LEVEL = 0.15;
/** Someone who goes on talking this loud, for longer than any "okay", means to interrupt. */
const INSISTING_LEVEL = 0.3;
const INSISTING_MS = 1_200;
/** A voice that nothing confirmed for this long after it ended was no interruption. */
const UNCONFIRMED_MS = 1_500;
/** A voice that ends this soon once the speaker is silent came from the speaker. */
const ECHO_MS = 300;
const HIGHEST_VOICE_LEVEL = 0.5;
/** After a longer silence the call no longer goes on with what it was saying. */
const CONTINUATION_MS = 3_000;
/** A quiet voice, which counts only together with words. */
const VOICE_LEVEL = 0.05;
/** Words arrive within this long of being said. */
const WORDS_LATE_MS = 3_000;
/** A meter that has said nothing for this long is not running. */
const METER_SILENT_MS = 1_000;
/** Speech lasts longer than a click or a cough begins. */
const BARGE_IN_MS = 200;
const BARGE_IN_SAMPLES = 3;
/** Syllables have gaps. */
const VOICE_GAP_MS = 150;
/** Reading the speaker's level costs a statistics report, so one burst of speech asks this often. */
const PLAYBACK_READS = 8;
/** How often a reply is checked for its end, and how many quiet checks are more than a pause. */
const PLAYBACK_CHECK_MS = 250;
const QUIET_CHECKS = 3;
/** The call begins to say a result within this long, if it says it at all. */
const RESULT_MS = 2_500;

export const liveVoiceKey = (environmentId: EnvironmentId, threadId: ThreadId): string =>
  `${environmentId}:${threadId}`;

/**
 * Whether the user turns out to have only agreed. `finished` is their row, which can correct what
 * was heard before, and can have it after what they had said already.
 */
const saysOnlyBackchannel = (heard: string, finished: string | undefined): boolean =>
  finished === undefined
    ? isLiveVoiceBackchannel(heard)
    : isLiveVoiceBackchannel(finished) ||
      (mayBeLiveVoiceBackchannel(heard) &&
        isLiveVoiceBackchannel(
          /(?:^|[.!?…,;]\s+)([^.!?…,;]+)[.!?…]*\s*$/u.exec(finished)?.[1] ?? finished,
        ));

interface ComposerSettings {
  readonly picked: LiveVoiceHandoffConfig;
  readonly shown: LiveVoiceHandoffConfig;
}

/** Codex Live takes what was picked, even a mode that the provider lacks. */
const settingsFor = <Stream>(
  { streaming }: Entry<Stream>,
  composer: ComposerSettings | undefined,
): LiveVoiceHandoffConfig | undefined =>
  streaming === undefined ? composer?.picked : composer?.shown;

/**
 * Calls this client owns, kept outside any view so they survive navigation.
 * In each environment one call has the microphone and speaker; the others are held.
 */
export function createLiveVoiceRegistry<Stream>(
  platform: LiveVoicePlatform<Stream>,
  dropped = new Map<string, string>(),
  /** Like `dropped`, for the calls that only the streaming engine can go on with. */
  droppedStreams = new Map<string, string>(),
) {
  const entries = new Map<string, Entry<Stream>>();
  /** The call given each environment's microphone last, even while connecting. */
  const focused = new Map<EnvironmentId, Entry<Stream>>();
  /** What each open composer picked, and what it shows of that, by its thread. */
  const composers = new Map<string, ComposerSettings>();
  const followers = new Map<EnvironmentId, () => void>();
  const registrations = new Map<EnvironmentId, ConnectionCatalogEntry>();
  const serverStates = new Map<EnvironmentId, LiveVoiceServerState>();
  const linkDown = new Set<EnvironmentId>();
  const listeners = new Set<() => void>();
  const moveListeners = new Set<(move: LiveVoiceMove) => void>();
  const levelListeners = new Map<string, Set<() => void>>();
  /** Attempt ids of typed messages that failed, by their thread and text. */
  const unconfirmedTexts = new Map<string, string>();
  let snapshot: ReadonlyMap<string, LiveVoiceCallView> = new Map();

  const viewOf = (entry: Entry<Stream>): LiveVoiceCallView => {
    const next: LiveVoiceCallView = {
      id: entry.id,
      state: entry.state,
      providerInstanceId: entry.providerInstanceId,
      // A streaming call can be back over its own socket before T3 is.
      reconnecting:
        entry.peerReconnecting ||
        (entry.streaming === undefined && linkDown.has(entry.environmentId)),
      microphoneMuted: entry.microphoneMuted,
      ...(entry.streaming === undefined ? {} : { takesText: false as const }),
    };
    const previous = entry.view;
    if (
      previous !== null &&
      previous.state === next.state &&
      previous.providerInstanceId === next.providerInstanceId &&
      previous.reconnecting === next.reconnecting &&
      previous.microphoneMuted === next.microphoneMuted
    )
      return previous;
    entry.view = next;
    return next;
  };

  const publish = () => {
    const next = new Map(Array.from(entries, ([key, entry]) => [key, viewOf(entry)]));
    // Every spoken word publishes, and lists of threads read this snapshot.
    const changed =
      next.size !== snapshot.size ||
      Array.from(next).some(([key, view]) => snapshot.get(key) !== view);
    if (changed) snapshot = next;
    for (const listener of listeners) listener();
  };

  const notifyLevel = (entry: Entry<Stream>) => {
    for (const listener of levelListeners.get(entry.key) ?? []) listener();
  };

  /** Silence that already fills the history changes nothing, so a quiet call does not redraw. */
  const addLevel = (entry: Entry<Stream>, sample: number) => {
    const level = sample < SILENCE ? 0 : Math.min(1, sample);
    if (level === 0 && entry.levels.every((previous) => previous === 0)) return;
    entry.levels.copyWithin(0, 1);
    entry.levels[LEVEL_HISTORY - 1] = level;
    notifyLevel(entry);
  };

  /** The meter runs only for the call that has the microphone. */
  const syncMeter = (entry: Entry<Stream>) => {
    const stream = entry.call.mediaStream;
    const metering =
      entry.state === "active" &&
      !entry.microphoneMuted &&
      stream !== undefined &&
      entries.get(entry.key) === entry;
    if (metering && entry.stopMeter === null) {
      entry.stopMeter = platform.startMeter(stream, (level, loudness = level) => {
        if (entry.streaming === undefined) {
          if (entry.call.microphoneReady && !entry.peerReconnecting)
            entry.telemetry?.microphoneLevel(level);
          else entry.telemetry?.microphoneUnavailable();
          hearVoice(entry, loudness);
        }
        addLevel(entry, level);
      });
    } else if (!metering && entry.stopMeter !== null) {
      entry.stopMeter();
      entry.stopMeter = null;
      entry.levels.fill(0);
      notifyLevel(entry);
    }
  };

  const remove = (entry: Entry<Stream>) => {
    if (entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    discard(entry);
  };

  /** Ends what is left of a call that is no longer one of the entries. */
  const discard = (entry: Entry<Stream>) => {
    unfocus(entry);
    syncMeter(entry);
    clearTimeout(entry.speechTimer);
    endPlayback(entry);
    endResultWait(entry);
    entry.telemetry?.close();
    entry.call.close();
    const environmentHasCalls = Array.from(entries.values()).some(
      (other) => other.environmentId === entry.environmentId,
    );
    if (!environmentHasCalls) {
      followers.get(entry.environmentId)?.();
      followers.delete(entry.environmentId);
      registrations.delete(entry.environmentId);
      serverStates.delete(entry.environmentId);
      linkDown.delete(entry.environmentId);
    }
    publish();
  };

  const drop = (entry: Entry<Stream>, callId: string, error?: string) => {
    if (entries.get(entry.key) !== entry) return;
    (entry.streaming === undefined ? dropped : droppedStreams).set(entry.key, callId);
    remove(entry);
    void entry.call.stop(true);
    platform.reportDropped({ environmentId: entry.environmentId, threadId: entry.threadId }, error);
  };

  const endEnvironment = (environmentId: EnvironmentId) => {
    for (const entry of Array.from(entries.values())) {
      if (entry.environmentId !== environmentId) continue;
      dropped.delete(entry.key);
      droppedStreams.delete(entry.key);
      entry.state = "stopping";
      remove(entry);
      void entry.call.stop();
    }
  };

  const hold = (entry: Entry<Stream>) => {
    if (entry.state === "held") return;
    endPlayback(entry);
    entry.telemetry?.microphoneUnavailable();
    entry.call.hold();
    if (entry.state === "active") {
      entry.state = "held";
      entry.telemetry?.listening("held");
    }
    syncMeter(entry);
  };

  const release = (entry: Entry<Stream>) => {
    if (entry.state === "held") {
      entry.state = "active";
      entry.telemetry?.listening("live");
      // Someone who comes back to the call wants to hear it.
      hearAgain(entry);
      cutOff(entry);
    }
    entry.call.resume();
    syncMeter(entry);
  };

  /** Gives this call the environment's microphone and speaker; never two at once. */
  const focus = (entry: Entry<Stream>) => {
    if (entry.state === "stopping") return;
    focused.set(entry.environmentId, entry);
    for (const other of entries.values()) {
      if (other !== entry && other.environmentId === entry.environmentId) hold(other);
    }
    release(entry);
    publish();
  };

  /** Whichever call connects next can have the microphone. */
  const unfocus = (entry: Entry<Stream>) => {
    if (focused.get(entry.environmentId) === entry) focused.delete(entry.environmentId);
  };

  const deliverHandoffs = (entry: Entry<Stream>, call: LiveVoiceServerCall) => {
    for (const [handoffId, handoff] of call.handoffs) {
      // Codex acknowledges a request itself, so progress from an older server is not passed on.
      if (!handoff.done || handoff.text === "" || handoff.deliveredByServer === true) continue;
      if (entry.delivered.has(handoffId)) continue;
      entry.delivered.add(handoffId);
      for (const frame of encodeHandoffResult(handoffId, handoff.text))
        entry.call.sendRealtimeEvent?.(frame);
    }
  };

  const callOf = (entry: Entry<Stream>): LiveVoiceServerCall | undefined => {
    const call = serverStates.get(entry.environmentId)?.calls.get(entry.threadId);
    return call?.callId === entry.callId ? call : undefined;
  };

  const endPlayback = (entry: Entry<Stream>) => {
    clearTimeout(entry.playback?.timer);
    entry.playback = undefined;
  };

  const endResultWait = (entry: Entry<Stream>) => {
    clearTimeout(entry.resultTimer);
    entry.resultTimer = undefined;
  };

  /** Only the speaker tells when a reply is over, since its words are here before its voice. */
  const followPlayback = (entry: Entry<Stream>, heard: boolean) => {
    endPlayback(entry);
    if (entry.call.readPlaybackLevel === undefined) return;
    let quiet = 0;
    const check = async () => {
      const level = await entry.call.readPlaybackLevel?.().catch(() => null);
      if (entry.playback !== playback) return;
      quiet = typeof level === "number" && level >= PLAYBACK_LEVEL ? 0 : quiet + 1;
      if (quiet === QUIET_CHECKS) {
        entry.playback = undefined;
        return publish();
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- The registry runs outside an Effect runtime.
      playback.timer = setTimeout(check, PLAYBACK_CHECK_MS);
      if (quiet > 0 || playback.heard) return;
      playback.heard = true;
      publish();
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- The registry runs outside an Effect runtime.
    const playback = { heard, timer: setTimeout(check, PLAYBACK_CHECK_MS) };
    entry.playback = playback;
  };

  /** The words of a reply that was cut off can stay open for good. What still plays of it counts. */
  const cutOff = (entry: Entry<Stream>) => {
    entry.wordsCount = false;
    followPlayback(entry, false);
  };

  const activityOf = (
    entry: Entry<Stream>,
    atWork: ReadonlyArray<MessageId>,
  ): LiveVoiceActivity => {
    if (entry.state !== "active") return "listening";
    if (entry.streaming !== undefined) return entry.streaming.activity(atWork);
    const isReplying =
      (entry.replyingSince !== undefined && entry.wordsCount) || entry.playback?.heard === true;
    return liveVoiceActivity({
      isHeard: isReplying && entry.bargeIn === undefined,
      isUserTalking: entry.userTalks,
      isAsked:
        entry.resultTimer !== undefined ||
        Array.from(entry.handoffs?.values() ?? []).some(
          ({ done, kind }) => kind === "handoff" && !done,
        ),
    });
  };

  const hearUser = (entry: Entry<Stream>) => {
    entry.userTalks = true;
    endResultWait(entry);
  };

  const hearAgain = (entry: Entry<Stream>) => {
    if (entry.bargeIn === undefined) return;
    entry.bargeIn = undefined;
    entry.userTalks = false;
    entry.call.setPlaybackMuted?.(false);
    if (entry.replyingSince === undefined) followPlayback(entry, false);
    publish();
  };

  /** A new reply is heard from its beginning. A voice that spoke before it is no longer over it. */
  const hearReply = (entry: Entry<Stream>) => {
    entry.heardAgain += 1;
    clearTimeout(entry.speechTimer);
    entry.voice = undefined;
    if (entry.bargeIn !== undefined) cutOff(entry);
    hearAgain(entry);
  };

  /** Silences the reply the user talks over, whatever the provider goes on to say of it. */
  const interrupt = (entry: Entry<Stream>, confirmed: boolean) => {
    if (entry.state !== "active" || entry.callId === null) return;
    // A voice from before the microphone was muted, whose end no meter would tell.
    if (entry.microphoneMuted && !confirmed) return;
    if (entry.bargeIn === undefined) {
      const at = performance.now();
      const peak = entry.voice?.peak ?? 0;
      const replies = callOf(entry)?.replies ?? 0;
      entry.bargeIn = { replies, at, confirmed: false, voiceAt: at, peak };
      entry.call.setPlaybackMuted?.(true);
      hearUser(entry);
      publish();
    }
    if (!confirmed || entry.bargeIn.confirmed) return;
    entry.bargeIn.confirmed = true;
    entry.telemetry?.bargeIn();
    entry.telemetry?.listening("interrupted");
  };

  /** Ends a silence that no words and no lasting voice confirmed. */
  const giveUpInterruption = (entry: Entry<Stream>) => {
    const { bargeIn } = entry;
    if (bargeIn === undefined || bargeIn.confirmed) return;
    if (bargeIn.voiceAt - bargeIn.at < ECHO_MS)
      entry.voiceLevel = Math.min(
        HIGHEST_VOICE_LEVEL,
        Math.max(entry.voiceLevel, bargeIn.peak * 1.25),
      );
    hearAgain(entry);
  };

  /**
   * Whether the call can be heard, in the reply it was asked about. Its words arrive ahead of its
   * voice, so those do not tell.
   */
  const isPlaying = async (entry: Entry<Stream>): Promise<boolean> => {
    const { heardAgain } = entry;
    const level = await entry.call.readPlaybackLevel?.().catch(() => null);
    return typeof level === "number" && level >= PLAYBACK_LEVEL && entry.heardAgain === heardAgain;
  };

  /** Takes a voice that lasts for an interruption, sooner than any of its words arrive. */
  const hearVoice = (entry: Entry<Stream>, loudness: number) => {
    const now = performance.now();
    entry.measuredAt = now;
    if (loudness >= VOICE_LEVEL) entry.voiceHeardAt = now;
    if (loudness < entry.voiceLevel) {
      if (entry.voice !== undefined && now - entry.voice.at > VOICE_GAP_MS) entry.voice = undefined;
      if (entry.bargeIn !== undefined && now - entry.bargeIn.voiceAt >= UNCONFIRMED_MS)
        giveUpInterruption(entry);
      return;
    }
    const voice = (entry.voice ??= {
      since: now,
      at: now,
      samples: 0,
      playing: false,
      peak: 0,
      highSince: undefined,
      highAt: now,
    });
    voice.at = now;
    voice.samples += 1;
    voice.peak = Math.max(voice.peak, loudness);
    if (loudness >= INSISTING_LEVEL) {
      if (now - voice.highAt > VOICE_GAP_MS) voice.highSince = undefined;
      voice.highSince ??= now;
      voice.highAt = now;
    }
    if (entry.bargeIn !== undefined) {
      entry.bargeIn.voiceAt = now;
      entry.bargeIn.peak = voice.peak;
      if (
        voice.highSince !== undefined &&
        voice.highAt === now &&
        now - Math.max(voice.highSince, entry.bargeIn.at) >= INSISTING_MS
      )
        interrupt(entry, true);
      return;
    }
    if (entry.replyingSince === undefined && !voice.playing && voice.samples <= PLAYBACK_READS)
      void isPlaying(entry).then((playing) => {
        if (playing) voice.playing = true;
      });
    if (
      (entry.replyingSince !== undefined || voice.playing) &&
      voice.samples >= BARGE_IN_SAMPLES &&
      // The end of a question can overlap the first word of its answer.
      now - Math.max(voice.since, entry.replyingSince ?? 0) >= BARGE_IN_MS
    )
      interrupt(entry, false);
  };

  /**
   * Whether words that arrive now were said since then. The words of a question can come after its
   * answer has begun, which must not silence that answer. Without a meter, only the words tell.
   */
  const saidSince = (entry: Entry<Stream>, since: number): boolean => {
    const now = performance.now();
    return (
      now - entry.measuredAt > METER_SILENT_MS ||
      entry.voiceHeardAt >= Math.max(since, now - WORDS_LATE_MS)
    );
  };

  /** Follows what both sides say, to silence a reply at the user's words and end that at the next. */
  const followSpeech = (entry: Entry<Stream>, call: LiveVoiceServerCall) => {
    const { bargeIn, userPhrase: before } = entry;
    const { replyingSince } = entry;
    const phrase = openPhrase(call.phrases, "user");
    entry.userPhrase = phrase;
    const now = performance.now();
    const spoken = openPhrase(call.phrases, "assistant");
    if (isLiveVoiceHum(spoken?.text ?? "")) entry.replyingSince = undefined;
    else entry.replyingSince ??= now;
    const begins = call.turns !== entry.turns;
    const isNew = begins || (replyingSince === undefined && entry.replyingSince !== undefined);
    if (entry.replyingSince !== undefined) {
      endResultWait(entry);
      if (!isNew && !entry.wordsCount && spoken !== entry.assistantPhrase && !entry.playback)
        followPlayback(entry, false);
    } else if (begins || replyingSince !== undefined)
      followPlayback(entry, replyingSince !== undefined && entry.wordsCount && !bargeIn);
    if (phrase === undefined) {
      if (before !== undefined) entry.userTalks = false;
    } else if (phrase !== before && !mayBeLiveVoiceBackchannel(phrase.text)) hearUser(entry);
    const goesOn = now - entry.assistantAt <= CONTINUATION_MS;
    if (begins || spoken !== entry.assistantPhrase) entry.assistantAt = now;
    entry.turns = call.turns;
    entry.assistantPhrase = spoken;
    const row = call.phrases.findLast(
      ({ messageId, role }) => role === "user" && messageId !== undefined,
    );
    const { userRow } = entry;
    entry.userRow = row;
    if (bargeIn !== undefined && (call.replies !== bargeIn.replies || (begins && !goesOn)))
      hearReply(entry);
    // An "okay" is no interruption, however loud it was.
    else if (
      bargeIn?.confirmed === false &&
      before !== undefined &&
      phrase === undefined &&
      saysOnlyBackchannel(before.text, row === userRow ? undefined : row?.text)
    )
      return hearAgain(entry);
    if (isNew) {
      entry.wordsCount = true;
      if (entry.replyingSince !== undefined) endPlayback(entry);
    }
    if (phrase === before) return;
    // Until a word is complete, "O" can be the beginning of "Okay". Once it is, nothing follows.
    const isWaiting = before === undefined || mayBeLiveVoiceBackchannel(before.text);
    if (phrase === undefined) {
      if (row === undefined || row === userRow || !isWaiting) return;
      if (saysOnlyBackchannel(before?.text ?? "", row.text)) return;
    } else {
      if (before === undefined) entry.talksOver = replyingSince !== undefined;
      if (mayBeLiveVoiceBackchannel(phrase.text)) return;
    }
    if (entry.bargeIn?.confirmed === true) return;
    if (entry.bargeIn !== undefined) {
      if (saidSince(entry, entry.bargeIn.at - BARGE_IN_MS)) interrupt(entry, true);
      return;
    }
    if (entry.talksOver) {
      if (saidSince(entry, replyingSince ?? 0)) interrupt(entry, true);
      return;
    }
    // The rest of a reply can still be playing once all of its words are here.
    if (isWaiting)
      void isPlaying(entry).then((playing) => {
        if (
          playing &&
          (phrase === undefined || entry.userPhrase !== undefined) &&
          callOf(entry)?.replies === call.replies &&
          saidSince(entry, 0)
        )
          interrupt(entry, true);
      });
  };

  /** The user has asked, whether or not their last words are here yet. */
  const followRequests = (entry: Entry<Stream>, { handoffs }: LiveVoiceServerCall) => {
    if (entry.handoffs === handoffs) return;
    for (const [id, { done, kind, text }] of handoffs) {
      const known = entry.handoffs?.get(id);
      if (kind !== "handoff") continue;
      if (!done && known === undefined) entry.userTalks = false;
      if (!done || known?.done !== false || text === "" || entry.replyingSince !== undefined)
        continue;
      endResultWait(entry);
      // oxlint-disable-next-line effecttsgo/global-timers -- The registry runs outside an Effect runtime.
      entry.resultTimer = setTimeout(() => {
        entry.resultTimer = undefined;
        publish();
      }, RESULT_MS);
    }
  };

  /** A new result is worth hearing, unless the reply it follows is still going on. */
  const hearResults = (entry: Entry<Stream>, { handoffs }: LiveVoiceServerCall) => {
    if (
      entry.bargeIn === undefined ||
      entry.replyingSince !== undefined ||
      entry.handoffs === handoffs
    )
      return;
    for (const [id, { done, kind, text }] of handoffs)
      if (done && kind === "handoff" && text !== "" && entry.handoffs?.get(id)?.done === false)
        return hearAgain(entry);
  };

  const sendConfig = (entry: Entry<Stream>) => {
    const config = entry.handoffConfig;
    if (
      config === undefined ||
      entry.callId === null ||
      entry.state === "stopping" ||
      entry.configuring !== null ||
      entries.get(entry.key) !== entry
    )
      return;
    const key = JSON.stringify(config);
    if (key === entry.sentConfig) return;
    // Before the link is checked, since these calls have a socket of their own.
    if (entry.streaming !== undefined) {
      if (entry.streaming.configure(entry.threadId, config)) entry.sentConfig = key;
      return;
    }
    if (linkDown.has(entry.environmentId)) return;
    const update = { retryOnFailure: false };
    entry.configuring = update;
    const target = { environmentId: entry.environmentId, threadId: entry.threadId };
    void platform.configure(target, config).then(
      () => {
        if (entry.configuring !== update) return;
        entry.sentConfig = key;
        entry.configuring = null;
        sendConfig(entry);
      },
      () => {
        if (entry.configuring !== update) return;
        entry.sentConfig = null;
        entry.configuring = null;
        if (update.retryOnFailure || JSON.stringify(entry.handoffConfig) !== key) sendConfig(entry);
      },
    );
  };

  /** The thread that the server has moved a call to, unless this client knows it there already. */
  const movedTo = ({
    callId,
    environmentId,
    streaming,
    threadId,
  }: Entry<Stream>): ThreadId | undefined => {
    if (callId === null) return undefined;
    if (streaming !== undefined)
      return streaming.threadId === threadId ? undefined : streaming.threadId;
    const state = serverStates.get(environmentId);
    if (state?.synced !== true || state.calls.get(threadId)?.callId === callId) return undefined;
    // A reconnect's snapshot only shows where the call is by now.
    return Array.from(state.calls).find(([, call]) => call.callId === callId)?.[0];
  };

  /**
   * Follows the calls that the server moved, whose audio and hold state stay as they are. Several can
   * have moved while this client was away, one to where another one was, so all leave before any
   * arrives.
   */
  const relocate = (environmentId: EnvironmentId) => {
    const moves = Array.from(entries.values()).flatMap((entry) => {
      const to = entry.environmentId === environmentId ? movedTo(entry) : undefined;
      return to === undefined ? [] : [{ entry, to, from: entry.key }];
    });
    if (moves.length === 0) return;
    for (const { to } of moves) {
      const there = entries.get(liveVoiceKey(environmentId, to));
      // Its own call has ended, since another one is there now.
      if (there?.seen === true && !moves.some(({ entry }) => entry === there)) remove(there);
    }
    for (const { entry, from } of moves) {
      entries.delete(from);
      entry.releaseModelPick?.();
      entry.releaseModelPick = undefined;
    }
    const arrived = moves.filter(({ entry, to }) => {
      const key = liveVoiceKey(environmentId, to);
      // This client is just starting a call there, which replaces the one that moved.
      if (entries.has(key)) return false;
      entry.threadId = to;
      entry.key = key;
      entry.handoffConfig = settingsFor(entry, composers.get(key));
      entry.sentConfig = null;
      entry.configuring = null;
      entries.set(key, entry);
      return true;
    });
    for (const move of moves) if (!arrived.includes(move)) discard(move.entry);
    for (const { entry, from, to } of arrived) {
      for (const listener of levelListeners.get(from) ?? []) listener();
      notifyLevel(entry);
      entry.telemetry?.switched(to);
      const show = entry.state !== "held" && entry.state !== "stopping";
      for (const listener of moveListeners) listener({ environmentId, threadId: to, show });
      sendConfig(entry);
    }
  };

  const takeModelPick = (entry: Entry<Stream>, threadId: ThreadId, pick: LiveVoiceModelPick) => {
    if (entries.get(entry.key) !== entry || entry.lastModelPick === pick.commandId) return;
    entry.lastModelPick = pick.commandId;
    const release = platform.selectModel?.(
      { environmentId: entry.environmentId, threadId },
      pick.selection,
    );
    if (typeof release !== "function") return;
    if (entry.threadId === threadId) entry.releaseModelPick = release;
    else release();
  };

  const reconcile = (entry: Entry<Stream>) => {
    const state = serverStates.get(entry.environmentId);
    if (
      entry.streaming !== undefined ||
      entry.callId === null ||
      state === undefined ||
      !state.synced
    )
      return;
    const call = state.calls.get(entry.threadId);
    if (call?.callId !== entry.callId) {
      if (!entry.seen) return;
      // Another client called on this thread meanwhile. Rejoining would end that call.
      return call === undefined ? drop(entry, entry.callId) : remove(entry);
    }
    entry.seen = true;
    if (call.status === "closed") {
      return call.dropped === true || call.error !== undefined
        ? drop(entry, entry.callId, call.error)
        : remove(entry);
    }
    if (call.modelPick) takeModelPick(entry, entry.threadId, call.modelPick);
    entry.providerInstanceId = call.providerInstanceId ?? entry.providerInstanceId;
    followSpeech(entry, call);
    followRequests(entry, call);
    hearResults(entry, call);
    if (entry.telemetry && entry.handoffs !== call.handoffs) {
      for (const [id, handoff] of call.handoffs) {
        if (handoff.timing === undefined || entry.handoffs?.get(id) === handoff) continue;
        entry.telemetry.observe(
          handoff.timing,
          handoff.done,
          entry.state === "active" &&
            !entry.peerReconnecting &&
            entry.call.microphoneReady === true,
          entry.call.readPlaybackLevel,
        );
      }
    }
    entry.handoffs = call.handoffs;
    if (call.cue !== undefined && entry.cue !== call.cue) entry.telemetry?.cueShown(call.cue);
    entry.cue = call.cue;
    deliverHandoffs(entry, call);
  };

  const follow = (environmentId: EnvironmentId) => {
    if (followers.has(environmentId)) return;
    let unfollow: (() => void) | undefined;
    const cleanup = () => unfollow?.();
    followers.set(environmentId, cleanup);
    unfollow = platform.followServerState(
      environmentId,
      (state) => {
        serverStates.set(environmentId, state);
        relocate(environmentId);
        for (const entry of Array.from(entries.values())) {
          if (entry.environmentId === environmentId) reconcile(entry);
        }
        publish();
      },
      (connected) => {
        if (connected === !linkDown.has(environmentId)) return;
        if (connected) {
          linkDown.delete(environmentId);
          for (const entry of entries.values()) {
            if (entry.environmentId !== environmentId) continue;
            if (entry.configuring === null) sendConfig(entry);
            else entry.configuring.retryOnFailure = true;
            // What it did while the connection was down did not get through.
            if (entry.callId !== null && entry.state !== "stopping")
              entry.telemetry?.listening(entry.state === "held" ? "held" : "live");
          }
        } else linkDown.add(environmentId);
        for (const entry of entries.values())
          if (entry.environmentId === environmentId) entry.streaming?.setLink(connected);
        publish();
      },
      (catalog) => {
        if (!catalog.isReady) return;
        const registration = catalog.entries.get(environmentId);
        if (registration !== undefined) {
          registrations.set(environmentId, registration);
          if (!registration.enabled) endEnvironment(environmentId);
        } else {
          // A desktop backend can fall out of discovery before its credentials are refreshed.
          const previous = registrations.get(environmentId);
          if (previous !== undefined && !previous.platformManaged) endEnvironment(environmentId);
        }
      },
    );
    if (followers.get(environmentId) !== cleanup) unfollow();
  };

  const entryFor = (target: LiveVoiceTarget) =>
    entries.get(liveVoiceKey(target.environmentId, target.threadId));

  const stop = async (target: LiveVoiceTarget): Promise<void> => {
    const entry = entryFor(target);
    if (entry === undefined) return;
    // Someone who ends a call while it reconnects does not want it back.
    dropped.delete(entry.key);
    droppedStreams.delete(entry.key);
    unfocus(entry);
    entry.state = "stopping";
    syncMeter(entry);
    publish();
    await entry.call.stop();
    remove(entry);
  };

  /** A connected streaming call is over, which its own session has told. */
  const endStream = (entry: Entry<Stream>, last: StreamingVoiceSnapshot) => {
    if (entries.get(entry.key) !== entry || last.callId === null) return;
    if (last.status === "dropped") return drop(entry, last.callId);
    remove(entry);
    const error = streamingVoiceError(last);
    if (error === null) return;
    // The server still has a call that it did not close itself, or did not take back.
    if (last.error?.source === "client" || entry.peerReconnecting)
      droppedStreams.set(entry.key, last.callId);
    platform.streaming?.reportFailed(
      { environmentId: entry.environmentId, threadId: entry.threadId },
      error,
    );
  };

  const start = async (request: LiveVoiceStartRequest): Promise<void> => {
    const target = { environmentId: request.environmentId, threadId: request.threadId };
    const key = liveVoiceKey(request.environmentId, request.threadId);
    const existing = entries.get(key);
    if (existing !== undefined) return focus(existing);
    const attempt = { ...target, attemptId: platform.newAttemptId() };
    let entry: Entry<Stream>;
    let connection: PreparedConnection | null = null;
    const engine =
      platform.streaming?.isChosen(request.environmentId) === true ? platform.streaming : undefined;
    const streaming =
      engine &&
      new StreamingVoiceCall<Stream>({
        openDevices: engine.openDevices,
        prepare: async () => request.ensureThread?.(),
        target: { threadId: target.threadId, attemptId: attempt.attemptId },
        rejoinOf: () => droppedStreams.get(key),
        runConfig: () => {
          const { handoffConfig } = entry;
          entry.sentConfig = handoffConfig === undefined ? null : JSON.stringify(handoffConfig);
          return handoffConfig;
        },
        areRepliesMuted: engine.areRepliesMuted,
        getUrl: (signal) => {
          // The call can be back over the last one before T3 has found out which one works now.
          connection = engine.getConnection(target.environmentId) ?? connection;
          return engine.getUrl(connection, signal);
        },
        createSocket: engine.createSocket,
        onChange: () => {
          relocate(target.environmentId);
          publish();
        },
        onModelPick: ({ threadId, pick }) => takeModelPick(entry, threadId, pick),
        onMeasure: (streaming) =>
          platform.reportTiming?.(target.environmentId, {
            attemptId: attempt.attemptId,
            streaming,
          }),
        onTurnError: (message) =>
          engine.reportTurnError({ ...target, threadId: entry.threadId }, message),
        onSettingsLost: () => {
          entry.sentConfig = null;
        },
        onReconnecting: (callId) => {
          entry.peerReconnecting = callId === null;
          if (callId !== null) {
            entry.callId = callId;
            sendConfig(entry);
          }
          publish();
        },
        onEnded: (last) => endStream(entry, last),
      });
    const call: VoiceCall<Stream> =
      streaming ??
      new LiveVoiceCall({
        acquireMedia: platform.acquireMedia,
        prepare: async (signal) => {
          await request.ensureThread?.();
          signal.throwIfAborted();
          await platform.prepare(attempt);
        },
        createPeer: () =>
          platform.createPeer({
            onFailed: () => {
              if (entry.state === "stopping") return;
              // Until the call has started, start() fails and reports it.
              if (entry.callId === null) void entry.call.stop(true);
              else drop(entry, entry.callId);
            },
            onSpeech: (event) => {
              clearTimeout(entry.speechTimer);
              // oxlint-disable-next-line effecttsgo/global-timers -- The registry runs outside an Effect runtime.
              entry.speechTimer = setTimeout(
                () => {
                  if (event === "stopped") return giveUpInterruption(entry);
                  if (entry.replyingSince !== undefined) return interrupt(entry, false);
                  void isPlaying(entry).then((playing) => {
                    if (playing) interrupt(entry, false);
                  });
                },
                event === "started" ? BARGE_IN_MS : UNCONFIRMED_MS,
              );
              if (entry.state === "active" && !entry.peerReconnecting && entry.call.microphoneReady)
                entry.telemetry?.speech(event);
            },
            onReply: () => hearReply(entry),
            onMediaEvent: (type) => entry.telemetry?.mediaEvent(type),
            onReconnecting: (reconnecting) => {
              if (entry.peerReconnecting === reconnecting) return;
              entry.peerReconnecting = reconnecting;
              if (reconnecting) {
                if (entry.bargeIn !== undefined) cutOff(entry);
                hearAgain(entry);
                entry.telemetry?.microphoneUnavailable();
              }
              publish();
            },
          }),
        start: async (offerSdp) => {
          const handoffConfig = entry.handoffConfig;
          entry.sentConfig = handoffConfig === undefined ? null : JSON.stringify(handoffConfig);
          const input = {
            offerSdp,
            ...(handoffConfig === undefined ? {} : { handoffConfig }),
          };
          const rejoinOf = dropped.get(key);
          if (rejoinOf === undefined) return platform.start(attempt, input);
          try {
            return await platform.start(attempt, { ...input, rejoinOf });
          } catch (error) {
            const otherCall = serverStates.get(target.environmentId)?.calls.get(target.threadId);
            const message =
              error && typeof error === "object" && "message" in error ? error.message : "";
            // A recovery refused because someone else is on this thread must never replace their call.
            if (
              (otherCall && otherCall.callId !== rejoinOf && otherCall.status !== "closed") ||
              String(message).includes("on a call on another device") ||
              entry.state === "stopping" ||
              entries.get(key) !== entry
            )
              throw error;
            return platform.start(attempt, input);
          }
        },
        stop: (dropped) => platform.stop(dropped ? { ...attempt, dropped } : attempt),
      });
    entry = {
      id: attempt.attemptId,
      ...target,
      key,
      call,
      streaming,
      state: "starting",
      callId: null,
      seen: false,
      providerInstanceId: null,
      peerReconnecting: false,
      microphoneMuted: false,
      bargeIn: undefined,
      voice: undefined,
      voiceLevel: BARGE_IN_LEVEL,
      heardAgain: 0,
      speechTimer: undefined,
      userPhrase: undefined,
      userRow: undefined,
      talksOver: false,
      replyingSince: undefined,
      measuredAt: Number.NEGATIVE_INFINITY,
      voiceHeardAt: Number.NEGATIVE_INFINITY,
      turns: 0,
      assistantPhrase: undefined,
      assistantAt: Number.NEGATIVE_INFINITY,
      userTalks: false,
      wordsCount: false,
      playback: undefined,
      resultTimer: undefined,
      handoffConfig: request.handoffConfig,
      sentConfig: null,
      configuring: null,
      levels: new Float32Array(LEVEL_HISTORY),
      stopMeter: null,
      view: null,
      delivered: new Set(),
      telemetry:
        platform.reportTiming && streaming === undefined
          ? new LiveVoiceClientTelemetry(
              (input) =>
                platform.reportTiming?.(target.environmentId, {
                  ...input,
                  attemptId: attempt.attemptId,
                }),
              undefined,
              // oxlint-disable-next-line effecttsgo/global-date -- maps media observations to the host clock outside Effect
              () => toServerClock(target.environmentId, Date.now()),
            )
          : undefined,
      handoffs: undefined,
      cue: undefined,
    };
    entries.set(key, entry);
    // Subscribe before starting so no server event for this call is missed.
    follow(request.environmentId);
    if (entries.get(key) !== entry) return;
    focus(entry);
    try {
      entry.callId = await call.start();
    } catch (error) {
      const endedByUser = entry.state === "stopping";
      remove(entry);
      if (endedByUser) return;
      throw error;
    }
    if (entries.get(entry.key) !== entry) return;
    dropped.delete(key);
    droppedStreams.delete(key);
    if (streaming !== undefined) entry.seen = true;
    const owner = focused.get(entry.environmentId);
    const foreground = owner === undefined || owner === entry || owner.call.ended;
    entry.state = "active";
    if (foreground) focus(entry);
    else {
      hold(entry);
      publish();
    }
    // A recovered call goes on where the lost one was by then.
    relocate(entry.environmentId);
    sendConfig(entry);
    reconcile(entry);
    publish();
  };

  return {
    start,
    stop,
    /** Ends calls when a desktop setting explicitly shuts down its managed backends. */
    endEnvironments: (matches: (registration: ConnectionCatalogEntry) => boolean): void => {
      for (const [environmentId, registration] of registrations) {
        if (matches(registration)) endEnvironment(environmentId);
      }
    },
    /** Holding keeps the call connected while muting both directions. */
    setHeld: (target: LiveVoiceTarget, held: boolean): void => {
      const entry = entryFor(target);
      if (entry === undefined || entry.state === "starting" || entry.state === "stopping") return;
      if (!held) return focus(entry);
      unfocus(entry);
      hold(entry);
      publish();
    },
    /** Only the microphone: the call goes on speaking, and what is typed still reaches the thread. */
    setMicrophoneMuted: (target: LiveVoiceTarget, muted: boolean): void => {
      const entry = entryFor(target);
      if (entry === undefined || entry.state === "stopping" || entry.microphoneMuted === muted)
        return;
      entry.microphoneMuted = muted;
      entry.call.setMicrophoneMuted(muted);
      if (muted) {
        entry.telemetry?.microphoneUnavailable();
        // Without a meter, nothing else would end a silence that no words have confirmed.
        clearTimeout(entry.speechTimer);
        entry.voice = undefined;
        giveUpInterruption(entry);
      }
      syncMeter(entry);
      publish();
    },
    /**
     * Settings the next handoff snapshots; a running handoff keeps its own. The composer that shows
     * them calls what this returns once it no longer does. `shown` is for streaming calls, where the
     * mode that was picked can be one that the provider lacks.
     */
    configure: (
      target: LiveVoiceTarget,
      config: LiveVoiceHandoffConfig,
      shown = config,
    ): (() => void) => {
      const key = liveVoiceKey(target.environmentId, target.threadId);
      const composer = { picked: config, shown };
      composers.set(key, composer);
      const entry = entries.get(key);
      if (entry !== undefined) {
        entry.handoffConfig = settingsFor(entry, composer);
        sendConfig(entry);
      }
      return () => {
        if (composers.get(key) === composer) composers.delete(key);
      };
    },
    syncRepliesMuted: (): void => {
      for (const entry of entries.values()) entry.streaming?.syncMuted();
      publish();
    },
    /** Types a message into a call that is live, which answers it aloud. */
    sendText: async (target: LiveVoiceTarget, text: string): Promise<void> => {
      const entry = entryFor(target);
      if (entry?.state !== "active" || entry.streaming !== undefined)
        throw new Error("The call is not live.");
      const key = `${liveVoiceKey(target.environmentId, target.threadId)}\n${text}`;
      const attemptId = unconfirmedTexts.get(key) ?? platform.newAttemptId();
      unconfirmedTexts.delete(key);
      try {
        await platform.sendText(target, text, attemptId);
      } catch (error) {
        // The server may have it anyway, for example when only its answer was lost.
        unconfirmedTexts.set(key, attemptId);
        throw error;
      }
    },
    getSnapshot: (): ReadonlyMap<string, LiveVoiceCallView> => snapshot,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeMoves: (listener: (move: LiveVoiceMove) => void): (() => void) => {
      moveListeners.add(listener);
      return () => moveListeners.delete(listener);
    },
    /** The thread's view is on screen, which ends the wait for a call that moved there. */
    reportThreadShown: (target: LiveVoiceTarget): void =>
      entryFor(target)?.telemetry?.threadShown(target.threadId),
    reportStagePaint: (target: LiveVoiceTarget, revision: number): void =>
      entryFor(target)?.telemetry?.painted(target.threadId, revision),
    /** What is being said on an owned call, as its server tells it. */
    serverCall: (target: LiveVoiceTarget): LiveVoiceWords | undefined => {
      const entry = entryFor(target);
      if (entry === undefined || entry.streaming !== undefined) return entry?.streaming?.words;
      return serverStates.get(target.environmentId)?.calls.get(target.threadId);
    },
    /**
     * `atWork` is what the call's thread answers now. A streaming call is not told of that work,
     * and without them it listens between two messages of an agent.
     */
    getActivity: (
      target: LiveVoiceTarget,
      atWork: ReadonlyArray<MessageId> = [],
    ): LiveVoiceActivity => {
      const entry = entryFor(target);
      return entry === undefined ? "listening" : activityOf(entry, atWork);
    },
    /** On this device's clock, since when it has been thinking. Older servers do not tell. */
    getWorkingSince: (
      target: LiveVoiceTarget,
      atWork: ReadonlyArray<MessageId> = [],
    ): number | undefined => {
      const entry = entryFor(target);
      if (entry?.streaming !== undefined) return entry.streaming.workingSince(atWork);
      const handoffs = Array.from(entry?.handoffs?.values() ?? []).filter(
        ({ kind }) => kind === "handoff",
      );
      // The last one can be done and not be said yet.
      const { timing } = handoffs.find(({ done }) => !done) ?? handoffs.at(-1) ?? {};
      return timing?.receivedAtMs === undefined
        ? undefined
        : timing.receivedAtMs - toServerClock(target.environmentId, 0);
    },
    getLatestWords: (target: LiveVoiceTarget): LiveVoiceLatestWords => {
      const entry = entryFor(target);
      if (entry?.streaming !== undefined) return entry.streaming.latestWords;
      const call = entry && callOf(entry);
      const phrases = call?.phrases ?? [];
      const latest = (role: LiveVoicePhrase["role"], isFinished: boolean) =>
        phrases
          .findLast(
            (phrase) => phrase.role === role && (phrase.messageId !== undefined) === isFinished,
          )
          ?.text.trim() ?? "";
      return {
        saying: latest("user", false),
        said: latest("user", true),
        reply: latest("assistant", false) || latest("assistant", true),
        replyId: call?.replies,
        read: "",
        isTalkedOver: entry?.bargeIn !== undefined,
      };
    },
    /** The microphone's recent loudness, newest last. It changes in place as levels arrive. */
    getLevels: (target: LiveVoiceTarget): Float32Array => entryFor(target)?.levels ?? SILENT_LEVELS,
    subscribeLevel: (target: LiveVoiceTarget, listener: () => void): (() => void) => {
      const key = liveVoiceKey(target.environmentId, target.threadId);
      const set = levelListeners.get(key) ?? new Set();
      levelListeners.set(key, set.add(listener));
      return () => {
        set.delete(listener);
        if (set.size === 0) levelListeners.delete(key);
      };
    },
  };
}
