import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EMPTY_LIVE_VOICE_SERVER_STATE, reduceLiveVoiceEvent } from "../liveVoice/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createLiveVoiceEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    prepare: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:prepare",
      tag: WS_METHODS.liveVoicePrepare,
    }),
    configure: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:configure",
      tag: WS_METHODS.liveVoiceConfigure,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:start",
      tag: WS_METHODS.liveVoiceStart,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:stop",
      tag: WS_METHODS.liveVoiceStop,
    }),
    sendText: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:send-text",
      tag: WS_METHODS.liveVoiceSendText,
    }),
    switchThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:switch-thread",
      tag: WS_METHODS.liveVoiceSwitchThread,
    }),
    refreshContext: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:refresh-context",
      tag: WS_METHODS.liveVoiceRefreshContext,
    }),
    reportTiming: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:live-voice:report-timing",
      tag: WS_METHODS.liveVoiceReportTiming,
    }),
    /** The voice each Codex account has saved in ChatGPT. */
    accountVoices: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:live-voice:account-voices",
      tag: WS_METHODS.liveVoiceAccountVoices,
      // The server keeps recent reads, so a page that opens again asks and shows a changed voice.
      idleTtlMs: 0,
    }),
    /** Folded so a reader of the latest value never misses an event. */
    serverState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:live-voice:server-state",
      tag: WS_METHODS.liveVoiceSubscribe,
      idleTtlMs: 0,
      transform: (events) =>
        events.pipe(Stream.scan(() => EMPTY_LIVE_VOICE_SERVER_STATE, reduceLiveVoiceEvent)),
    }),
  };
}
