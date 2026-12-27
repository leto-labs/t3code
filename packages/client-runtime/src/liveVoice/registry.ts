import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  LiveVoiceCallStatus,
  LiveVoiceEvent,
  LiveVoiceHandoffConfig,
} from "@t3tools/contracts/liveVoice";
import { splitLiveVoiceText } from "@t3tools/shared/liveVoiceText";

import { LiveVoiceCall, type LiveVoiceMedia, type LiveVoicePeer } from "./call.ts";

interface LiveVoiceHandoff {
  readonly kind: "handoff" | "checkin";
  readonly text: string;
  readonly done: boolean;
  readonly deliveredByServer?: boolean | undefined;
}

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
            phrases: [],
          },
        ]),
      ),
    };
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
        }
      : event.type === "handoff"
        ? {
            ...base,
            handoffs: new Map(base.handoffs).set(event.handoffId, {
              kind: event.kind,
              text: event.text,
              done: event.done,
              deliveredByServer: event.deliveredByServer,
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
  /** The remote side spoke while held. */
  readonly responseWaiting: boolean;
  /** Hold mutes but cannot record, so what is said meanwhile is lost. */
  readonly replayUnavailable: boolean;
  /** What was said on hold, which plays only when asked for. */
  readonly missedAudio: "none" | "ready" | "playing";
  /** The Codex account the call runs on, once the server says. */
  readonly providerInstanceId: ProviderInstanceId | null;
  /** The media path or the T3 connection dropped and may come back. */
  readonly reconnecting: boolean;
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
  /** Remote audio arrived while held. */
  readonly onResponseWaiting: () => void;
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
  /** A call ended without anyone ending it, and can be rejoined. */
  readonly reportDropped: (target: LiveVoiceTarget, error: string | undefined) => void;
}

/** What to ask for again, and the call that dropped, which may still look live to the server. */
interface DroppedCall {
  readonly request: LiveVoiceStartRequest;
  readonly callId: string;
}

interface Entry<Stream> extends LiveVoiceTarget {
  readonly key: string;
  readonly call: LiveVoiceCall<Stream>;
  state: LiveVoiceCallView["state"];
  callId: string | null;
  /** The server state has shown this call, so its absence now means it ended. */
  seen: boolean;
  responseWaiting: boolean;
  replayUnavailable: boolean;
  missedAudio: LiveVoiceCallView["missedAudio"];
  readonly request: LiveVoiceStartRequest;
  providerInstanceId: ProviderInstanceId | null;
  peerReconnecting: boolean;
  handoffConfig: LiveVoiceHandoffConfig | undefined;
  sentConfig: string | null;
  configuring: { retryOnFailure: boolean } | null;
  /** Newest last, and changed in place, so a meter that remounts draws the same call. */
  readonly levels: Float32Array;
  stopMeter: (() => void) | null;
  view: LiveVoiceCallView | null;
  readonly delivered: Set<string>;
}

/** More levels than any meter draws at once. */
const LEVEL_HISTORY = 128;
const SILENT_LEVELS = new Float32Array(LEVEL_HISTORY);
/** Room noise below this draws as silence. */
const SILENCE = 0.015;

export const liveVoiceKey = (environmentId: EnvironmentId, threadId: ThreadId): string =>
  `${environmentId}:${threadId}`;

/**
 * Calls this client owns, kept outside any view so they survive navigation.
 * In each environment one call has the microphone and speaker; the others are held.
 */
export function createLiveVoiceRegistry<Stream>(platform: LiveVoicePlatform<Stream>) {
  const entries = new Map<string, Entry<Stream>>();
  const followers = new Map<EnvironmentId, () => void>();
  const serverStates = new Map<EnvironmentId, LiveVoiceServerState>();
  const linkDown = new Set<EnvironmentId>();
  const listeners = new Set<() => void>();
  const levelListeners = new Map<string, Set<() => void>>();
  /** Calls that dropped and were not rejoined or dismissed. */
  let dropped: ReadonlyMap<string, DroppedCall> = new Map();
  /** Attempt ids of typed messages that failed, by their thread and text. */
  const unconfirmedTexts = new Map<string, string>();
  let snapshot: ReadonlyMap<string, LiveVoiceCallView> = new Map();

  const viewOf = (entry: Entry<Stream>): LiveVoiceCallView => {
    const next: LiveVoiceCallView = {
      state: entry.state,
      responseWaiting: entry.responseWaiting,
      replayUnavailable: entry.replayUnavailable,
      missedAudio: entry.missedAudio,
      providerInstanceId: entry.providerInstanceId,
      reconnecting: entry.peerReconnecting || linkDown.has(entry.environmentId),
    };
    const previous = entry.view;
    if (
      previous !== null &&
      previous.state === next.state &&
      previous.responseWaiting === next.responseWaiting &&
      previous.replayUnavailable === next.replayUnavailable &&
      previous.missedAudio === next.missedAudio &&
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
    const metering = entry.state === "active" && stream !== undefined && entries.has(entry.key);
    if (metering && entry.stopMeter === null) {
      entry.stopMeter = platform.startMeter(stream, (level) => addLevel(entry, level));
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
    syncMeter(entry);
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

  const setDropped = (key: string, call: DroppedCall | null) => {
    if (call === null && !dropped.has(key)) return;
    const next = new Map(dropped);
    if (call === null) next.delete(key);
    else next.set(key, call);
    dropped = next;
  };

  /** Ends a call nobody ended, which its thread then offers to rejoin. */
  const drop = (entry: Entry<Stream>, callId: string, error?: string) => {
    if (entries.get(entry.key) !== entry) return;
    const { handoffConfig, request } = entry;
    // The draft became a thread when the call started.
    const { ensureThread: _, ...again } = request;
    setDropped(entry.key, {
      callId,
      request: { ...again, ...(handoffConfig === undefined ? {} : { handoffConfig }) },
    });
    remove(entry);
    void entry.call.stop(true);
    platform.reportDropped({ environmentId: entry.environmentId, threadId: entry.threadId }, error);
  };

  const hold = (entry: Entry<Stream>) => {
    if (entry.state === "held") return;
    entry.missedAudio = "none";
    entry.replayUnavailable = !entry.call.hold();
    if (entry.state === "active") entry.state = "held";
    syncMeter(entry);
  };

  const release = (entry: Entry<Stream>) => {
    if (entry.state === "held") {
      entry.state = "active";
      entry.missedAudio = entry.call.resume() ? "ready" : "none";
    } else entry.call.resume();
    entry.responseWaiting = false;
    entry.replayUnavailable = false;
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
      entry.delivered.add(handoffId);
      // A held call answers into its hold buffer, so a check-in is not lost.
      for (const frame of encodeHandoffResult(handoffId, handoff.text))
        entry.call.sendRealtimeEvent(frame);
    }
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
        entry.sentConfig = key;
        entry.configuring = null;
        sendConfig(entry);
      },
      () => {
        entry.sentConfig = null;
        entry.configuring = null;
        if (update.retryOnFailure || JSON.stringify(entry.handoffConfig) !== key) sendConfig(entry);
      },
    );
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
    setDropped(entry.key, null);
    entry.state = "stopping";
    syncMeter(entry);
    publish();
    await entry.call.stop();
    remove(entry);
  };

  const start = async (request: LiveVoiceStartRequest, rejoinOf?: string): Promise<void> => {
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
          onReconnecting: (reconnecting) => {
            if (entry.peerReconnecting === reconnecting) return;
            entry.peerReconnecting = reconnecting;
            publish();
          },
          onResponseWaiting: () => {
            if (entry.state !== "held" || entry.responseWaiting) return;
            entry.responseWaiting = true;
            publish();
          },
        }),
      start: (offerSdp) => {
        const handoffConfig = entry.handoffConfig;
        entry.sentConfig = handoffConfig === undefined ? null : JSON.stringify(handoffConfig);
        return platform.start(attempt, {
          offerSdp,
          ...(rejoinOf === undefined ? {} : { rejoinOf }),
          ...(handoffConfig === undefined ? {} : { handoffConfig }),
        });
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
      responseWaiting: false,
      replayUnavailable: false,
      missedAudio: "none",
      request,
      providerInstanceId: null,
      peerReconnecting: false,
      handoffConfig: request.handoffConfig,
      sentConfig: null,
      configuring: null,
      levels: new Float32Array(LEVEL_HISTORY),
      stopMeter: null,
      view: null,
      delivered: new Set(),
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
    if (entries.get(key) !== entry) return;
    // Until here, a dropped call could still be rejoined with another try.
    setDropped(key, null);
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
    sendConfig(entry);
    reconcile(entry);
  };

  return {
    start: (request: LiveVoiceStartRequest): Promise<void> => start(request),
    stop,
    /** Holding keeps the call connected and records what the other side says. */
    setHeld: (target: LiveVoiceTarget, held: boolean): void => {
      const entry = entryFor(target);
      if (entry === undefined || entry.state === "starting" || entry.state === "stopping") return;
      if (!held) return focus(entry);
      hold(entry);
      publish();
    },
    /** Plays what was said on hold beside the live call, whose microphone stays open. */
    playMissed: async (target: LiveVoiceTarget): Promise<void> => {
      const entry = entryFor(target);
      if (entry?.missedAudio !== "ready") return;
      entry.missedAudio = "playing";
      publish();
      await entry.call.playMissed().catch(() => undefined);
      // A hold ends it early, and the next resume offers what is left.
      if (entry.missedAudio !== "playing") return;
      entry.missedAudio = "none";
      publish();
    },
    dismissMissed: (target: LiveVoiceTarget): void => {
      const entry = entryFor(target);
      if (entry === undefined || entry.missedAudio === "none") return;
      entry.missedAudio = "none";
      entry.call.dismissMissed();
      publish();
    },
    /** Calls that ended without anyone ending them, by thread. */
    getDropped: (): ReadonlyMap<string, DroppedCall> => dropped,
    /** Calls again the way a dropped call was started. The offer stays until that works. */
    rejoin: async (target: LiveVoiceTarget): Promise<void> => {
      const call = dropped.get(liveVoiceKey(target.environmentId, target.threadId));
      if (call !== undefined) await start(call.request, call.callId);
    },
    dismissDropped: (target: LiveVoiceTarget): void => {
      setDropped(liveVoiceKey(target.environmentId, target.threadId), null);
      publish();
    },
    /** Settings the next handoff snapshots; a running handoff keeps its own. */
    configure: (target: LiveVoiceTarget, config: LiveVoiceHandoffConfig): void => {
      const key = liveVoiceKey(target.environmentId, target.threadId);
      const left = dropped.get(key);
      // A rejoined call must not hand over with permissions that were tightened since it dropped.
      if (left !== undefined)
        setDropped(key, { ...left, request: { ...left.request, handoffConfig: config } });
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
