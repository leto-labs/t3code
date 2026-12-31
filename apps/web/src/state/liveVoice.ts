import { useComposerDraftStore } from "../composerDraftStore";
import { useAtomValue } from "@effect/atom-react";
import { getMessages, msg, type M } from "gt-react";
import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  createLiveVoiceRegistry,
  followLiveVoiceActivity,
  liveVoiceKey,
  messagesAtWork,
  type LiveVoiceActivity,
  type LiveVoiceCallView,
  type LiveVoicePhrase,
  type LiveVoicePlatform,
  type LiveVoiceStartRequest,
  type LiveVoiceTarget,
  type StreamingVoicePlatform,
} from "@t3tools/client-runtime/live-voice";
import { chosenLiveVoiceEngine } from "@t3tools/client-runtime/live-voice-accounts";
import { getEnvironmentStreamingVoiceUrl } from "@t3tools/client-runtime/live-voice-streaming";
import { createLiveVoiceEnvironmentAtoms } from "@t3tools/client-runtime/state/live-voice";
import { READ_ALOUD_LEVEL_INTERVAL_MS, smoothReadAloudLevel } from "@t3tools/shared/read-aloud";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useSyncExternalStore } from "react";

import { preloadStageDiagram } from "../components/chat/rightPanelSurfacePreload";
import { toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
} from "../hooks/useLocalStorage";
import { getClientSettings } from "../hooks/useSettings";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  type ConnectedChime,
  createLiveVoicePeer,
  prepareConnectedChime,
  sampleLevel,
} from "../speech/liveVoicePeer";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import {
  createStreamingVoiceAudio,
  prepareStreamingVoiceOutput,
  STREAMING_VOICE_MICROPHONE,
} from "../speech/streamingVoiceAudio";
import { buildThreadRouteParams } from "../threadRoutes";
import type { ChatMessage } from "../types";
import { useThreadStructureValue } from "./entities";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { readPreparedConnection } from "./session";

export const liveVoiceEnvironment = createLiveVoiceEnvironmentAtoms(connectionAtomRuntime);

async function run<W, A, E>(command: AtomCommand<W, A, E>, value: W): Promise<A> {
  const result = await runAtomCommand(appAtomRegistry, command, value, { reportFailure: false });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

export function liveVoiceErrorMessage(error: unknown, m: M): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError")
      return m(msg("Microphone access was denied. Allow it for this site and try again."));
    if (error.name === "NotFoundError") return m(msg("No microphone was found."));
    if (error.name === "NotReadableError")
      return m(msg("The microphone is in use by another app."));
  }
  return errorDisplayMessage(error, m) ?? m(msg("Live voice could not start."));
}

/** The gain dictation's meter uses, so both draw one voice at one height. */
const METER_GAIN = 4;

const chimes = new WeakMap<MediaStream, ConnectedChime>();

const requireSecureContext = () => {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error("Microphone capture needs a secure (HTTPS) connection to T3.");
};

const liveVoiceEngineAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config === null
      ? "codex_live"
      : chosenLiveVoiceEngine(config.settings, config.environment.capabilities);
  }),
);

/** The engine the next call in this environment runs on. */
export const useLiveVoiceEngine = (environmentId: EnvironmentId) =>
  useAtomValue(liveVoiceEngineAtom(environmentId));

const REPLIES_MUTED_KEY = "t3code:live-voice-replies-muted:v1";

/** Whether this device shows the replies of streaming calls without their voice. */
export const useLiveVoiceRepliesMuted = () =>
  useLocalStorage(REPLIES_MUTED_KEY, false, Schema.Boolean);

const showDropped = async (describe: (m: M) => string | undefined) => {
  const m = await getMessages();
  const description = describe(m);
  toastManager.add({
    type: "error",
    title: m(msg("The voice call dropped")),
    ...(description === undefined ? {} : { description }),
  });
};

const streaming: StreamingVoicePlatform<MediaStream> = {
  isChosen: (environmentId) =>
    appAtomRegistry.get(liveVoiceEngineAtom(environmentId)) === "streaming",
  areRepliesMuted: () => readLocalStorageValue(REPLIES_MUTED_KEY, false, Schema.Boolean),
  openDevices: () => {
    requireSecureContext();
    const output = prepareStreamingVoiceOutput();
    const chime = prepareConnectedChime();
    return {
      speechLanguage: getClientSettings().speechLanguage,
      microphone: navigator.mediaDevices
        .getUserMedia({ audio: STREAMING_VOICE_MICROPHONE })
        .then((stream) => ({ tracks: stream.getAudioTracks(), stream })),
      createAudio: (stream, events, onFailed) =>
        createStreamingVoiceAudio(stream, events, {
          output,
          onFailed: (error) => {
            console.warn("The audio of a voice call failed.", error);
            onFailed();
          },
        }),
      onConnected: (isAudible) => void chime?.play(isAudible),
      close: () => {
        output.close();
        chime?.close();
      },
    };
  },
  getConnection: readPreparedConnection,
  getUrl: async (prepared, signal) => {
    if (prepared === null) throw new Error("The environment is not connected.");
    return runEnvironmentSpeech(getEnvironmentStreamingVoiceUrl(prepared), { signal });
  },
  createSocket: (url) => new WebSocket(url),
  reportTurnError: (_target, message) => {
    void getMessages().then((m) =>
      toastManager.add({
        type: "warning",
        title: m(msg("The call goes on, but your last request failed")),
        description: message,
      }),
    );
  },
  reportFailed: (_target, error) => void showDropped((m) => liveVoiceErrorMessage(error, m)),
};

