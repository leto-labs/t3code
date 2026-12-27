import { useAtomValue } from "@effect/atom-react";
import {
  isCustomLiveVoiceModel,
  LIVE_VOICE_MODELS,
  type LiveVoiceAccountVoice,
} from "@t3tools/contracts/liveVoice";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  liveVoiceAccountAudit,
  liveVoiceAccounts,
  liveVoiceSavedVoiceLabel,
  type LiveVoiceAccountOption,
} from "@t3tools/client-runtime/live-voice-accounts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppTextInput } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSelectRow } from "../settings/components/SettingsSelectRow";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { VoiceStatusRow } from "../settings/VoiceModelSection";
import { liveVoiceAccountVoices, useMobileLiveVoice } from "./liveVoice";

const DEFAULT_MODEL = "__codex_default__";
const CUSTOM_MODEL = "__custom__";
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
            return (
              <VoiceStatusRow
                key={id}
                label={props.options.find(({ instanceId }) => instanceId === id)?.displayName ?? id}
                description={id === inUse ? `${spoken} · ${gt`On a call`}` : spoken}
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
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const [editing, setEditing] = useState(false);
  const write = (patch: ServerSettingsPatch) => {
    void update({ environmentId, input: { patch } });
  };
  const enabled = (key: keyof ServerSettingsPatch) =>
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

  return (
    <SettingsSection
      title={props.title}
      footer={
        settings.liveVoiceEnabled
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
              if (id !== CUSTOM_MODEL) write({ liveVoiceModel: id === DEFAULT_MODEL ? null : id });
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
