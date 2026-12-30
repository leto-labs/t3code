import * as AsyncResult from "effect/reactivity/AsyncResult";
import { CloudVoiceSheet } from "../settings/CloudVoiceSection";
import { ProviderStatusDot } from "../settings/components/ProviderStatusDot";
import { cloudVoiceKeysAtom } from "../voice-input/voiceDestination";
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isCustomLiveVoiceModel,
  LIVE_VOICE_MODELS,
  type LiveVoiceAccountVoice,
} from "@t3tools/contracts/liveVoice";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import { LiveVoiceEngine, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  LiveVoiceStreamingSpeechProvider,
  resolveStreamingSpeechProvider,
} from "@t3tools/contracts/speech";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  liveVoiceAccountAudit,
  liveVoiceAccounts,
  liveVoiceSavedVoiceLabel,
  type LiveVoiceAccountOption,
} from "@t3tools/client-runtime/live-voice-accounts";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText, AppTextInput } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSelectRow } from "../settings/components/SettingsSelectRow";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { VoiceStatusRow } from "../settings/VoiceModelSection";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { liveVoiceAccountVoices, liveVoiceEngine, useMobileLiveVoice } from "./liveVoice";

const DEFAULT_MODEL = "__codex_default__";
const CUSTOM_MODEL = "__custom__";
const SAME_MODEL = "__same__";
const AUTOMATIC = "__automatic__";
const NO_ACCOUNTS: ReadonlyArray<LiveVoiceAccountVoice> = [];