const platform: LiveVoicePlatform<MediaStream> = {
  selectModel: (target, selection) => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(target, selection, { explicit: true, replaceOptions: true });
    const applied = store.getComposerDraft(target)?.modelSelectionByProvider[selection.instanceId];
    if (applied !== undefined) return () => store.releaseModelSelection(target, applied);
  },
  streaming,
  acquireMedia: async (signal) => {
    signal.throwIfAborted();
    requireSecureContext();
    // Nothing is awaited between the click on Call and here, so the browser allows this sound.
    const chime = prepareConnectedChime();
    if (chime !== undefined) signal.addEventListener("abort", chime.close, { once: true });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (chime !== undefined) chimes.set(stream, chime);
      return { tracks: stream.getAudioTracks(), stream };
    } catch (error) {
      chime?.close();
      throw error;
    }
  },
  createPeer: (events) => createLiveVoicePeer(events, (stream) => chimes.get(stream)),
  startMeter: (stream, onLevel) => {
    let level = 0;
    return sampleLevel(stream, READ_ALOUD_LEVEL_INTERVAL_MS, (sample) => {
      const loudness = Math.min(1, sample * METER_GAIN);
      level = smoothReadAloudLevel(level, loudness);
      onLevel(level, loudness);
    });
  },
  newAttemptId: randomUUID,
  prepare: async ({ environmentId, ...input }) => {
    await run(liveVoiceEnvironment.prepare, { environmentId, input });
  },
  start: ({ environmentId, ...attempt }, input) =>
    run(liveVoiceEnvironment.start, {
      environmentId,
      input: { ...attempt, ...input },
    }),
  configure: async (target, handoffConfig) => {
    await run(liveVoiceEnvironment.configure, {
      environmentId: target.environmentId,
      input: { threadId: target.threadId, handoffConfig },
    });
  },
  sendText: async ({ environmentId, threadId }, text, attemptId) => {
    await run(liveVoiceEnvironment.sendText, {
      environmentId,
      input: { threadId, text, attemptId },
    });
  },
  reportTiming: (environmentId, input) => {
    void run(liveVoiceEnvironment.reportTiming, { environmentId, input }).catch(() => undefined);
  },
  stop: async ({ environmentId, ...input }) => {
    await runAtomCommand(
      appAtomRegistry,
      liveVoiceEnvironment.stop,
      { environmentId, input },
      {
        reportFailure: false,
        reportDefect: false,
      },
    );
  },
  followServerState: (environmentId, onState, onLink, onCatalog) => {
    const stopState = appAtomRegistry.subscribe(
      liveVoiceEnvironment.serverState({ environmentId, input: {} }),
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
    const stopCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onCatalog, {
      immediate: true,
    });
    return () => {
      stopState();
      stopLink();
      stopCatalog();
    };
  },
  reportDropped: (_target, error) => void showDropped(() => error),
};

/** Calls live here, not in a view, so they continue across navigation. */
export const liveVoiceCalls = createLiveVoiceRegistry(platform);
if (typeof window !== "undefined")
  subscribeLocalStorageKey(REPLIES_MUTED_KEY, liveVoiceCalls.syncRepliesMuted);

/** Shows the thread a call has moved to, wherever this client is by then. */
export function startLiveVoiceNavigation(router: AnyRouter): void {
  liveVoiceCalls.subscribeMoves(({ show, ...target }) => {
    if (!show) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(target),
    });
  });
}

const reportStartFailure = async (error: unknown) => {
  if (error instanceof DOMException && error.name === "AbortError") return;
  const m = await getMessages();
  toastManager.add({
    type: "error",
    title: m(msg("Live voice could not start")),
    description: liveVoiceErrorMessage(error, m),
  });
};

export function startLiveVoiceCall(request: LiveVoiceStartRequest): void {
  // The call comes first. Its connection does not share the network with the code for diagrams.
  void liveVoiceCalls.start(request).then(preloadStageDiagram, reportStartFailure);
}

export function useLiveVoiceCall(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): LiveVoiceCallView | null {
  const key = threadId === null ? null : liveVoiceKey(environmentId, threadId);
  return useSyncExternalStore(liveVoiceCalls.subscribe, () =>
    key === null ? null : (liveVoiceCalls.getSnapshot().get(key) ?? null),
  );
}

