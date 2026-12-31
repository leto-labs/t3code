import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  releaseComposerDraftModelSelection,
  updateComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { smoothReadAloudLevel } from "@t3tools/shared/read-aloud";
import {
  createLiveVoiceRegistry,
  followLiveVoiceActivity,
  liveVoiceKey,
  messagesAtWork,
  type LiveVoiceActivity,
  type LiveVoiceCallView,
  type LiveVoicePeerEvents,
  type LiveVoicePlatform,
  type LiveVoiceStartRequest,
  type LiveVoiceTarget,
} from "@t3tools/client-runtime/live-voice";
import { chosenLiveVoiceEngine } from "@t3tools/client-runtime/live-voice-accounts";
import {
  createLiveVoiceCaptions,
  keepLiveVoiceExchange,
  type LiveVoiceCaptions,
} from "@t3tools/client-runtime/live-voice-captions";
import { getEnvironmentStreamingVoiceUrl } from "@t3tools/client-runtime/live-voice-streaming";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import type { ServerConfig } from "@t3tools/contracts/server";
import { createLiveVoiceEnvironmentAtoms } from "@t3tools/client-runtime/state/live-voice";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { requireOptionalNativeModule } from "expo";
import * as Updates from "expo-updates";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { AppRegistry, AppState, PermissionsAndroid, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import {
  acquireAudioSession,
  activateLiveVoiceAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";
import { uuidv4 } from "../../lib/uuid";
import { loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useThreadStructureValue } from "../../state/use-thread-detail";
import { spokenLanguageAtom } from "../voice-input/spokenLanguage";
import { runSpeech } from "../voice-input/voiceDestination";
import { createVoiceRecordingPermission } from "../voice-input/voiceRecordingPermission";
import { beginCallPlace } from "./callPlace";
import { createNativeCrashReport, parseNativeCrash } from "./nativeCrash";
import { type NativeStreamingAudio, openStreamingAudio } from "./streamingAudio";

async function notificationLabels(thread: string) {
  const m = await getMessages();
  return {
    title: m(msg("Voice call")),
    thread: thread || m(msg("Untitled thread")),
    connecting: m(msg("Connecting")),
    // An older app says this whether the microphone is muted or not.
    live: m(msg("Call in progress")),
    unmuted: m(msg("Microphone on")),
    muted: m(msg("Microphone muted")),
    held: m(msg("Paused by a phone call or another app")),
    reconnecting: m(msg("Reconnecting")),
    mute: m(msg({ context: "turn off the microphone of a call" })`Mute`),
    unmute: m(msg({ context: "turn the microphone of a call back on" })`Unmute`),
    // Android cuts these after about seven letters, so the two mutes must not begin alike.
    "mute-replies": m(msg({ context: "stop hearing the replies of a call" })`Silence`),
    "unmute-replies": m(msg({ context: "hear the replies of a call again" })`Speak`),
    resume: m(msg({ context: "resume a held call" })`Resume`),
    end: m(msg("End call")),
  };
}

type NativeEvent =
  | "end"
  | "hold"
  | "resume"
  | "mute"
  | "unmute"
  | "mute-replies"
  | "unmute-replies"
  | "interrupted"
  | "focus-unavailable"
  | "connected"
  | "reconnecting"
  | "speech-started"
  | "speech-stopped"
  | "reply-started"
  | "failed";

type NativeEvents = {
  onCallEvent: (event: { readonly id: string; readonly event: NativeEvent }) => void;
};

interface NativeLiveVoice extends Partial<Omit<NativeStreamingAudio, "addListener">> {
  addListener(event: "onCallEvent", listener: NativeEvents["onCallEvent"]): { remove(): void };
  addListener(...listener: Parameters<NativeStreamingAudio["addListener"]>): { remove(): void };
  start(id: string, labels: Awaited<ReturnType<typeof notificationLabels>>): Promise<void>;
  createOffer(id: string): Promise<string>;
  setLocalDescription(id: string, sdp: string): Promise<void>;
  gatherLocalDescription(id: string): Promise<string | null>;
  setRemoteDescription(id: string, sdp: string): Promise<void>;
  sendRealtimeEvent(id: string, message: string): Promise<void>;
  setReady(id: string): Promise<void>;
  setReconnecting?(id: string, isReconnecting: boolean): Promise<void>;
  setThread?(id: string, name: string): Promise<void>;
  getMicrophoneLevel?(id: string): Promise<number>;
  getPlaybackLevel?(id: string): Promise<number | null>;
  setPlaybackMuted?(id: string, muted: boolean): Promise<void>;
  setMicrophoneMuted?(id: string, muted: boolean): Promise<void>;
  confirmMute?(id: string): void;
  setHeld(id: string, held: boolean): Promise<boolean>;
  stop(id: string): Promise<void>;
  readLastCrash?(): string | null;
  clearLastCrash?(): void;
}

const native =
  Platform.OS === "android" ? requireOptionalNativeModule<NativeLiveVoice>("T3LiveVoice") : null;

const rpc = createLiveVoiceEnvironmentAtoms(connectionAtomRuntime);

export const liveVoiceStartPermission = rpc.start.permissionAtom;
export const liveVoiceAccountVoices = rpc.accountVoices;
export const supportsLiveVoice = native !== null;

const canStream = (
  module: NativeLiveVoice | null,
): module is NativeLiveVoice & NativeStreamingAudio => module?.startStreaming !== undefined;
/** False on an app that is older than its JavaScript, whose calls all run on Codex Live. */
const supportsStreamingVoice = canStream(native);

/** Settles once the latest streaming session is over. */
let streamingSession = Promise.resolve();
// Native code starts this with each streaming call, to keep its timers running.
if (supportsStreamingVoice)
  AppRegistry.registerHeadlessTask("T3LiveVoiceTimers", () => () => streamingSession);

/** The engine the next call in this environment runs on. */
export const liveVoiceEngine = ({
  environment,
  settings,
}: Pick<ServerConfig, "environment" | "settings">) =>
  supportsStreamingVoice ? chosenLiveVoiceEngine(settings, environment.capabilities) : "codex_live";

const repliesMutedAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) && preferences.value.liveVoiceRepliesMuted === true;
});

