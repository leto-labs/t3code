import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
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

type StreamingChoice = LiveVoiceStreamingSpeechProvider | null;

/** Streaming speech as Settings names it where a choice matches; null where checkouts differ. */
function streamingFeatures(
  scope: VoiceApiKeyScope,
  m: M,
  matches: (chosen: StreamingChoice) => boolean,
): ReadonlyArray<string> | null {
  const streaming = scope.settings.filter(
    (settings) =>
      settings.liveVoiceEnabled &&
      chosenLiveVoiceEngine(settings, scope.capabilities) === "streaming",
  );
  const matching = streaming.filter((settings) =>
    matches(settings.liveVoiceStreamingSpeechProvider ?? null),
  );
  if (matching.length > 0)
    return matching.length === streaming.length ? [m(msg("Streaming speech"))] : null;
  const inProjects =
    !scope.isProject &&
    streaming.some(({ projectSettingsOverrides }) =>
      Object.values(projectSettingsOverrides).some(
        ({ liveVoiceStreamingSpeechProvider: chosen }) => chosen !== undefined && matches(chosen),
      ),
    );
  return inProjects ? [m(msg("Streaming speech in some projects"))] : [];
}

/** The features that only ever run on `provider`'s key. */
function boundFeatures(
  provider: LiveVoiceStreamingSpeechProvider,
  { dictation, environmentId, readAloud, settings }: VoiceApiKeyScope,
  m: M,
): ReadonlyArray<string> {
  const features: string[] = [];
  if (
    provider === "openai" &&
    settings.some(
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
  return features;
}

/** What `provider`'s key does now, in the features' names in Settings. Null where it is mixed. */
export function voiceApiKeyUse(
  provider: LiveVoiceStreamingSpeechProvider,
  scope: VoiceApiKeyScope,
  locale: string,
  m: M,
): string | null {
  const streaming = streamingFeatures(
    scope,
    m,
    (chosen) => resolveStreamingSpeechProvider(chosen, scope.keys) === provider,
  );
  const features = [...(streaming ?? []), ...boundFeatures(provider, scope, m)];
  if (features.length === 0) return streaming === null ? null : m(msg("Not used right now"));
  const list = formatConjunctionList(features, locale, m);
  return scope.keys[provider]
    ? m(msg`Used for ${{ features: list }}`)
    : m(msg`Needed for ${{ features: list }}`);
}

/**
 * What removing `provider`'s key does. Automatic goes on with the other provider when that has a
 * key, so audio starts going there. Takes the whole environment's scope, as every project loses it.
 */
export function voiceApiKeyRemoval(
  provider: LiveVoiceStreamingSpeechProvider,
  scope: VoiceApiKeyScope,
  environment: string,
  locale: string,
  m: M,
): string {
  const other = provider === "openai" ? "elevenlabs" : "openai";
  const uses = (chosen: StreamingChoice) =>
    resolveStreamingSpeechProvider(chosen, scope.keys) === provider;
  const movesOn = (chosen: StreamingChoice) =>
    uses(chosen) &&
    resolveStreamingSpeechProvider(chosen, { ...scope.keys, [provider]: false }) === other;
  const moving = streamingFeatures(scope, m, movesOn) ?? [];
  const stopping = [
    ...(streamingFeatures(scope, m, (chosen) => uses(chosen) && !movesOn(chosen)) ?? []),
    ...boundFeatures(provider, scope, m),
  ];
  const names = {
    company: CLOUD_SPEECH_PROVIDER_NAMES[provider],
    other: CLOUD_SPEECH_PROVIDER_NAMES[other],
  };
  return [
    ...(stopping.length > 0
      ? [m(msg`Stops working: ${{ features: formatConjunctionList(stopping, locale, m) }}.`)]
      : []),
    ...moving.map((feature) => m(msg`${{ feature }} will switch to ${{ other: names.other }}.`)),
    m(
      msg`Other devices that use ${{ company: names.company }} through ${{ environment }} lose access too.`,
    ),
  ].join(" ");
}
