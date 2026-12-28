import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  LiveVoiceCallStatus,
  LiveVoiceEvent,
  LiveVoiceHandoffConfig,
  LiveVoiceHandoffTiming,
  LiveVoiceReportTimingInput,
} from "@t3tools/contracts/liveVoice";
import { liveVoicePlaybackCommand, splitLiveVoiceText } from "@t3tools/shared/liveVoiceText";

import { toServerClock } from "../clock.ts";
import { LiveVoiceCall, type LiveVoiceMedia, type LiveVoicePeer } from "./call.ts";
import { LiveVoiceClientTelemetry } from "./telemetry.ts";

interface LiveVoiceHandoff {
  readonly kind: "handoff" | "checkin";
  readonly text: string;
  readonly done: boolean;
  readonly deliveredByServer?: boolean | undefined;
  readonly timing?: LiveVoiceHandoffTiming | undefined;
}

type Playback = NonNullable<Extract<LiveVoiceEvent, { readonly type: "status" }>["playback"]>;

export interface LiveVoicePhrase {
  readonly role: "user" | "assistant";
  readonly text: string;
  /** The saved row's id, once the phrase is finished. */
  readonly messageId?: MessageId;
}

export interface LiveVoiceServerCall {
  readonly callId: string;
  readonly status: LiveVoiceCallStatus;
  /** The Codex account the server chose. Older servers do not say. */
  readonly providerInstanceId?: ProviderInstanceId;
  readonly error?: string;
  /** Closed on its own rather than by someone. */
  readonly dropped?: boolean;
  readonly playback?: Playback;
  readonly playbackRevision?: number;
  readonly handoffs: ReadonlyMap<string, LiveVoiceHandoff>;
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

function appendPhrase(
  phrases: ReadonlyArray<LiveVoicePhrase>,
  event: Extract<LiveVoiceEvent, { readonly type: "transcript" }>,
): ReadonlyArray<LiveVoicePhrase> {
  const open = phrases.findIndex(
    (phrase) => phrase.role === event.role && phrase.messageId === undefined,
  );
  const previous = open === -1 ? "" : phrases[open]!.text;
  const remaining = open === -1 ? phrases : phrases.filter((_, index) => index !== open);
  if (!event.done) return [...remaining, { role: event.role, text: previous + event.text }];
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
            handoffs: new Map(call.handoffs.map(({ handoffId, ...rest }) => [handoffId, rest])),
            ...(call.playback === undefined ? {} : { playback: call.playback }),
            ...(call.playbackRevision === undefined
              ? {}
              : { playbackRevision: call.playbackRevision }),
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
    return { ...state, calls: calls.set(event.threadId, { ...moved, phrases: [] }) };
  }
  const previous = state.calls.get(event.threadId);
  const same = previous?.callId === event.callId ? previous : undefined;
  const base: LiveVoiceServerCall = same ?? {
    callId: event.callId,
    status: "active",
    handoffs: new Map(),
    phrases: [],
  };
  const next: LiveVoiceServerCall =
    event.type === "status"
      ? {
          ...base,
          status: event.status,
          ...(event.providerInstanceId === undefined
            ? {}
            : { providerInstanceId: event.providerInstanceId }),
          ...(event.error === undefined ? {} : { error: event.error }),
          ...(event.dropped === undefined ? {} : { dropped: event.dropped }),
          ...(event.playback !== undefined &&
          (event.playbackRevision ?? 0) >= (base.playbackRevision ?? 0)
            ? {
                playback: event.playback,
                ...(event.playbackRevision === undefined
                  ? {}
                  : { playbackRevision: event.playbackRevision }),
              }
            : {}),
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
        : { ...base, phrases: appendPhrase(base.phrases, event) };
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
  readonly state: "starting" | "active" | "held" | "stopping";
  /** The Codex account the call runs on, once the server says. */
  readonly providerInstanceId: ProviderInstanceId | null;
  /** The media path or the T3 connection dropped and may come back. */
  readonly reconnecting: boolean;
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
  readonly onSpeech?: (event: "started" | "stopped", alreadyApplied?: boolean) => void;
  readonly onPlayback?: (event: "paused" | "resumed") => void;
}

/** Local media events arrive directly from WebRTC, without a trip through the T3 server. */
export function readLiveVoiceMediaEvent(
  message: string,
  events: LiveVoicePeerEvents,
  speech: { latestItem?: string | undefined },
): void {
  if (message.length > 16_384 || !/speech_|transcription\.completed/u.test(message)) return;
  try {
    const frame: unknown = JSON.parse(message);
    if (frame === null || typeof frame !== "object" || !("type" in frame)) return;
    const item =
      "item_id" in frame && typeof frame.item_id === "string" ? frame.item_id : undefined;
    switch (frame.type) {
      case "input_audio_buffer.speech_started":
        speech.latestItem = item;
        events.onSpeech?.("started");
        break;
      case "input_audio_buffer.speech_stopped":
        if (!item || !speech.latestItem || item === speech.latestItem) events.onSpeech?.("stopped");
        break;
      case "conversation.item.input_audio_transcription.completed": {
        if (
          !("transcript" in frame) ||
          typeof frame.transcript !== "string" ||
          !frame.transcript.trim()
        )
          return;
        if (item && speech.latestItem && item !== speech.latestItem) return;
        // Anything else keeps a pause: the server ends it once there is a new reply to hear.
        const command = liveVoicePlaybackCommand(frame.transcript);
        if (command !== undefined) events.onPlayback?.(command === "pause" ? "paused" : "resumed");
        break;
      }
    }
  } catch {
    // The channel also carries frames unrelated to playback.
  }
}

export interface LiveVoicePlatform<Stream> {
  readonly acquireMedia: () => Promise<LiveVoiceMedia<Stream>>;
  readonly createPeer: (events: LiveVoicePeerEvents) => LiveVoicePeer<Stream>;
  /** Reports the microphone's loudness, 0 to 1, at a steady pace until stopped. */
  readonly startMeter: (stream: Stream, onLevel: (level: number) => void) => () => void;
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
  /** Follows the environment's server state and T3 link until the returned function runs. */
  readonly followServerState: (
    environmentId: EnvironmentId,
    onState: (state: LiveVoiceServerState) => void,
    onLink: (connected: boolean) => void,
  ) => () => void;
  readonly reportTiming?: (environmentId: EnvironmentId, input: LiveVoiceReportTimingInput) => void;
  /** A call ended without anyone ending it, and can be rejoined. */
  readonly reportDropped: (target: LiveVoiceTarget, error: string | undefined) => void;
}

interface Entry<Stream> {
  readonly environmentId: EnvironmentId;
  /** Changes, with the key, when the server moves the call to another thread. */
  threadId: ThreadId;
  key: string;
  readonly call: LiveVoiceCall<Stream>;
  state: LiveVoiceCallView["state"];
  callId: string | null;
  /** The server state has shown this call, so its absence now means it ended. */
  seen: boolean;
  providerInstanceId: ProviderInstanceId | null;
  peerReconnecting: boolean;
  serverPlayback: Playback | undefined;
  playbackPaused: boolean;
  /** The peer says itself when the user speaks, which is sooner than their first words. */
  reportsSpeech: boolean;
  /** What the user was last heard saying, while it lasts. */
  userPhrase: LiveVoicePhrase | undefined;
  /** Runs while the speaker is lowered for that phrase. */
  duckTimer: ReturnType<typeof setTimeout> | undefined;
  serverPlaybackRevision: number;
  handoffConfig: LiveVoiceHandoffConfig | undefined;
  sentConfig: string | null;
  configuring: { retryOnFailure: boolean } | null;
  /** Newest last, and changed in place, so a meter that remounts draws the same call. */
  readonly levels: Float32Array;
  stopMeter: (() => void) | null;
  view: LiveVoiceCallView | null;
  readonly delivered: Set<string>;
  readonly telemetry: LiveVoiceClientTelemetry | undefined;
  timingHandoffs: LiveVoiceServerCall["handoffs"] | undefined;
}

/** More levels than any meter draws at once. */
const LEVEL_HISTORY = 128;
const SILENT_LEVELS = new Float32Array(LEVEL_HISTORY);
/** Room noise below this draws as silence. */
const SILENCE = 0.015;
/** Words arrive in bursts. A longer gap means the user has stopped talking. */
const DUCK_RELEASE_MS = 1_200;

export const liveVoiceKey = (environmentId: EnvironmentId, threadId: ThreadId): string =>
  `${environmentId}:${threadId}`;

/**
 * Calls this client owns, kept outside any view so they survive navigation.
 * In each environment one call has the microphone and speaker; the others are held.
 */
export function createLiveVoiceRegistry<Stream>(
  platform: LiveVoicePlatform<Stream>,
  dropped = new Map<string, string>(),
) {
  const entries = new Map<string, Entry<Stream>>();
  const followers = new Map<EnvironmentId, () => void>();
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
      state: entry.state,
      providerInstanceId: entry.providerInstanceId,
      reconnecting: entry.peerReconnecting || linkDown.has(entry.environmentId),
    };
    const previous = entry.view;
    if (
      previous !== null &&
      previous.state === next.state &&
      previous.providerInstanceId === next.providerInstanceId &&
      previous.reconnecting === next.reconnecting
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
      entry.state === "active" && stream !== undefined && entries.get(entry.key) === entry;
    if (metering && entry.stopMeter === null) {
      entry.stopMeter = platform.startMeter(stream, (level) => {
        if (entry.call.microphoneReady && !entry.peerReconnecting)
          entry.telemetry?.microphoneLevel(level);
        else entry.telemetry?.microphoneUnavailable();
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
    syncMeter(entry);
    clearTimeout(entry.duckTimer);
    entry.telemetry?.close();
    entry.call.close();
    const environmentHasCalls = Array.from(entries.values()).some(
      (other) => other.environmentId === entry.environmentId,
    );
    if (!environmentHasCalls) {
      followers.get(entry.environmentId)?.();
      followers.delete(entry.environmentId);
      serverStates.delete(entry.environmentId);
      linkDown.delete(entry.environmentId);
    }
    publish();
  };

  const drop = (entry: Entry<Stream>, callId: string, error?: string) => {
    if (entries.get(entry.key) !== entry) return;
    dropped.set(entry.key, callId);
    remove(entry);
    void entry.call.stop(true);
    platform.reportDropped({ environmentId: entry.environmentId, threadId: entry.threadId }, error);
  };

  const hold = (entry: Entry<Stream>) => {
    if (entry.state === "held") return;
    entry.telemetry?.microphoneUnavailable();
    entry.call.hold();
    if (entry.state === "active") entry.state = "held";
    syncMeter(entry);
  };

  const release = (entry: Entry<Stream>) => {
    if (entry.state === "held") entry.state = "active";
    entry.call.resume();
    syncMeter(entry);
  };

  /** Gives this call the environment's microphone and speaker; never two at once. */
  const focus = (entry: Entry<Stream>) => {
    for (const other of entries.values()) {
      if (other !== entry && other.environmentId === entry.environmentId) hold(other);
    }
    release(entry);
    publish();
  };

  const deliverHandoffs = (entry: Entry<Stream>, call: LiveVoiceServerCall) => {
    for (const [handoffId, handoff] of call.handoffs) {
      // Codex acknowledges a request itself, so progress from an older server is not passed on.
      if (!handoff.done || handoff.text === "" || handoff.deliveredByServer === true) continue;
      if (entry.delivered.has(handoffId)) continue;
      if (entry.playbackPaused) continue;
      entry.delivered.add(handoffId);
      for (const frame of encodeHandoffResult(handoffId, handoff.text))
        entry.call.sendRealtimeEvent(frame);
    }
  };

  const playbackEvent = (entry: Entry<Stream>, event: Playback) => {
    entry.playbackPaused = event === "paused";
    entry.call.setPlaybackPaused(entry.playbackPaused);
  };

  const unduck = (entry: Entry<Stream>) => {
    clearTimeout(entry.duckTimer);
    entry.duckTimer = undefined;
    entry.call.setPlaybackDuck(false);
  };

  /**
   * Lowers the speaker while the user talks. Codex's v3 lane sends no speech events, so their first
   * words are the first sign of it. Codex can finish a phrase late, so a gap in them also ends it.
   */
  const duckForSpeech = (entry: Entry<Stream>, call: LiveVoiceServerCall) => {
    const phrase = call.phrases.find(
      ({ messageId, role }) => role === "user" && messageId === undefined,
    );
    if (phrase === entry.userPhrase || entry.reportsSpeech) return;
    entry.userPhrase = phrase;
    if (phrase === undefined) {
      if (entry.duckTimer !== undefined) unduck(entry);
      return;
    }
    // Repeated with every word: Android ends a duck by itself when this client is suspended.
    entry.call.setPlaybackDuck(true);
    clearTimeout(entry.duckTimer);
    // oxlint-disable-next-line effecttsgo/global-timers -- The registry runs outside an Effect runtime.
    entry.duckTimer = setTimeout(() => unduck(entry), DUCK_RELEASE_MS);
  };

  const sendConfig = (entry: Entry<Stream>) => {
    const config = entry.handoffConfig;
    if (
      config === undefined ||
      entry.callId === null ||
      entry.state === "stopping" ||
      entry.configuring !== null ||
      linkDown.has(entry.environmentId) ||
      entries.get(entry.key) !== entry
    )
      return;
    const key = JSON.stringify(config);
    if (key === entry.sentConfig) return;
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

  /**
   * Follows the calls that the server moved, whose audio and hold state stay as they are. Several can
   * have moved while this client was away, one to where another one was, so all leave before any
   * arrives.
   */
  const relocate = (environmentId: EnvironmentId) => {
    const state = serverStates.get(environmentId);
    if (state?.synced !== true) return;
    const moves = Array.from(entries.values()).flatMap((entry) => {
      const { callId } = entry;
      if (entry.environmentId !== environmentId || callId === null) return [];
      if (state.calls.get(entry.threadId)?.callId === callId) return [];
      // A reconnect's snapshot only shows where the call is by now.
      const [to] = Array.from(state.calls).find(([, call]) => call.callId === callId) ?? [];
      return to === undefined ? [] : [{ entry, to, from: entry.key }];
    });
    if (moves.length === 0) return;
    for (const { to } of moves) {
      const there = entries.get(liveVoiceKey(environmentId, to));
      // Its own call has ended, since another one is there now.
      if (there?.seen === true && !moves.some(({ entry }) => entry === there)) remove(there);
    }
    for (const { from } of moves) entries.delete(from);
    const arrived = moves.filter(({ entry, to }) => {
      const key = liveVoiceKey(environmentId, to);
      // This client is just starting a call there, which replaces the one that moved.
      if (entries.has(key)) return false;
      entry.threadId = to;
      entry.key = key;
      // The settings were the other thread's. This one's composer sends its own once it shows.
      entry.handoffConfig = undefined;
      entry.sentConfig = null;
      entry.configuring = null;
      entries.set(key, entry);
      return true;
    });
    for (const move of moves) if (!arrived.includes(move)) discard(move.entry);
    for (const { entry, from, to } of arrived) {
      for (const listener of levelListeners.get(from) ?? []) listener();
      notifyLevel(entry);
      const show = entry.state !== "held" && entry.state !== "stopping";
      for (const listener of moveListeners) listener({ environmentId, threadId: to, show });
    }
  };

  const reconcile = (entry: Entry<Stream>) => {
    const state = serverStates.get(entry.environmentId);
    if (entry.callId === null || state === undefined || !state.synced) return;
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
    entry.providerInstanceId = call.providerInstanceId ?? entry.providerInstanceId;
    const revision = call.playbackRevision;
    if (
      call.playback !== undefined &&
      (revision === undefined
        ? entry.serverPlaybackRevision === 0 && call.playback !== entry.serverPlayback
        : revision > entry.serverPlaybackRevision)
    ) {
      entry.serverPlayback = call.playback;
      entry.serverPlaybackRevision = revision ?? 0;
      playbackEvent(entry, call.playback);
    }
    if (entry.telemetry && entry.timingHandoffs !== call.handoffs) {
      for (const [id, handoff] of call.handoffs) {
        if (handoff.timing === undefined || entry.timingHandoffs?.get(id) === handoff) continue;
        entry.telemetry.observe(
          handoff.timing,
          handoff.done,
          entry.state === "active" && !entry.peerReconnecting && entry.call.microphoneReady,
          entry.call.readPlaybackLevel,
        );
      }
      entry.timingHandoffs = call.handoffs;
    }
    duckForSpeech(entry, call);
    deliverHandoffs(entry, call);
  };

  const follow = (environmentId: EnvironmentId) => {
    if (followers.has(environmentId)) return;
    followers.set(
      environmentId,
      platform.followServerState(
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
            }
          } else linkDown.add(environmentId);
          publish();
        },
      ),
    );
  };

  const entryFor = (target: LiveVoiceTarget) =>
    entries.get(liveVoiceKey(target.environmentId, target.threadId));

  const stop = async (target: LiveVoiceTarget): Promise<void> => {
    const entry = entryFor(target);
    if (entry === undefined) return;
    // Someone who ends a call while it reconnects does not want it back.
    dropped.delete(entry.key);
    entry.state = "stopping";
    syncMeter(entry);
    publish();
    await entry.call.stop();
    remove(entry);
  };

  const start = async (request: LiveVoiceStartRequest): Promise<void> => {
    const target = { environmentId: request.environmentId, threadId: request.threadId };
    const key = liveVoiceKey(request.environmentId, request.threadId);
    const existing = entries.get(key);
    if (existing !== undefined) return focus(existing);
    const attempt = { ...target, attemptId: platform.newAttemptId() };
    let entry: Entry<Stream>;
    const call: LiveVoiceCall<Stream> = new LiveVoiceCall({
      acquireMedia: platform.acquireMedia,
      prepare: async () => {
        await request.ensureThread?.();
        await platform.prepare(attempt);
      },
      createPeer: () =>
        platform.createPeer({
          onFailed: () => {
            // Until the call has started, start() fails and reports it.
            if (entry.callId === null) void entry.call.stop(true);
            else drop(entry, entry.callId);
          },
          onSpeech: (event, alreadyApplied) => {
            entry.reportsSpeech = true;
            clearTimeout(entry.duckTimer);
            if (!alreadyApplied) entry.call.setPlaybackDuck(event === "started");
            if (entry.state === "active" && !entry.peerReconnecting && entry.call.microphoneReady)
              entry.telemetry?.speech(event);
          },
          onPlayback: (event) => {
            if (entry.playbackPaused === (event === "paused")) return;
            playbackEvent(entry, event);
            const call = serverStates.get(entry.environmentId)?.calls.get(entry.threadId);
            if (event === "resumed" && call?.status === "active" && call.callId === entry.callId)
              deliverHandoffs(entry, call);
          },
          onReconnecting: (reconnecting) => {
            if (entry.peerReconnecting === reconnecting) return;
            entry.peerReconnecting = reconnecting;
            if (reconnecting) {
              unduck(entry);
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
      ...target,
      key,
      call,
      state: "starting",
      callId: null,
      seen: false,
      providerInstanceId: null,
      peerReconnecting: false,
      serverPlayback: undefined,
      playbackPaused: false,
      reportsSpeech: false,
      userPhrase: undefined,
      duckTimer: undefined,
      serverPlaybackRevision: 0,
      handoffConfig: request.handoffConfig,
      sentConfig: null,
      configuring: null,
      levels: new Float32Array(LEVEL_HISTORY),
      stopMeter: null,
      view: null,
      delivered: new Set(),
      telemetry: platform.reportTiming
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
      timingHandoffs: undefined,
    };
    entries.set(key, entry);
    // Subscribe before starting so no server event for this call is missed.
    follow(request.environmentId);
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
    // Another call may have taken focus while this one connected.
    const foreground = !Array.from(entries.values()).some(
      (other) =>
        other !== entry && other.environmentId === entry.environmentId && other.state === "active",
    );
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
    /** Holding keeps the call connected while muting both directions. */
    setHeld: (target: LiveVoiceTarget, held: boolean): void => {
      const entry = entryFor(target);
      if (entry === undefined || entry.state === "starting" || entry.state === "stopping") return;
      if (!held) return focus(entry);
      hold(entry);
      publish();
    },
    /** Settings the next handoff snapshots; a running handoff keeps its own. */
    configure: (target: LiveVoiceTarget, config: LiveVoiceHandoffConfig): void => {
      const key = liveVoiceKey(target.environmentId, target.threadId);
      const entry = entries.get(key);
      if (entry === undefined) return;
      entry.handoffConfig = config;
      sendConfig(entry);
    },
    /** Types a message into a call that is live, which answers it aloud. */
    sendText: async (target: LiveVoiceTarget, text: string): Promise<void> => {
      if (entryFor(target)?.state !== "active") throw new Error("The call is not live.");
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
    reportStagePaint: (target: LiveVoiceTarget, revision: number): void =>
      entryFor(target)?.telemetry?.painted(target.threadId, revision),
    /** The server's view of an owned call, for its live phrases and handoff progress. */
    serverCall: (target: LiveVoiceTarget): LiveVoiceServerCall | undefined =>
      entryFor(target) === undefined
        ? undefined
        : serverStates.get(target.environmentId)?.calls.get(target.threadId),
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