/** Nothing in a call can change the voice, so this shows where it comes from. */
function AccountVoiceRows(props: {
  readonly environment: EnvironmentPresentation;
  readonly settings: EnvironmentServerConfig["settings"];
  readonly options: ReadonlyArray<LiveVoiceAccountOption>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props.environment;
  const call = useMobileLiveVoice();
  const connected = props.environment.connection.phase === "connected";
  // The server answers from a recent read unless asked again.
  const [fresh, setFresh] = useState(false);
  const saved = useEnvironmentQuery(
    connected ? liveVoiceAccountVoices({ environmentId, input: fresh ? { fresh } : {} }) : null,
  );
  const { accounts, differ, listed } = liveVoiceAccountAudit(
    saved.data?.accounts ?? NO_ACCOUNTS,
    props.settings,
  );
  const [first] = accounts;
  const inUse =
    call?.call.request.environmentId === environmentId ? call.view?.providerInstanceId : null;
  const voice =
    first === undefined
      ? saved.isPending
        ? gt`Checking voices`
        : saved.isSuccess
          ? gt`No Codex account`
          : gt`Could not read the voice`
      : differ
        ? gt`Accounts differ`
        : listed
          ? null
          : accounts.length > 1 && first.voice !== null
            ? gt`${{ voice: first.voice.name }} on all ${{ count: accounts.length }} accounts`
            : liveVoiceSavedVoiceLabel(first, m);
  const explanation = differ
    ? gt`The voice changes with the account T3 picks. Choose the same one on each account in ChatGPT to always hear it.`
    : gt`Who you hear on a call. Codex uses the voice saved in ChatGPT for the account the call runs on, so change it there.`;
  return (
    <View className="border-t border-border-subtle">
      <VoiceStatusRow
        label={gt`Account voice`}
        description={voice === null ? explanation : `${voice}\n${explanation}`}
      />
      {listed
        ? accounts.map((account) => {
            const id = account.providerInstanceId;
            const spoken = liveVoiceSavedVoiceLabel(account, m);
            const label =
              props.options.find(({ instanceId }) => instanceId === id)?.displayName ?? id;
            const occupied = id === inUse;
            return (
              <VoiceStatusRow
                key={id}
                label={label}
                description={spoken}
                mark={occupied ? <ProviderStatusDot tone="success" /> : null}
                accessibilityLabel={
                  occupied
                    ? gt`${{ account: label }}, ${{ voice: spoken }}, active voice call`
                    : undefined
                }
              />
            );
          })
        : null}
      <ListActionRow
        label={gt`Check voices again`}
        loading={saved.isPending}
        disabled={!connected}
        onPress={() => (fresh ? saved.refresh() : setFresh(true))}
      />
    </View>
  );
}

function ViewportRoutingRows(props: {
  readonly environment: EnvironmentPresentation;
  readonly enabled: boolean;
  readonly canToggle: boolean;
  readonly canManageKey: boolean;
  readonly onToggle: (enabled: boolean) => void;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const keys = useAtomValue(cloudVoiceKeysAtom(props.environment.environmentId));
  const saved = AsyncResult.isSuccess(keys) ? keys.value?.openai : undefined;
  return (
    <>
      <SettingsSwitchRow
        label={gt`Fast viewport routing (gpt-6-luna)`}
        subtitle={gt`Send spoken requests, Stage context and the names of recent threads and projects to OpenAI so simple changes can happen without an agent turn.`}
        value={props.enabled}
        disabled={!props.canToggle}
        onValueChange={props.onToggle}
      />
      <View className="border-t border-border-subtle">
        {props.canManageKey ? (
          <ListActionRow
            label={saved === false ? gt`Add OpenAI key` : gt`Manage OpenAI key`}
            {...(saved !== undefined
              ? {
                  description: saved
                    ? gt`Uses your saved OpenAI API key`
                    : gt`An OpenAI API key is required`,
                }
              : {})}
            onPress={() => setEditing(true)}
          />
        ) : saved !== undefined ? (
          <VoiceStatusRow
            label={saved ? gt`Uses your saved OpenAI API key` : gt`An OpenAI API key is required`}
          />
        ) : null}
      </View>
      {editing ? (
        <CloudVoiceSheet
          environment={props.environment}
          active={null}
          manageOpenAIKey
          onClose={() => setEditing(false)}
        />
      ) : null}
    </>
  );
}

function StreamingSpeechRows(props: {
  readonly environment: EnvironmentPresentation;
  readonly isUsed: boolean;
  readonly chosen: LiveVoiceStreamingSpeechProvider | null;
  readonly canWrite: boolean;
  readonly onSelect: (provider: LiveVoiceStreamingSpeechProvider | null) => void;
}) {
  const gt = useGT();
  const result = useAtomValue(cloudVoiceKeysAtom(props.environment.environmentId));
  const keys = AsyncResult.isSuccess(result) ? result.value : undefined;
  const provider = props.chosen ?? (keys ? resolveStreamingSpeechProvider(null, keys) : null);
  const automatic = gt`Automatic`;
  const name = provider === null ? null : CLOUD_SPEECH_PROVIDER_NAMES[provider];
  const value =
    props.chosen === null
      ? name === null
        ? automatic
        : gt`Automatic (${{ name }})`
      : CLOUD_SPEECH_PROVIDER_NAMES[props.chosen];
  return (
    <>
      <SettingsSelectRow
        borderTop
        label={gt`Streaming speech`}
        value={value}
        actions={
          props.canWrite
            ? [
                { id: AUTOMATIC, title: automatic, state: props.chosen === null ? "on" : "off" },
                ...LiveVoiceStreamingSpeechProvider.literals.map((id) => ({
                  id,
                  title: CLOUD_SPEECH_PROVIDER_NAMES[id],
                  state: id === props.chosen ? ("on" as const) : ("off" as const),
                })),
              ]
            : []
        }
        onSelect={(id) => {
          if (id === AUTOMATIC) props.onSelect(null);
          else {
            const provider = LiveVoiceStreamingSpeechProvider.literals.find(
              (value) => value === id,
            );
            if (provider !== undefined) props.onSelect(provider);
          }
        }}
      />
      <AppText textRole="footnote" className="px-4 pb-3 text-foreground-muted">
        {provider === null && keys
          ? `${gt`No API key is saved for streaming speech.`} `
          : provider !== null && name !== null && keys?.[provider] === false
            ? `${gt`An API key is required for ${{ name }}.`} `
            : null}
        {props.isUsed
          ? gt`Transcribes and speaks during Streaming calls. Automatic prefers ElevenLabs when both keys are saved.`
          : gt`Calls from this device use Codex Live.`}
      </AppText>
    </>
  );
}

const useWriteSettings = (environmentId: EnvironmentId) => {
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  return (patch: ServerSettingsPatch) => void update({ environmentId, input: { patch } });
};

/** The thread's agent, which does the work. The model that talks is the engine's own. */
function CodingAgentRows(props: {
  readonly environmentId: EnvironmentId;
  readonly chosen: ModelSelection | null;
  readonly canWrite: boolean;
  readonly onReset: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { chosen } = props;
  const config = useEnvironmentServerConfig(props.environmentId);
  const same = gt`Same as the thread`;
  const option = buildModelOptions(config, chosen, undefined, null).find(
    ({ selection }) =>
      selection.instanceId === chosen?.instanceId && selection.model === chosen.model,
  );
  return (
    <>
      <SettingsSelectRow
        borderTop
        label={gt`Call coding agent`}
        value={chosen === null ? same : (option?.label ?? chosen.model)}
        actions={
          props.canWrite
            ? [
                { id: SAME_MODEL, title: same, state: chosen === null ? "on" : "off" },
                {
                  id: CUSTOM_MODEL,
                  title: gt`Choose a model`,
                  state: chosen === null ? "off" : "on",
                },
              ]
            : []
        }
        onSelect={(id) => {
          if (id === SAME_MODEL) props.onReset();
          else navigation.navigate("SettingsCallAgent", { environmentId: props.environmentId });
        }}
      />
      <AppText textRole="footnote" className="px-4 pb-3 text-foreground-muted">
        {gt`The model that does the work you ask for on a call. The call sets it on its thread. It isn't the voice you talk to.`}
      </AppText>
    </>
  );
}

/** The composer's model picker, for the coding agent of calls. */
export function SettingsCallAgentRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const navigation = useNavigation();
  const config = useEnvironmentServerConfig(environmentId);
  const write = useWriteSettings(environmentId);
  const chosen = config?.settings.liveVoiceAgentModelSelection ?? null;
  return (
    <ThreadSettingsPickerScreen
      environmentId={environmentId}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(buildModelOptions(config, chosen, undefined, null))}
      selectedModel={chosen}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={({ selection }) => write({ liveVoiceAgentModelSelection: selection })}
      onUpdateOptionSelections={(options) => {
        if (chosen !== null)
          write({
            liveVoiceAgentModelSelection: createModelSelection(
              chosen.instanceId,
              chosen.model,
              options,
            ),
          });
      }}
      runtimeMode={DEFAULT_RUNTIME_MODE}
      onClose={() => navigation.goBack()}
    />
  );
}

function EnvironmentLiveVoiceSettings(props: {
  readonly environment: EnvironmentPresentation;
  readonly config: EnvironmentServerConfig;
  readonly title: string;
}) {
  const gt = useGT();
  const { environmentId } = props.environment;
  const { settings, managedPolicy } = props.config;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const [editing, setEditing] = useState(false);
  const write = useWriteSettings(environmentId);
  const enabled = (key: keyof ServerSettingsPatch | "cloudSpeechCredentials.openai") =>
    canWrite &&
    props.environment.connection.phase === "connected" &&
    !isManagedSettingPath(managedPolicy, key);
  const accounts = liveVoiceAccounts(providers, settings, null);
  const account = settings.liveVoiceProviderInstanceId;
  const chosen = accounts.find(({ instanceId }) => instanceId === account);
  const pool = accounts.find((option) => option.pool);
  const model = settings.liveVoiceModel;
  const custom = editing || isCustomLiveVoiceModel(model);
  const automatic = pool ? gt`Automatic (${{ pool: pool.displayName }})` : gt`Automatic`;
  const codexDefault = gt`Codex default`;
  const customLabel = gt({ context: "option to type a model name" })`Custom`;
  // Calls can run on it although Streaming is set, on an older app or server.
  const showCodex = liveVoiceEngine(props.config) === "codex_live";
  const engineLabels = {
    codex_live: gt`Codex Live`,
    streaming: gt`Streaming (experimental)`,
  };

  return (
    <SettingsSection
      title={props.title}
      footer={
        settings.liveVoiceEnabled && showCodex
          ? gt`The model T3 asks Codex to talk with. Codex does not report which one it uses. Work the call hands over runs on the thread's own model.`
          : undefined
      }
    >
      <SettingsSwitchRow
        label={gt`Enable live voice`}
        subtitle={gt`Talk with Codex on a thread. Calls can continue when you lock your phone.`}
        value={settings.liveVoiceEnabled}
        disabled={!enabled("liveVoiceEnabled")}
        onValueChange={(liveVoiceEnabled) => write({ liveVoiceEnabled })}
      />
      {settings.liveVoiceEnabled ? (
        <>
          <SettingsSelectRow
            borderTop
            label={gt`Call engine`}
            value={engineLabels[settings.liveVoiceEngine]}
            actions={
              enabled("liveVoiceEngine")
                ? LiveVoiceEngine.literals.map((value) => ({
                    id: value,
                    title: engineLabels[value],
                    state: value === settings.liveVoiceEngine ? "on" : "off",
                  }))
                : []
            }
            onSelect={(id) => {
              const liveVoiceEngine = LiveVoiceEngine.literals.find((value) => value === id);
              if (liveVoiceEngine !== undefined) write({ liveVoiceEngine });
            }}
          />
          <CodingAgentRows
            environmentId={environmentId}
            chosen={settings.liveVoiceAgentModelSelection ?? null}
            canWrite={enabled("liveVoiceAgentModelSelection")}
            onReset={() => write({ liveVoiceAgentModelSelection: null })}
          />
          {settings.liveVoiceEngine === "streaming" ? (
            <StreamingSpeechRows
              environment={props.environment}
              isUsed={!showCodex}
              chosen={settings.liveVoiceStreamingSpeechProvider ?? null}
              canWrite={enabled("liveVoiceStreamingSpeechProvider")}
              onSelect={(liveVoiceStreamingSpeechProvider) =>
                write({ liveVoiceStreamingSpeechProvider })
              }
            />
          ) : null}
          {showCodex ? (
            <>
              <SettingsSelectRow
                borderTop
                label={gt({ context: "a provider sign-in" })`Account`}
                value={
                  account === null
                    ? automatic
                    : (chosen?.displayName ?? gt`${{ account }} (unavailable)`)
                }
                actions={
                  enabled("liveVoiceProviderInstanceId")
                    ? [
                        { id: AUTOMATIC, title: automatic, state: account === null ? "on" : "off" },
                        ...accounts.map(({ instanceId, displayName }) => ({
                          id: instanceId,
                          title: displayName,
                          state: instanceId === account ? ("on" as const) : ("off" as const),
                        })),
                      ]
                    : []
                }
                onSelect={(id) => {
                  if (id === AUTOMATIC) write({ liveVoiceProviderInstanceId: null });
                  else {
                    const option = accounts.find(({ instanceId }) => instanceId === id);
                    if (option) write({ liveVoiceProviderInstanceId: option.instanceId });
                  }
                }}
              />
              <AccountVoiceRows
                environment={props.environment}
                settings={settings}
                options={accounts}
              />
            </>
          ) : null}
          <ViewportRoutingRows
            environment={props.environment}
            enabled={settings.liveVoiceDecisionsEnabled}
            canToggle={enabled("liveVoiceDecisionsEnabled")}
            canManageKey={enabled("cloudSpeechCredentials.openai")}
            onToggle={(value) => write({ liveVoiceDecisionsEnabled: value })}
          />
          {showCodex ? (
            <>
              <SettingsSelectRow
                borderTop
                label={gt`Requested model`}
                value={custom ? customLabel : (model ?? codexDefault)}
                actions={
                  enabled("liveVoiceModel")
                    ? [
                        {
                          id: DEFAULT_MODEL,
                          title: codexDefault,
                          state: !custom && model === null ? "on" : "off",
                        },
                        ...LIVE_VOICE_MODELS.map((preset) => ({
                          id: preset,
                          title: preset,
                          state: !custom && model === preset ? ("on" as const) : ("off" as const),
                        })),
                        { id: CUSTOM_MODEL, title: customLabel, state: custom ? "on" : "off" },
                      ]
                    : []
                }
                onSelect={(id) => {
                  setEditing(id === CUSTOM_MODEL);
                  if (id !== CUSTOM_MODEL)
                    write({ liveVoiceModel: id === DEFAULT_MODEL ? null : id });
                }}
              />
              {custom ? (
                <View className="px-4 pb-2">
                  <AppTextInput
                    key={model}
                    className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
                    accessibilityLabel={gt`Custom requested model`}
                    placeholder={gt`Model name`}
                    defaultValue={isCustomLiveVoiceModel(model) ? (model ?? "") : ""}
                    editable={enabled("liveVoiceModel")}
                    maxLength={200}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoFocus={editing}
                    onEndEditing={({ nativeEvent }) => {
                      setEditing(false);
                      const text = nativeEvent.text.trim() || null;
                      if (text !== model) write({ liveVoiceModel: text });
                    }}
                  />
                </View>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </SettingsSection>
  );
}

export function LiveVoiceSettings(props: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  return props.environments.map((environment) =>
    environment.serverConfig ? (
      <EnvironmentLiveVoiceSettings
        key={environment.environmentId}
        environment={environment}
        config={environment.serverConfig}
        title={
          props.environments.length === 1
            ? gt`Live voice`
            : gt`Live voice · ${{ environment: environment.label }}`
        }
      />
    ) : null,
  );
}
