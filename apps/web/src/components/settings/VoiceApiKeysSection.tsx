import {
  VOICE_API_KEY_PROVIDERS,
  voiceApiKeyRemoval,
  voiceApiKeyUse,
} from "@t3tools/client-runtime/voice-api-keys";
import { getCloudSpeechKeys } from "@t3tools/client-runtime/voice-input";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  type CloudSpeechProvider,
  type LiveVoiceStreamingSpeechProvider,
} from "@t3tools/contracts/speech";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useLocale, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useAudioChoice } from "../../speech/voiceConsent";
import type { EnvironmentPresentation } from "../../state/environments";
import {
  useEnvironmentScope,
  useEnvironmentsWithScope,
  usePreparedConnection,
} from "../../state/session";
import { Button } from "../ui/button";
import { useCloudRead } from "./CloudVoiceConfiguration";
import { ReadAloudKeyDialog } from "./ReadAloudKeyDialog";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";

/** Whether the environment has the provider's key; undefined while this client may not know. */
export function useVoiceApiKeySaved(
  environment: EnvironmentPresentation | null | undefined,
  provider: CloudSpeechProvider | null | undefined,
): boolean | undefined {
  const canRead = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const credentials = canRead
    ? environment?.serverConfig?.settings.cloudSpeechCredentials
    : undefined;
  return credentials && provider ? Boolean(credentials[provider]) : undefined;
}

/** What the shared key texts need to know about the environment and this device. */
function useVoiceApiKeyScope({ environmentId, serverConfig }: EnvironmentPresentation) {
  const choice = useAudioChoice();
  const readAloud = useClientSettings((settings) => settings.readAloud);
  if (!serverConfig) return null;
  const { elevenlabs, openai } = serverConfig.settings.cloudSpeechCredentials;
  return {
    environmentId,
    capabilities: serverConfig.environment.capabilities,
    settings: [serverConfig.settings],
    isProject: false,
    keys: { elevenlabs: Boolean(elevenlabs), openai: Boolean(openai) },
    dictation: choice === "off" ? null : (choice?.destination ?? null),
    readAloud,
  };
}

/** Opens the key's dialog, for those who may change it. */
function VoiceApiKeyButton({
  environment,
  provider,
  saved,
}: {
  environment: EnvironmentPresentation;
  provider: LiveVoiceStreamingSpeechProvider;
  saved: boolean;
}) {
  const gt = useGT();
  const id = environment.environmentId;
  const connected = Option.isSome(usePreparedConnection(id));
  const canWrite = useEnvironmentScope(id, AuthSettingsWriteScope);
  const m = useMessages();
  const locale = useLocale();
  const scope = useVoiceApiKeyScope(environment);
  const [open, setOpen] = useState(false);
  const name = CLOUD_SPEECH_PROVIDER_NAMES[provider];
  if (
    !connected ||
    scope === null ||
    !canWrite ||
    isManagedSettingPath(
      environment.serverConfig?.managedPolicy,
      `cloudSpeechCredentials.${provider}`,
    )
  )
    return null;
  return (
    <>
      <Button type="button" size="xs" variant="outline" onClick={() => setOpen(true)}>
        {saved ? gt`Manage ${{ name }} key` : gt`Add ${{ name }} key`}
      </Button>
      {open ? (
        <ReadAloudKeyDialog
          environment={environment}
          provider={provider}
          active
          removal={voiceApiKeyRemoval(provider, scope, environment.label, locale, m)}
          onEnable={() => {}}
          close={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** Tells environments of the same name apart, as the scope picker does. */
const withDistinctLabel = (
  environment: EnvironmentPresentation,
  environments: ReadonlyArray<EnvironmentPresentation>,
): EnvironmentPresentation => ({
  ...environment,
  label: settingsScopeEnvironmentLabel(environment, environments),
});

/** A line under a feature's row, with the way to its key when that is missing. */
export function VoiceApiKeyNotice({
  missing,
  children,
}: {
  missing: LiveVoiceStreamingSpeechProvider | null;
  children: ReactNode;
}) {
  const { environment: shown, connectedEnvironments } = useSettingsScope();
  if (shown === null) return null;
  const environment = withDistinctLabel(shown, connectedEnvironments);
  return (
    <div className="flex items-center justify-between gap-2 pb-3.5 text-xs text-muted-foreground">
      <span>
        {connectedEnvironments.length > 1 ? (
          <span className="me-1">{environment.label}.</span>
        ) : null}
        {children}
      </span>
      {missing === null ? null : (
        <VoiceApiKeyButton
          key={`${environment.environmentId}:${missing}`}
          environment={environment}
          provider={missing}
          saved={false}
        />
      )}
    </div>
  );
}

function VoiceApiKeyRow({
  environment,
  provider,
  named,
}: {
  environment: EnvironmentPresentation;
  provider: LiveVoiceStreamingSpeechProvider;
  named: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { targets } = useSettingsScope();
  const { environmentId } = environment;
  const scope = useVoiceApiKeyScope(environment);
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const [known] = useCloudRead(connection, getCloudSpeechKeys);
  // A server from before a provider leaves its key out of this answer.
  const isUnsupported =
    AsyncResult.isSuccess(known) && known.value !== null && known.value[provider] === undefined;
  if (scope === null || isUnsupported) return null;
  const { keys } = scope;
  const own = targets.filter((target) => target.environmentId === environmentId);
  const name = CLOUD_SPEECH_PROVIDER_NAMES[provider];
  return (
    <SettingsRow
      title={named ? `${name} · ${environment.label}` : name}
      description={voiceApiKeyUse(
        provider,
        {
          ...scope,
          settings: own.map(({ settings }) => settings),
          isProject: own.some(({ projectId }) => projectId !== null),
        },
        locale,
        m,
      )}
      control={
        <div className="flex items-center gap-2.5 text-xs">
          <span className="text-muted-foreground">
            {keys[provider]
              ? gt({ context: "an API key is stored" })`Saved`
              : gt({ context: "no API key is stored" })`Not saved`}
          </span>
          <VoiceApiKeyButton environment={environment} provider={provider} saved={keys[provider]} />
        </div>
      }
    />
  );
}

/** The environments in scope whose keys this client may know about. */
export function useVoiceApiKeyEnvironments(): ReadonlyArray<EnvironmentPresentation> {
  const connected = useOptionalSettingsScope()?.connectedEnvironments ?? [];
  const readable = useEnvironmentsWithScope(connected, AuthOrchestrationOperateScope);
  return connected
    .filter(
      ({ environmentId, serverConfig }) =>
        readable.has(environmentId) &&
        serverConfig?.environment.capabilities.cloudVoiceTranscription === true,
    )
    .map((environment) => withDistinctLabel(environment, connected));
}

/** The one place for the ElevenLabs and OpenAI keys, and which features use them. */
export function VoiceApiKeysSection() {
  const setting = useSearchableSetting();
  const environments = useVoiceApiKeyEnvironments();
  if (environments.length === 0) return null;
  return (
    <SettingsSection {...setting("voice-api-keys")}>
      {environments.flatMap((environment) =>
        VOICE_API_KEY_PROVIDERS.map((provider) => (
          <VoiceApiKeyRow
            key={`${environment.environmentId}:${provider}`}
            environment={environment}
            provider={provider}
            named={environments.length > 1}
          />
        )),
      )}
    </SettingsSection>
  );
}