/** Whether this device shows the replies of streaming calls without their voice. */
export const useLiveVoiceRepliesMuted = () => useAtomValue(repliesMutedAtom);
export const setLiveVoiceRepliesMuted = (liveVoiceRepliesMuted: boolean) =>
  void run(saveMobilePreferences, { liveVoiceRepliesMuted }).catch(() => undefined);

/** Named as on the web, which also has a very large size for a room. */
export const LIVE_VOICE_CAPTIONS_SIZES = ["off", "normal", "large"] as const;
type LiveVoiceCaptionsSize = (typeof LIVE_VOICE_CAPTIONS_SIZES)[number];

const captionsSizeAtom = Atom.make((get): LiveVoiceCaptionsSize => {
  const preferences = get(mobilePreferencesAtom);
  return (
    (AsyncResult.isSuccess(preferences) && preferences.value.liveVoiceCaptionsSize) || "normal"
  );
});

/** The size of the captions of calls on this device. */
export const useLiveVoiceCaptionsSize = () => useAtomValue(captionsSizeAtom);
export const setLiveVoiceCaptionsSize = (liveVoiceCaptionsSize: LiveVoiceCaptionsSize) =>
  void run(saveMobilePreferences, { liveVoiceCaptionsSize }).catch(() => undefined);

async function run<W, A, E>(command: AtomCommand<W, A, E>, value: W): Promise<A> {
  const result = await runAtomCommand(appAtomRegistry, command, value, { reportFailure: false });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

/** Builds with expo-updates show its crash log instead, so there the record stays unseen and unsent. */
export const usesNativeCrashRecord = !Updates.isEnabled && native?.readLastCrash !== undefined;

/** The exception that last took the app down, until it is cleared or a newer one replaces it. */
export const readNativeCrash = () => parseNativeCrash(native?.readLastCrash?.());
export const clearNativeCrash = () => native?.clearLastCrash?.();

/** Has one connected environment log how the app last crashed, once for each crash. */
export function installNativeCrashReport(): () => void {
  if (!usesNativeCrashRecord || readNativeCrash() === null) return () => {};
  const offer = createNativeCrashReport({
    readCrash: readNativeCrash,
    loadPreferences,
    send: (environmentId, clientCrash) =>
      run(rpc.reportTiming, {
        environmentId,
        input: { attemptId: clientCrash.id, clientCrash },
      }),
    markReported: async (reportedCrashId) => {
      await run(saveMobilePreferences, { reportedCrashId });
    },
  });
  const stop = appAtomRegistry.subscribe(
    connectedEnvironmentIdsAtom,
    (environmentIds) => {
      void offer(environmentIds).then((over) => {
        if (over) stop();
      });
    },
    { immediate: true },
  );
  return stop;
}

async function ensurePermissions(signal: AbortSignal) {
  const m = await getMessages();
  signal.throwIfAborted();
  const permission = createVoiceRecordingPermission(() => {});
  signal.addEventListener("abort", permission.dispose, { once: true });
  try {
    if (!(await permission.requestPermission()).granted) {
      throw new Error(m(msg("Allow microphone access in Android Settings to start a call.")));
    }
  } finally {
    signal.removeEventListener("abort", permission.dispose);
    permission.dispose();
  }
  signal.throwIfAborted();

  if (Number(Platform.Version) >= 33) {
    await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(
      () => undefined,
    );
  }
  if (AppState.currentState === "active" || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      subscription.remove();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") finish();
    });
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** One native call. A rejoin opens another. */
interface NativeCall {
  readonly id: string;
  readonly lifecycle: AbortController;
  peerEvents?: LiveVoicePeerEvents | undefined;
  releaseMedia?: () => void;
  /** Another app took call audio before this call was live. */
  interrupted?: boolean;
  /** On a streaming call, how loud the microphone is. */
  level?: number;
}

function endNativeCall(call: NativeCall | null) {
  call?.lifecycle.abort();
  call?.releaseMedia?.();
}

const CALL_METER_INTERVAL_MS = 125;
/** Android turns the speaker back on by itself once this stops, as when the phone is locked. */
const MUTE_RENEWAL_MS = 1_000;

const droppedCalls = new Map<string, string>();
const droppedStreams = new Map<string, string>();

const reportDropped = (error: string | undefined) =>
  void getMessages().then((m) => Dialog.alert(m(msg("The voice call dropped")), error));

/** One call controller for the native audio session. */
function createCall(module: NativeLiveVoice, request: MobileLiveVoiceRequest) {
  /** Where the server has moved the call since. */
  let target: LiveVoiceTarget = {
    environmentId: request.environmentId,
    threadId: request.threadId,
  };
  let threadName = request.title;
  let leg: NativeCall | null = null;
  let connecting = false;
  const sessionOver = Promise.withResolvers<void>();

  const platform: LiveVoicePlatform<string> = {
    selectModel: ({ environmentId, threadId }, modelSelection) => {
      const key = scopedThreadKey(environmentId, threadId);
      updateComposerDraftSettings(key, { modelSelection });
      return () => releaseComposerDraftModelSelection(key, modelSelection);
    },
    acquireMedia: async (lifecycle) => {
      lifecycle.throwIfAborted();
      const call: NativeCall = { id: uuidv4(), lifecycle: new AbortController() };
      lifecycle.addEventListener("abort", () => endNativeCall(call), { once: true });
      leg = call;
      const { id } = call;
      const { signal } = call.lifecycle;
      await ensurePermissions(signal);
      const startName = threadName;
      const labels = await notificationLabels(startName);
      signal.throwIfAborted();
      let nativeStop: Promise<void> | undefined;
      const stopNative = () => (nativeStop ??= module.stop(id));
      const session = acquireAudioSession(
        "live-voice",
        () => {
          void endCall();
        },
        stopNative,
      );
      const stop = () => {
        // The native service can cancel a start that is still in flight.
        void stopNative().catch(() => {});
        void releaseAudioSession(session).catch(() => {});
      };
      call.releaseMedia = stop;
      try {
        if (!(await activateLiveVoiceAudioSession(session, () => module.start(id, labels)))) {
          throw new Error("Audio session was superseded.");
        }
        signal.throwIfAborted();
        if (threadName !== startName) void module.setThread?.(id, threadName).catch(() => {});
      } catch (error) {
        stop();
        throw error;
      }
      return {
        stream: id,
        // The native peer holds both audio directions together, including from the lock screen.
        tracks: [{ enabled: true, stop }],
      };
    },
    ...(canStream(module)
      ? {
          streaming: {
            isChosen: (environmentId) => {
              const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
              return config !== null && liveVoiceEngine(config) === "streaming";
            },
            areRepliesMuted: () => appAtomRegistry.get(repliesMutedAtom),
            openDevices: () => {
              const lifecycle = new AbortController();
              return {
                speechLanguage: appAtomRegistry.get(spokenLanguageAtom),
                microphone: platform.acquireMedia(lifecycle.signal),
                createAudio: (id, events, onFailed) => {
                  const call = leg;
                  if (call?.id !== id) throw new Error("The call ended.");
                  call.peerEvents = { onFailed, onReconnecting: () => {} };
                  streamingSession = sessionOver.promise;
                  return openStreamingAudio(module, id, events, (level) => {
                    call.level = level;
                  });
                },
                onConnected: () => {},
                onReconnecting: (isReconnecting) => {
                  if (leg === null) return;
                  void module.setReconnecting?.(leg.id, isReconnecting).catch(() => {});
                },
                close: () => lifecycle.abort(),
              };
            },
            getConnection: (environmentId) =>
              Option.getOrNull(
                appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
              ),
            getUrl: (prepared, signal) => {
              // The session can outlast its audio, while it waits for the server to confirm the end.
              signal.addEventListener("abort", () => sessionOver.resolve(), { once: true });
              if (prepared === null) throw new Error("The environment is not connected.");
              return runSpeech(getEnvironmentStreamingVoiceUrl(prepared), signal);
            },
            createSocket: (url) => new WebSocket(url),
            reportTurnError: (_target, message) =>
              void getMessages().then((m) =>
                Dialog.alert(m(msg("The call goes on, but your last request failed")), message),
              ),
            reportFailed: (_target, error) =>
              void getMessages().then((m) =>
                reportDropped(errorDisplayMessage(error, m) ?? undefined),
              ),
          },
        }
      : {}),
    createPeer: (events) => {
      if (leg === null) throw new Error("The call ended.");
      const call = leg;
      const { id } = call;
      call.peerEvents = events;
      let description: string | null = null;
      let renewal: ReturnType<typeof setInterval> | undefined;
      const mute = (muted: boolean) => {
        void module.setPlaybackMuted?.(id, muted).catch(() => {});
      };
      return {
        addMedia: () => {},
        createOffer: async () => ({ sdp: await module.createOffer(id) }),
        setLocalDescription: ({ sdp }) => module.setLocalDescription(id, sdp ?? ""),
        waitForIceGathering: async () => {
          description = await module.gatherLocalDescription(id);
        },
        localDescriptionSdp: () => description ?? undefined,
        setRemoteDescription: ({ sdp }) => module.setRemoteDescription(id, sdp),
        sendRealtimeEvent: (message) => {
          void module.sendRealtimeEvent(id, message).catch(() => {});
        },
        readPlaybackLevel: async () => (await module.getPlaybackLevel?.(id)) ?? null,
        setPlaybackMuted: (muted) => {
          clearInterval(renewal);
          renewal = muted ? setInterval(() => mute(true), MUTE_RENEWAL_MS) : undefined;
          mute(muted);
        },
        hold: () => {
          void module.setHeld(id, true).catch(() => {});
        },
        resume: () => {
          void module.setHeld(id, false).catch(() => {});
        },
        setMicrophoneMuted: (muted) => {
          void module.setMicrophoneMuted?.(id, muted).catch(() => {});
        },
        close: () => {
          clearInterval(renewal);
          call.peerEvents = undefined;
        },
      };
    },
    startMeter: (id, onLevel) => {
      if (!module.getMicrophoneLevel) return () => {};
      const call = leg;
      let active = true;
      let reading = false;
      let smoothed = 0;
      const timer = setInterval(() => {
        if (reading || AppState.currentState !== "active" || !module.getMicrophoneLevel) return;
        reading = true;
        const { level } = call ?? {};
        void (level === undefined ? module.getMicrophoneLevel(id) : Promise.resolve(level))
          .then((level) => {
            if (!active) return;
            const loudness = Math.min(1, level * 4);
            smoothed = smoothReadAloudLevel(smoothed, loudness);
            onLevel(smoothed, loudness);
          })
          .catch(() => {})
          .finally(() => {
            reading = false;
          });
      }, CALL_METER_INTERVAL_MS);
      return () => {
        active = false;
        clearInterval(timer);
      };
    },
    newAttemptId: uuidv4,
    prepare: async ({ environmentId, ...input }) => {
      await run(rpc.prepare, { environmentId, input });
    },
    start: ({ environmentId, ...attempt }, input) =>
      run(rpc.start, { environmentId, input: { ...attempt, ...input } }),
    configure: async ({ environmentId, threadId }, handoffConfig) => {
      await run(rpc.configure, { environmentId, input: { threadId, handoffConfig } });
    },
    sendText: async ({ environmentId, threadId }, text, attemptId) => {
      await run(rpc.sendText, { environmentId, input: { threadId, text, attemptId } });
    },
    reportTiming: (environmentId, input) => {
      void run(rpc.reportTiming, { environmentId, input }).catch(() => undefined);
    },
    stop: async ({ environmentId, ...input }) => {
      await runAtomCommand(
        appAtomRegistry,
        rpc.stop,
        { environmentId, input },
        {
          reportFailure: false,
          reportDefect: false,
        },
      );
    },
    followServerState: (environmentId, onState, onLink, onCatalog) => {
      const stopState = appAtomRegistry.subscribe(
        rpc.serverState({ environmentId, input: {} }),
        (result) => {
          const state = Option.getOrUndefined(AsyncResult.value(result));
          if (state !== undefined) onState(state);
        },
        { immediate: true },
      );
      const stopLink = appAtomRegistry.subscribe(
        environmentPresentations.presentationAtom(environmentId),
        (presentation) => onLink(presentation?.connection.phase === "connected"),
        { immediate: true },
      );
      const stopCatalog = appAtomRegistry.subscribe(
        environmentCatalog.catalogValueAtom,
        onCatalog,
        {
          immediate: true,
        },
      );
      return () => {
        stopState();
        stopLink();
        stopCatalog();
      };
    },
    reportDropped: (_target, error) => reportDropped(error),
  };

  const registry = createLiveVoiceRegistry(platform, droppedCalls, droppedStreams);
  const stopMuting = appAtomRegistry.subscribe(repliesMutedAtom, registry.syncRepliesMuted);
  const getView = () =>
    registry.getSnapshot().get(liveVoiceKey(target.environmentId, target.threadId)) ?? null;
  let exchange = keepLiveVoiceExchange(registry, target);
  /** The thread that the call has moved to, until the app shows it. */
  let arrival: LiveVoiceTarget | null = null;
  registry.subscribeMoves(({ show, ...moved }) => {
    target = moved;
    exchange.stop();
    exchange = keepLiveVoiceExchange(registry, moved);
    arrival = show ? moved : null;
    if (show) showThread(moved);
  });
  const subscription = module.addListener("onCallEvent", ({ id, event }) => {
    const call = leg;
    if (call === null || id !== call.id || call.lifecycle.signal.aborted) return;
    switch (event) {
      case "hold":
      case "resume":
        registry.setHeld(target, event === "hold");
        break;
      case "mute":
        // Until this, native code refuses to unmute, as that would be from before.
        module.confirmMute?.(id);
        registry.setMicrophoneMuted(target, true);
        break;
      case "unmute":
        registry.setMicrophoneMuted(target, false);
        break;
      case "mute-replies":
        module.confirmRepliesMute?.();
        setLiveVoiceRepliesMuted(true);
        break;
      case "unmute-replies":
        setLiveVoiceRepliesMuted(false);
        break;
      case "speech-started":
      case "speech-stopped":
        call.peerEvents?.onSpeech?.(event === "speech-started" ? "started" : "stopped");
        break;
      case "reply-started":
        call.peerEvents?.onReply?.();
        break;
      case "connected":
      case "reconnecting":
        call.peerEvents?.onReconnecting(event === "reconnecting");
        break;
      // Nobody ended these calls. Without a peer yet, creating one fails and start() reports it.
      case "interrupted":
        call.interrupted = true;
        call.peerEvents?.onFailed();
        break;
      case "failed":
        call.peerEvents?.onFailed();
        break;
      case "end":
        void endCall();
        break;
      case "focus-unavailable":
        void showFocusError();
        break;
    }
  });

  async function connect(begin: () => Promise<void>) {
    connecting = true;
    try {
      await begin();
      if (leg !== null && getView() !== null) await module.setReady(leg.id);
    } catch (error) {
      const interrupted = leg?.interrupted === true;
      endNativeCall(leg);
      if (!interrupted) throw error;
      const m = await getMessages();
      throw new Error(m(msg("Another app is using call audio.")), { cause: error });
    } finally {
      connecting = false;
    }
  }

  return {
    request,
    getTarget: () => target,
    getView,
    isOver: () => !connecting && getView() === null,
    getLevels: (on: LiveVoiceTarget) => registry.getLevels(on),
    hasMeter: module.getMicrophoneLevel !== undefined,
    /** Levels belong to a thread, so a view follows `getTarget` with a new subscription. */
    subscribeLevel: (on: LiveVoiceTarget, listener: () => void) =>
      registry.subscribeLevel(on, listener),
    subscribe: registry.subscribe,
    getActivity: (_on: LiveVoiceTarget, atWork: ReadonlyArray<MessageId>) =>
      registry.getActivity(target, atWork),
    getWorkingSince: (atWork: ReadonlyArray<MessageId>) => registry.getWorkingSince(target, atWork),
    setMicrophoneMuted: (muted: boolean) => registry.setMicrophoneMuted(target, muted),
    /** For the notification, which native code shows. */
    setThreadName: (name: string) => {
      threadName = name;
      if (leg !== null) void module.setThread?.(leg.id, name).catch(() => {});
    },
    captionsFor: (on: LiveVoiceTarget) => createLiveVoiceCaptions(registry, on),
    /** What was last said on the thread where the call is now. */
    getExchange: () => exchange,
    takeArrival: (on: LiveVoiceTarget) => {
      const isArriving =
        arrival?.environmentId === on.environmentId && arrival.threadId === on.threadId;
      if (isArriving) arrival = null;
      return isArriving;
    },
    reportStagePaint: registry.reportStagePaint,
    reportThreadShown: registry.reportThreadShown,
    configure: registry.configure,
    /** After another app took the sound. Only the user does this, as it opens the microphone. */
    resume: async () => {
      const call = leg;
      if (call === null) return;
      if (await module.setHeld(call.id, false)) registry.setHeld(target, false);
      else if (!call.lifecycle.signal.aborted) await showFocusError();
    },
    start: () => connect(() => registry.start(request)),
    stop: () => {
      exchange.stop();
      subscription.remove();
      stopMuting();
      endNativeCall(leg);
      return registry.stop(target);
    },
  };
}

async function showFocusError() {
  const m = await getMessages();
  Dialog.alert(m(msg("Could not resume the call")), m(msg("Another app is using call audio.")));
}

interface MobileLiveVoiceRequest extends LiveVoiceStartRequest {
  readonly title: string;
}

type Call = ReturnType<typeof createCall>;
let current: Call | null = null;
let unsubscribe: (() => void) | undefined;
let snapshot: {
  readonly call: Call;
  /** The thread the call is on, which the server can change. */
  readonly target: LiveVoiceTarget;
  readonly view: LiveVoiceCallView;
} | null = null;
const listeners = new Set<() => void>();

function publish() {
  if (current?.isOver()) {
    void endCall();
    return;
  }
  const view = current?.getView() ?? null;
  const target = current?.getTarget();
  if (snapshot?.call === current && snapshot.view === view && snapshot.target === target) return;
  snapshot =
    current === null || target === undefined || view === null
      ? null
      : { call: current, target, view };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Codex makes the voice of the other calls, so those cannot mute their replies. */
export const isStreamingCall = (view: LiveVoiceCallView) => view.takesText === false;

/** Only native code can keep all of a muted moment on the phone, which an older app does not. */
export const canMuteMicrophone = (view: LiveVoiceCallView) =>
  (isStreamingCall(view) ? native?.setMicrophoneSilent : native?.setMicrophoneMuted) !== undefined;

export function useMobileLiveVoice() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

const NO_MESSAGES: ReadonlyArray<MessageId> = [];

/** Only a streaming call has to look at the thread for what it works on. */
function useMessagesAtWork({ target, view }: NonNullable<typeof snapshot>) {
  const isStreaming = isStreamingCall(view);
  const answered = useThreadStructureValue(isStreaming ? target : null, messagesAtWork);
  return isStreaming ? answered : NO_MESSAGES;
}

/** Apart from the call's view, so that only what shows it renders with each turn. */
export function useMobileLiveVoiceActivity(
  active: NonNullable<typeof snapshot>,
): LiveVoiceActivity {
  const { call, target } = active;
  const atWork = useMessagesAtWork(active);
  const activity = useMemo(
    () => followLiveVoiceActivity(call, target, atWork),
    [call, target, atWork],
  );
  return useSyncExternalStore(activity.subscribe, activity.getSnapshot);
}

/** Since when it has been thinking, for a clock beside that. */
export function useMobileLiveVoiceWorkingSince(
  active: NonNullable<typeof snapshot>,
): number | undefined {
  const atWork = useMessagesAtWork(active);
  return useSyncExternalStore(active.call.subscribe, () => active.call.getWorkingSince(atWork));
}

const NO_CALLS: ReadonlySet<string> = new Set();

/** The thread of the call on this phone, for the thread lists. */
export function useCalledThreadKeys(): ReadonlySet<string> {
  const target = useSyncExternalStore(subscribe, () => snapshot?.target);
  return useMemo(
    () =>
      target === undefined
        ? NO_CALLS
        : new Set([liveVoiceKey(target.environmentId, target.threadId)]),
    [target],
  );
}

const noCaptions = { subscribe: () => () => {}, getSnapshot: () => null };

/** What is being said on this thread's call, for a view that covers the thread. */
export function useMobileLiveVoiceCaptions(target: LiveVoiceTarget): LiveVoiceCaptions | null {
  const { environmentId, threadId } = target;
  const call = useSyncExternalStore(subscribe, () =>
    snapshot?.target.environmentId === environmentId && snapshot.target.threadId === threadId
      ? snapshot.call
      : null,
  );
  const captions = useMemo(
    () => call?.captionsFor({ environmentId, threadId }) ?? noCaptions,
    [call, environmentId, threadId],
  );
  return useSyncExternalStore(captions.subscribe, captions.getSnapshot);
}

export function reportMobileLiveVoiceStagePaint(target: LiveVoiceTarget, revision: number): void {
  current?.reportStagePaint(target, revision);
}

/** Whether the call has just moved to this thread, rather than the user having opened it. Tells once. */
export function takeMobileLiveVoiceArrival(target: LiveVoiceTarget): boolean {
  return current?.takeArrival(target) === true;
}

export function reportMobileLiveVoiceThreadShown(target: LiveVoiceTarget): void {
  current?.reportThreadShown(target);
}

export function liveVoiceBlocksDictation(): boolean {
  return Boolean(snapshot?.view);
}

export function useLiveVoiceBlocksDictation(): boolean {
  return useSyncExternalStore(subscribe, liveVoiceBlocksDictation);
}

let showThread: (target: LiveVoiceTarget) => void = () => {};
export const showCalledThread = (target: LiveVoiceTarget) => showThread(target);

/** Sets how the app shows the thread a call has moved to. */
export function installLiveVoiceNavigation(navigate: (path: string) => void): () => void {
  showThread = ({ environmentId, threadId }) =>
    navigate(`/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`);
  return () => {
    showThread = () => {};
  };
}

export function useMobileLiveVoiceHandoffConfig(
  { environmentId, threadId }: LiveVoiceTarget,
  { modelSelection, runtimeMode, interactionMode }: LiveVoiceHandoffConfig,
  /** The mode the composer shows, for streaming calls. The provider can lack the one picked. */
  shownRuntimeMode: LiveVoiceHandoffConfig["runtimeMode"],
) {
  const call = useSyncExternalStore(subscribe, () =>
    current?.getTarget().environmentId === environmentId ? current : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the composer's resolved run settings to the server for the next handoff
  useEffect(() => {
    return call?.configure(
      { environmentId, threadId },
      { modelSelection, runtimeMode, interactionMode },
      { modelSelection, runtimeMode: shownRuntimeMode, interactionMode },
    );
  }, [
    call,
    environmentId,
    threadId,
    modelSelection,
    runtimeMode,
    shownRuntimeMode,
    interactionMode,
  ]);
}

async function connect(call: Call, begin: () => Promise<void>) {
  try {
    await begin();
    // It may have ended while it connected.
    publish();
  } catch (error) {
    if (current !== call) return;
    publish();
    const m = await getMessages();
    Dialog.alert(
      m(msg("Live voice could not start.")),
      errorDisplayMessage(error, m) ?? String(error),
    );
  }
}

export async function startCall(request: MobileLiveVoiceRequest) {
  if (native === null || current !== null) return;
  const call = createCall(native, request);
  current = call;
  beginCallPlace(request);
  unsubscribe = call.subscribe(publish);
  await connect(call, call.start);
}

/** Ends the active call. */
export async function endCall() {
  const call = current;
  if (!call) return;
  unsubscribe?.();
  unsubscribe = undefined;
  current = null;
  publish();
  await call.stop();
}
