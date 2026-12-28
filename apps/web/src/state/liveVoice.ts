import { getMessages, msg, type M } from "gt-react";
import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  createLiveVoiceRegistry,
  liveVoiceKey,
  type LiveVoiceCallView,
  type LiveVoicePlatform,
  type LiveVoiceServerCall,
  type LiveVoiceStartRequest,
} from "@t3tools/client-runtime/live-voice";
import { createLiveVoiceEnvironmentAtoms } from "@t3tools/client-runtime/state/live-voice";
import { READ_ALOUD_LEVEL_INTERVAL_MS, smoothReadAloudLevel } from "@t3tools/shared/read-aloud";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  type ConnectedChime,
  createLiveVoicePeer,
  prepareConnectedChime,
  sampleLevel,
} from "../speech/liveVoicePeer";
import { buildThreadRouteParams } from "../threadRoutes";
import type { ChatMessage } from "../types";
import { environmentPresentations } from "./presentation";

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
  if (typeof error === "object" && error !== null && "message" in error) {
    return String(error.message);
  }
  return m(msg("Live voice could not start."));
}

/** The gain dictation's meter uses, so both draw one voice at one height. */
const METER_GAIN = 4;

const chimes = new WeakMap<MediaStream, ConnectedChime>();

const platform: LiveVoicePlatform<MediaStream> = {
  acquireMedia: async (signal) => {
    signal.throwIfAborted();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture needs a secure (HTTPS) connection to T3.");
    }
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
  reportDropped: (_target, error) => {
    void getMessages().then((m) =>
      toastManager.add({
        type: "error",
        title: m(msg("The voice call dropped")),
        ...(error === undefined ? {} : { description: error }),
      }),
    );
  },
};

/** Calls live here, not in a view, so they continue across navigation. */
export const liveVoiceCalls = createLiveVoiceRegistry(platform);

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
  void liveVoiceCalls.start(request).catch(reportStartFailure);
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
  call: LiveVoiceServerCall | undefined,
): ReadonlyArray<ChatMessage> {
  if (call === undefined) return EMPTY_MESSAGES;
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
  const messages = call.phrases.map((phrase, index) =>
    message(
      phrase.messageId ?? `voice-live:${threadId}:${call.callId}:${phrase.role}:${index}`,
      phrase.role,
      phrase.text,
      phrase.messageId === undefined,
    ),
  );
  return messages.length === 0 ? EMPTY_MESSAGES : messages;
}

/** Live phrases of this client's call, shown until their saved rows load. */
export function useLiveVoiceTimelineMessages(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<ChatMessage> {
  const call = useSyncExternalStore(liveVoiceCalls.subscribe, () =>
    threadRef === null ? undefined : liveVoiceCalls.serverCall(threadRef),
  );
  return threadRef === null ? EMPTY_MESSAGES : timelineMessages(threadRef.threadId, call);
}
