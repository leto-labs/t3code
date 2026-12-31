import { useAtomValue } from "@effect/atom-react";
import {
  VOICE_API_KEY_PROVIDERS,
  voiceApiKeyRemoval,
  voiceApiKeyUse,
} from "@t3tools/client-runtime/voice-api-keys";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  type LiveVoiceStreamingSpeechProvider,
} from "@t3tools/contracts/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import type { EnvironmentPresentation } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentScope } from "../../state/session";
import { useReadAloudSettings } from "../read-aloud/useReadAloudSettings";
import { cloudVoiceKeysAtom, voiceGrantAtom } from "../voice-input/voiceDestination";
import { CloudVoiceSheet } from "./CloudVoiceSection";
import { SettingsSection } from "./components/SettingsSection";
import { VoiceStatusRow } from "./VoiceModelSection";

/** Which keys the environment has; undefined while this client may not know. */
function useVoiceApiKeys({ environmentId }: EnvironmentPresentation) {
  const keys = useAtomValue(cloudVoiceKeysAtom(environmentId));
  return AsyncResult.isSuccess(keys) ? (keys.value ?? undefined) : undefined;
}

/** What the shared key texts need to know about the environment and this device. */
function useVoiceApiKeyScope(environment: EnvironmentPresentation) {
  const { environmentId, serverConfig } = environment;
  const keys = useVoiceApiKeys(environment);
  const grant = useAtomValue(voiceGrantAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const readAloud = useReadAloudSettings();
  if (!keys || !serverConfig) return null;
  const dictates =
    !AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled !== false;
  return {
    environmentId,
    capabilities: serverConfig.environment.capabilities,
    settings: [serverConfig.settings],
    isProject: false,
    keys,
    dictation: dictates ? (grant?.destination ?? null) : null,
    readAloud,
  };
}

/** A row that opens the key's sheet, or only informs those who may not change it. */
function VoiceApiKeyRow(props: {
  readonly environment: EnvironmentPresentation;
  readonly provider: LiveVoiceStreamingSpeechProvider;
  readonly label: string;
  readonly description: string;
  readonly separated: boolean;
  /** What to say instead of offering the key to someone who may not change it. */
  readonly readOnlyLabel?: string;
}) {
  const { environment, provider, label, description, readOnlyLabel } = props;
  const canWrite = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const canManage =
    canWrite &&
    !isManagedSettingPath(
      environment.serverConfig?.managedPolicy,
      `cloudSpeechCredentials.${provider}`,
    );
  const m = useMessages();
  const locale = useLocale();
  const scope = useVoiceApiKeyScope(environment);
  const [open, setOpen] = useState(false);
  return (
    <View className={props.separated ? "border-t border-border-subtle" : undefined}>
      {canManage ? (
        <ListActionRow label={label} description={description} onPress={() => setOpen(true)} />
      ) : readOnlyLabel ? (
        <VoiceStatusRow label={readOnlyLabel} />
      ) : (
        <VoiceStatusRow label={label} description={description} />
      )}
      {open && scope ? (
        <CloudVoiceSheet
          environment={environment}
          active={null}
          manageKey={provider}
          removal={voiceApiKeyRemoval(provider, scope, environment.label, locale, m)}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}

/** Under a feature that needs a key the environment does not have. */
export function MissingVoiceApiKeyRow(props: {
  readonly environment: EnvironmentPresentation;
  readonly provider: LiveVoiceStreamingSpeechProvider;
}) {
  const gt = useGT();
  const keys = useVoiceApiKeys(props.environment);
  const name = CLOUD_SPEECH_PROVIDER_NAMES[props.provider];
  const required = gt`An API key is required for ${{ name }}.`;
  if (keys?.[props.provider] !== false) return null;
  return (
    <VoiceApiKeyRow
      key={props.provider}
      {...props}
      separated
      label={gt`Add ${{ name }} key`}
      description={required}
      readOnlyLabel={required}
    />
  );
}

/** One environment's ElevenLabs and OpenAI keys, and which features use them. */
function EnvironmentVoiceApiKeys(props: {
  readonly environment: EnvironmentPresentation;
  readonly title: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const scope = useVoiceApiKeyScope(props.environment);
  if (scope === null) return null;
  const { keys } = scope;
  // A server from before a provider does not report its key.
  const providers = VOICE_API_KEY_PROVIDERS.filter((provider) => keys[provider] !== undefined);
  return (
    <SettingsSection title={props.title}>
      {providers.map((provider, index) => (
        <VoiceApiKeyRow
          key={provider}
          environment={props.environment}
          provider={provider}
          separated={index > 0}
          label={CLOUD_SPEECH_PROVIDER_NAMES[provider]}
          description={[
            keys[provider]
              ? gt({ context: "an API key is stored" })`Saved`
              : gt({ context: "no API key is stored" })`Not saved`,
            voiceApiKeyUse(provider, scope, locale, m),
          ]
            .filter((part) => part !== null)
            .join(" · ")}
        />
      ))}
    </SettingsSection>
  );
}

export function VoiceApiKeysSections(props: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  // The address tells environments of the same name apart, as in the other lists.
  const environments = props.environments.map((environment) =>
    environment.displayUrl &&
    props.environments.some(
      ({ environmentId, label }) =>
        environmentId !== environment.environmentId && label === environment.label,
    )
      ? { ...environment, label: `${environment.label} · ${environment.displayUrl}` }
      : environment,
  );
  return environments.map((environment) => (
    <EnvironmentVoiceApiKeys
      key={environment.environmentId}
      environment={environment}
      title={
        environments.length === 1
          ? gt`Voice API keys`
          : gt`Voice API keys · ${{ environment: environment.label }}`
      }
    />
  ));
}