/** Apart from the call's view, so that only what shows it renders with each turn. */
export function useLiveVoiceActivity({
  environmentId,
  threadId,
}: LiveVoiceTarget): LiveVoiceActivity {
  const target = { environmentId, threadId };
  const atWork = useThreadStructureValue(target, messagesAtWork);
  const activity = followLiveVoiceActivity(liveVoiceCalls, target, atWork);
  return useSyncExternalStore(activity.subscribe, activity.getSnapshot);
}

/** Since when it has been thinking, for a clock beside that. */
export function useLiveVoiceWorkingSince({
  environmentId,
  threadId,
}: LiveVoiceTarget): number | undefined {
  const target = { environmentId, threadId };
  const atWork = useThreadStructureValue(target, messagesAtWork);
  return useSyncExternalStore(liveVoiceCalls.subscribe, () =>
    liveVoiceCalls.getWorkingSince(target, atWork),
  );
}

/** What the user has put away, with the call it is for, which takes that along to another thread. */
const putAwayAtom = Atom.make<readonly string[]>([]).pipe(Atom.keepAlive);
type CallPart = "composer" | "pill";

const callAt = ({ environmentId, threadId }: LiveVoiceTarget) =>
  liveVoiceCalls.getSnapshot().get(liveVoiceKey(environmentId, threadId));

const isPutAway = (part: CallPart, target: LiveVoiceTarget): boolean =>
  appAtomRegistry.get(putAwayAtom).includes(`${part}:${callAt(target)?.id}`);

const putAway = (part: CallPart, target: LiveVoiceTarget, hidden: boolean): void => {
  const call = callAt(target);
  if (call === undefined) return;
  const key = `${part}:${call.id}`;
  const others = appAtomRegistry.get(putAwayAtom).filter((other) => other !== key);
  appAtomRegistry.set(putAwayAtom, hidden ? [...others, key] : others);
};

const useIsPutAway = (part: CallPart, target: LiveVoiceTarget): boolean => {
  const call = useLiveVoiceCall(target.environmentId, target.threadId);
  return useAtomValue(putAwayAtom).includes(`${part}:${call?.id}`);
};

export const isThreadOnCall = (target: LiveVoiceTarget): boolean => callAt(target) !== undefined;

/** Whether the composer of a thread is left out of its chat, for its present call only. */
export const isCallComposerHidden = (target: LiveVoiceTarget) => isPutAway("composer", target);
export const setCallComposerHidden = (target: LiveVoiceTarget, hidden: boolean) =>
  putAway("composer", target, hidden);
export const useCallComposerHidden = (target: LiveVoiceTarget) => useIsPutAway("composer", target);

/** Whether only a mark is left of the pill of a thread's present call. */
export const isCallPillHidden = (target: LiveVoiceTarget) => isPutAway("pill", target);
export const setCallPillHidden = (target: LiveVoiceTarget, hidden: boolean) =>
  putAway("pill", target, hidden);
export const useCallPillHidden = (target: LiveVoiceTarget) => useIsPutAway("pill", target);

// A held call keeps its microphone, ready to resume.
export function useLiveVoiceBlocksRecording(): boolean {
  return useSyncExternalStore(
    liveVoiceCalls.subscribe,
    () => liveVoiceCalls.getSnapshot().size > 0,
  );
}

/** Keys of every call this client owns, for sidebar ordering. */
export function useLiveVoiceCalls(): ReadonlyMap<string, LiveVoiceCallView> {
  return useSyncExternalStore(liveVoiceCalls.subscribe, liveVoiceCalls.getSnapshot);
}

const EMPTY_MESSAGES: ReadonlyArray<ChatMessage> = [];

function timelineMessages(
  threadId: ThreadId,
  callId: string,
  phrases: ReadonlyArray<LiveVoicePhrase>,
): ReadonlyArray<ChatMessage> {
  const at = new Date().toISOString();
  const message = (
    id: string,
    role: "user" | "assistant",
    text: string,
    streaming: boolean,
  ): ChatMessage => ({
    id: MessageId.make(id),
    role,
    text,
    runId: null,
    streaming,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    createdAt: at,
    updatedAt: at,
  });
  const messages = phrases.flatMap((phrase, index) =>
    // Codex can begin a phrase with only a space.
    phrase.text === ""
      ? []
      : message(
          phrase.messageId ?? `voice-live:${threadId}:${callId}:${phrase.role}:${index}`,
          phrase.role,
          phrase.text,
          phrase.messageId === undefined || phrase.streamed === true,
        ),
  );
  return messages.length === 0 ? EMPTY_MESSAGES : messages;
}

/** Live phrases of this client's call, shown until their saved rows load. */
export function useLiveVoiceTimelineMessages(
  threadRef: ScopedThreadRef | null,
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<ChatMessage> {
  const call = useSyncExternalStore(liveVoiceCalls.subscribe, () =>
    threadRef === null ? undefined : liveVoiceCalls.serverCall(threadRef),
  );
  return threadRef === null || call === undefined
    ? EMPTY_MESSAGES
    : timelineMessages(threadRef.threadId, call.callId, call.unsaved?.(rows) ?? call.phrases);
}
