import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  resolveStreamingSpeechProvider,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  type LiveVoiceStreamingSpeechProvider,
} from "@t3tools/contracts/speech";
import { msg, type M } from "gt-i18n";

import { formatConjunctionList } from "./listFormat.ts";
import { chosenLiveVoiceEngine } from "./liveVoice/accounts.ts";
import type { AudioDestination } from "./voice-input/destination.ts";

/** The keys Settings manages under Voice API keys. Other speech keys stay beside their feature. */
export const VOICE_API_KEY_PROVIDERS = [
  "elevenlabs",
  "openai",
] as const satisfies ReadonlyArray<LiveVoiceStreamingSpeechProvider>;

export const isVoiceApiKeyProvider = (
  provider: CloudSpeechProvider,
): provider is LiveVoiceStreamingSpeechProvider =>
  VOICE_API_KEY_PROVIDERS.some((candidate) => candidate === provider);

export interface VoiceApiKeyScope {
  readonly environmentId: EnvironmentId;
  readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "streamingVoice">;
  /** The environment's settings, or those of each of its checkouts of the project shown. */
  readonly settings: ReadonlyArray<
    Pick<
      ServerSettings,
      | "liveVoiceEnabled"
      | "liveVoiceEngine"
      | "liveVoiceDecisionsEnabled"
      | "liveVoiceStreamingSpeechProvider"
      | "projectSettingsOverrides"
    >
  >;
  /** Whether the settings are a project's, so other projects' choices do not count. */
  readonly isProject: boolean;
  readonly keys: Pick<CloudSpeechKeys, LiveVoiceStreamingSpeechProvider>;
  /** Where this device sends dictation, null when it is off. */
  readonly dictation: AudioDestination | null;
  readonly readAloud: Pick<ReadAloudSettings, "provider" | "environmentId">;
}

/** What `provider`'s key does now, in the features' names in Settings. Null where it is mixed. */
export function voiceApiKeyUse(
  provider: LiveVoiceStreamingSpeechProvider,
  scope: VoiceApiKeyScope,
  locale: string,
  m: M,
): string | null {
  const { dictation, environmentId, keys, readAloud } = scope;
  const usesProvider = (chosen: LiveVoiceStreamingSpeechProvider | null | undefined) =>
    resolveStreamingSpeechProvider(chosen ?? null, keys) === provider;
  const streaming = scope.settings.filter(
    (settings) =>
      settings.liveVoiceEnabled &&
      chosenLiveVoiceEngine(settings, scope.capabilities) === "streaming",
  );
  const speaking = streaming.filter((settings) =>
    usesProvider(settings.liveVoiceStreamingSpeechProvider),
  );
  const isMixed = speaking.length > 0 && speaking.length < streaming.length;
  const features: string[] = [];
  if (speaking.length > 0 && !isMixed) features.push(m(msg("Streaming speech")));
  else if (
    !scope.isProject &&
    streaming.some(({ projectSettingsOverrides }) =>
      Object.values(projectSettingsOverrides).some(
        ({ liveVoiceStreamingSpeechProvider: chosen }) =>
          chosen !== undefined && usesProvider(chosen),
      ),
    )
  )
    features.push(m(msg("Streaming speech in some projects")));
  if (
    provider === "openai" &&
    scope.settings.some(
      ({ liveVoiceDecisionsEnabled, liveVoiceEnabled }) =>
        liveVoiceEnabled && liveVoiceDecisionsEnabled,
    )
  )
    features.push(m(msg("Fast viewport routing")));
  if (
    dictation?.kind === "cloud" &&
    dictation.environmentId === environmentId &&
    dictation.provider === provider
  )
    features.push(m(msg({ context: "a feature that uses an API key" })`dictation`));
  if (readAloud.provider === provider && readAloud.environmentId === environmentId)
    features.push(m(msg({ context: "a feature that uses an API key" })`read aloud`));
  if (features.length === 0) return isMixed ? null : m(msg("Not used right now"));
  const list = formatConjunctionList(features, locale, m);
  return keys[provider]
    ? m(msg`Used for ${{ features: list }}`)
    : m(msg`Needed for ${{ features: list }}`);
}
