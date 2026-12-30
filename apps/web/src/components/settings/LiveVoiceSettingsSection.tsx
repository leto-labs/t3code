import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import * as Option from "effect/Option";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { ReadAloudKeyDialog } from "./ReadAloudKeyDialog";
import {
  liveVoiceAccountAudit,
  liveVoiceAccounts,
  liveVoiceSavedVoiceLabel,
} from "@t3tools/client-runtime/live-voice-accounts";
import {
  isCustomLiveVoiceModel,
  LIVE_VOICE_MODELS,
  type LiveVoiceAccountVoice,
} from "@t3tools/contracts/liveVoice";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, LiveVoiceEngine } from "@t3tools/contracts/settings";
import {
  CLOUD_SPEECH_PROVIDER_NAMES,
  LiveVoiceStreamingSpeechProvider,
  resolveStreamingSpeechProvider,
} from "@t3tools/contracts/speech";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { liveVoiceEnvironment, useLiveVoiceCalls } from "../../state/liveVoice";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { scopedSettingsAreMixed } from "./scopedSettings";
import { useSearchableSetting } from "./settingsSearch";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const AUTOMATIC = "automatic";
const CODEX_DEFAULT = "codex-default";
const CUSTOM = "custom";
const NO_ACCOUNTS: ReadonlyArray<LiveVoiceAccountVoice> = [];

function EngineRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const engine = useScopedSettings((settings) => settings.liveVoiceEngine);
  const mixed = useScopedSettingsMixed(["liveVoiceEngine"]);
  const updateSettings = useUpdateScopedSettings();
  const labels = {
    codex_live: gt`Codex Live`,
    streaming: gt`Streaming (experimental)`,
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["liveVoiceEngine"]}
      mixed={mixed}
      {...setting("live-voice-engine")}
      description={gt`Streaming is experimental, uses the thread's own model, and requires an ElevenLabs or OpenAI API key in Voice settings.`}
      control={
        <Select<LiveVoiceEngine>
          value={mixed ? null : engine}
          onValueChange={(liveVoiceEngine) => {
            if (liveVoiceEngine !== null) updateSettings({ liveVoiceEngine });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Call engine`}>
            <SelectValue>{mixed ? gt`Mixed` : labels[engine]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {LiveVoiceEngine.literals.map((value) => (
              <SelectItem key={value} value={value}>
                {labels[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** The thread's agent, which does the work. The model that talks is the engine's own. */
function CodingAgentRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environment, target } = useSettingsScope();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed(["liveVoiceAgentModelSelection"]);
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const environmentId = environment?.environmentId ?? null;
  const providers =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const projectId = target?.projectId ?? null;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const chosen = settings.liveVoiceAgentModelSelection;
  // The picker opens on the default model while none is chosen.
  const shown =
    chosen ??
    resolveDefaultModelSettingsPresentation({ entries, providers, settings, projectId }).selection;
  const entry = entries.find(({ instanceId }) => instanceId === shown?.instanceId);
  const disabledReason = useScopedModelDisabledReason(
    "liveVoiceAgentModelSelection",
    settings,
    entries,
  );
  const label = gt`Call coding agent`;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["liveVoiceAgentModelSelection"]}
      mixed={mixed}
      {...setting("live-voice-coding-agent")}
      description={gt`The model that does the work you ask for on a call. The call sets it on its thread. It isn't the voice you talk to.`}
      resetAction={
        mixed || chosen !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset call coding agent to the thread's own model`}
            onClick={() => updateSettings({ liveVoiceAgentModelSelection: null })}
          />
        ) : null
      }
      control={
        shown === null ? (
          <span className="text-sm text-muted-foreground">
            <T>No providers available</T>
          </span>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={shown.instanceId}
              model={shown.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                shown.instanceId,
                shown.model,
              )}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={label}
              {...(mixed
                ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                : chosen === null
                  ? { triggerLabel: gt`Same as the thread` }
                  : {})}
              getModelDisabledReason={disabledReason}
              onInstanceModelChange={(instanceId, model) =>
                updateSettings({
                  liveVoiceAgentModelSelection: pickModelSelection(
                    mixed ? null : chosen,
                    instanceId,
                    model,
                  ),
                })
              }
            />
            {chosen !== null && entry && !mixed ? (
              <TraitsPicker
                provider={entry.driverKind}
                models={entry.models}
                model={chosen.model}
                modelOptions={chosen.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  updateSettings({
                    liveVoiceAgentModelSelection: createModelSelection(
                      chosen.instanceId,
                      chosen.model,
                      options,
                    ),
                  })
                }
              />
            ) : null}
          </div>
        )
      }
    />
  );
}

/** Nothing in a call can change the voice, so this shows where it comes from. */
function AccountVoiceRow() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const settings = useScopedSettings();
  const calls = useLiveVoiceCalls();
  const names = useCodexAccountNames();
  // The server answers from a recent read unless asked again.
  const [fresh, setFresh] = useState(false);
  const saved = useEnvironmentQuery(
    environment === null
      ? null
      : liveVoiceEnvironment.accountVoices({
          environmentId: environment.environmentId,
          input: fresh ? { fresh } : {},
        }),
  );
  const { accounts, differ, listed } = liveVoiceAccountAudit(
    saved.data?.accounts ?? NO_ACCOUNTS,
    settings,
  );
  const [first] = accounts;
  const inUse = new Set(
    Array.from(calls).flatMap(([key, call]) =>
      key.startsWith(`${environment?.environmentId}:`) && call.state !== "stopping"
        ? [call.providerInstanceId]
        : [],
    ),
  );
  return (
    <SettingsRow
      {...setting("live-voice-account-voice")}
      description={gt`Who you hear on a call. Codex uses the voice saved in ChatGPT for the account the call runs on, so change it there.`}
      control={
        <div className="flex min-w-0 items-center gap-1.5 text-sm">
          {environment === null ? null : saved.isPending && accounts.length === 0 ? (
            <Spinner aria-label={gt`Checking voices`} size="sm" tone="muted" />
          ) : differ ? (
            <Badge variant="warning">
              <T>Accounts differ</T>
            </Badge>
          ) : first === undefined ? (
            <span className="text-muted-foreground">
              {saved.error === null ? gt`No Codex account` : gt`Could not read the voice`}
            </span>
          ) : listed ? null : (
            <span className="truncate">
              {accounts.length > 1 && first.voice !== null
                ? gt`${{ voice: first.voice.name }} on all ${{ count: accounts.length }} accounts`
                : liveVoiceSavedVoiceLabel(first, m)}
            </span>
          )}
          {environment === null ? null : (
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={gt`Check voices again`}
                  disabled={saved.isPending}
                  onClick={() => (fresh ? saved.refresh() : setFresh(true))}
                />
              }
              label={gt`Check voices again`}
            >
              <RefreshIcon refreshing={saved.isPending} />
            </SharedTooltipTrigger>
          )}
        </div>
      }
    >
      {listed ? (
        <div className="flex flex-col gap-2 pt-2 pb-3.5">
          {differ ? (
            <p className="text-xs text-muted-foreground">
              <T>
                The voice changes with the account T3 picks. Choose the same one on each account in
                ChatGPT to always hear it.
              </T>
            </p>
          ) : null}
          <dl aria-label={gt`Voice by account`} className="flex flex-col gap-1 text-sm">
            {accounts.map((account) => (
              <div
                key={account.providerInstanceId}
                className="flex items-baseline justify-between gap-3"
              >
                <dt className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                  {inUse.has(account.providerInstanceId) ? (
                    <SharedTooltipTrigger
                      render={
                        <span
                          role="img"
                          aria-label={gt`Active voice call`}
                          className="size-1.5 shrink-0 rounded-full bg-success/80 forced-colors:border-2"
                        />
                      }
                      label={gt`Active voice call`}
                    />
                  ) : null}
                  <span className="truncate">
                    {names.get(account.providerInstanceId) ?? account.providerInstanceId}
                  </span>
                </dt>
                <dd className="shrink-0">{liveVoiceSavedVoiceLabel(account, m)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
    </SettingsRow>
  );
}

function useCodexAccounts() {
  const { environment } = useSettingsScope();
  const settings = useScopedSettings();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  return liveVoiceAccounts(providers, settings, null);
}

const useCodexAccountNames = (): ReadonlyMap<string, string> =>
  new Map(useCodexAccounts().map(({ displayName, instanceId }) => [instanceId, displayName]));

function AccountRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed(["liveVoiceProviderInstanceId"]);
  const updateSettings = useUpdateScopedSettings();
  const accounts = useCodexAccounts();
  const pool = accounts.find((account) => account.pool);
  const automatic = pool ? gt`Automatic (${{ pool: pool.displayName }})` : gt`Automatic`;
  const chosen = settings.liveVoiceProviderInstanceId;
  const chosenLabel =
    chosen === null
      ? automatic
      : (accounts.find((account) => account.instanceId === chosen)?.displayName ??
        gt`${{ account: chosen }} (unavailable)`);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["liveVoiceProviderInstanceId"]}
      mixed={mixed}
      {...setting("live-voice-account")}
      description={gt`The Codex account calls run on, whatever provider the thread uses. An Auto pool picks its least used account.`}
      control={
        <Select
          value={mixed ? null : (chosen ?? AUTOMATIC)}
          onValueChange={(value) => {
            if (value === null) return;
            updateSettings({
              liveVoiceProviderInstanceId:
                value === AUTOMATIC ? null : ProviderInstanceId.make(value),
            });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Call account`}>
            <SelectValue>{mixed ? gt`Mixed` : chosenLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={AUTOMATIC}>{automatic}</SelectItem>
            {accounts.map((account) => (
              <SelectItem key={account.instanceId} value={account.instanceId}>
                {account.displayName}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function RequestedModelRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const model = useScopedSettings((settings) => settings.liveVoiceModel);
  const mixed = useScopedSettingsMixed(["liveVoiceModel"]);
  const updateSettings = useUpdateScopedSettings();
  const [typing, setTyping] = useState(false);
  const custom = typing || isCustomLiveVoiceModel(model);
  const customLabel = gt({ context: "option to type a model name" })`Custom`;
  return (
    <SettingsRow
      serverScoped
      settingKeys={["liveVoiceModel"]}
      mixed={mixed}
      {...setting("live-voice-model")}
      description={gt`The model T3 asks Codex to talk with. Codex does not report which one it uses. Work the call hands over runs on the thread's own model.`}
      control={
        <div className="flex w-full min-w-0 flex-col gap-2 @min-[32rem]/settings-row:w-48">
          <Select
            value={mixed ? null : custom ? CUSTOM : (model ?? CODEX_DEFAULT)}
            onValueChange={(value) => {
              if (value === null) return;
              setTyping(value === CUSTOM);
              if (value !== CUSTOM)
                updateSettings({ liveVoiceModel: value === CODEX_DEFAULT ? null : value });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Requested model`}>
              <SelectValue>
                {mixed ? gt`Mixed` : custom ? customLabel : (model ?? gt`Codex default`)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value={CODEX_DEFAULT}>
                <T>Codex default</T>
              </SelectItem>
              {LIVE_VOICE_MODELS.map((preset) => (
                <SelectItem key={preset} value={preset}>
                  {preset}
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM}>{customLabel}</SelectItem>
            </SelectPopup>
          </Select>
          {custom && !mixed ? (
            <Input
              key={model}
              defaultValue={isCustomLiveVoiceModel(model) ? (model ?? "") : ""}
              autoFocus={typing}
              maxLength={200}
              placeholder={gt`Model name`}
              aria-label={gt`Custom requested model`}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              onBlur={(event) => {
                const next = event.target.value.trim() || null;
                setTyping(false);
                if (next !== model) updateSettings({ liveVoiceModel: next });
              }}
            />
          ) : null}
        </div>
      }
    />
  );
}

function StreamingSpeechRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const chosen = useScopedSettings((settings) => settings.liveVoiceStreamingSpeechProvider) ?? null;
  const mixed = useScopedSettingsMixed(["liveVoiceStreamingSpeechProvider"]);
  const updateSettings = useUpdateScopedSettings();
  const id = environment?.environmentId ?? null;
  const connection = Option.getOrNull(usePreparedConnection(id));
  const canSpeak = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const canWrite = useEnvironmentScope(id, AuthSettingsWriteScope);
  const credentials = canSpeak
    ? environment?.serverConfig?.settings.cloudSpeechCredentials
    : undefined;
  const keys = credentials && {
    openai: Boolean(credentials.openai),
    elevenlabs: Boolean(credentials.elevenlabs),
  };
  const provider = mixed
    ? null
    : (chosen ?? (keys ? resolveStreamingSpeechProvider(null, keys) : null));
  const saved = provider === null ? undefined : keys?.[provider];
  const canManageKey =
    provider !== null &&
    canWrite &&
    !isManagedSettingPath(
      environment?.serverConfig?.managedPolicy,
      `cloudSpeechCredentials.${provider}`,
    );
  const [editing, setEditing] = useState<{
    readonly environmentId: NonNullable<typeof id>;
    readonly provider: LiveVoiceStreamingSpeechProvider;
  } | null>(null);
  const name = provider === null ? null : CLOUD_SPEECH_PROVIDER_NAMES[provider];
  const automatic = gt`Automatic`;
  const status =
    name !== null
      ? saved === false
        ? gt`An API key is required for ${{ name }}.`
        : chosen === null
          ? gt`Uses ${{ name }}.`
          : null
      : keys && !mixed
        ? gt`No API key is saved. Choose a provider to add its key.`
        : null;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["liveVoiceStreamingSpeechProvider"]}
      mixed={mixed}
      {...setting("live-voice-streaming-speech")}
      description={gt`Transcribes and speaks during Streaming calls. Automatic prefers ElevenLabs when both keys are saved.`}
      control={
        <Select<LiveVoiceStreamingSpeechProvider | typeof AUTOMATIC>
          value={mixed ? null : (chosen ?? AUTOMATIC)}
          onValueChange={(value) => {
            if (value !== null)
              updateSettings({
                liveVoiceStreamingSpeechProvider: value === AUTOMATIC ? null : value,
              });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Streaming speech`}>
            <SelectValue>
              {mixed
                ? gt`Mixed`
                : chosen === null
                  ? automatic
                  : CLOUD_SPEECH_PROVIDER_NAMES[chosen]}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={AUTOMATIC}>{automatic}</SelectItem>
            {LiveVoiceStreamingSpeechProvider.literals.map((value) => (
              <SelectItem key={value} value={value}>
                {CLOUD_SPEECH_PROVIDER_NAMES[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {environment !== null && (status !== null || (canSpeak && canManageKey && connection)) ? (
        <div className="flex items-center justify-between gap-2 pb-3.5 text-xs text-muted-foreground">
          <span>
            {connectedEnvironments.length > 1 ? (
              <span className="me-1">{environment.label}.</span>
            ) : null}
            {status}
          </span>
          {connection && canSpeak && canManageKey && provider !== null && name !== null ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setEditing({ environmentId: environment.environmentId, provider })}
            >
              {saved === false ? gt`Add ${{ name }} key` : gt`Manage ${{ name }} key`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {environment !== null && editing?.environmentId === environment.environmentId ? (
        <ReadAloudKeyDialog
          environment={environment}
          provider={editing.provider}
          active
          purpose="streaming"
          onEnable={() => {}}
          close={() => setEditing(null)}
        />
      ) : null}
    </SettingsRow>
  );
}

export function useLiveVoiceSettingsVisibility() {
  const scope = useOptionalSettingsScope();
  const { liveVoiceEnabled: enabled, liveVoiceEngine: engine } =
    scope?.target?.settings ?? DEFAULT_SERVER_SETTINGS;
  const mixed = scopedSettingsAreMixed(scope?.targets ?? [], ["liveVoiceEngine"]);
  return {
    enabled,
    showCodex: enabled && (mixed || engine === "codex_live"),
    showStreaming: enabled && (mixed || engine === "streaming"),
  };
}

function ViewportRoutingRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const enabled = useScopedSettings((settings) => settings.liveVoiceDecisionsEnabled);
  const updateSettings = useUpdateScopedSettings();
  const id = environment?.environmentId ?? null;
  const connection = Option.getOrNull(usePreparedConnection(id));
  const canSpeak = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const canManageKey =
    useEnvironmentScope(id, AuthSettingsWriteScope) &&
    !isManagedSettingPath(
      environment?.serverConfig?.managedPolicy,
      "cloudSpeechCredentials.openai",
    );
  const credentials = canSpeak
    ? environment?.serverConfig?.settings.cloudSpeechCredentials
    : undefined;
  const saved = credentials && Boolean(credentials.openai);
  const [editing, setEditing] = useState(false);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["liveVoiceDecisionsEnabled"]}
      {...setting("live-voice-viewport-routing")}
      description={gt`Send spoken requests, Stage context and the names of recent threads and projects to OpenAI so simple changes can happen without an agent turn.`}
      control={
        <Switch
          aria-label={gt`Fast viewport routing (gpt-6-luna)`}
          checked={enabled}
          onCheckedChange={(checked) => updateSettings({ liveVoiceDecisionsEnabled: checked })}
        />
      }
    >
      {environment !== null ? (
        <div className="flex items-center justify-between gap-2 pb-3.5 text-xs text-muted-foreground">
          <span>
            {saved === true
              ? gt`Uses your saved OpenAI API key`
              : saved === false
                ? gt`An OpenAI API key is required`
                : null}
          </span>
          {connection && canSpeak && canManageKey ? (
            <Button type="button" size="xs" variant="outline" onClick={() => setEditing(true)}>
              {saved === false ? gt`Add OpenAI key` : gt`Manage OpenAI key`}
            </Button>
          ) : null}
          {editing ? (
            <ReadAloudKeyDialog
              key={id}
              environment={environment}
              provider="openai"
              active
              purpose="viewport"
              onEnable={() => {}}
              close={() => setEditing(false)}
            />
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** Realtime calls on a thread, beside the dictation and read aloud settings. */
export function LiveVoiceSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { enabled, showCodex, showStreaming } = useLiveVoiceSettingsVisibility();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsSection id="live-voice" title={gt`Live voice`}>
      <SettingsRow
        serverScoped
        settingKeys={["liveVoiceEnabled"]}
        {...setting("live-voice-enabled")}
        description={gt`Talk with Codex on any thread. Adds a call button beside the composer's microphone.`}
        control={
          <Switch
            aria-label={gt`Enable live voice`}
            checked={enabled}
            onCheckedChange={(checked) => updateSettings({ liveVoiceEnabled: checked })}
          />
        }
      />
      {enabled ? <EngineRow /> : null}
      {enabled ? <CodingAgentRow /> : null}
      {showStreaming ? <StreamingSpeechRow /> : null}
      {showCodex ? (
        <>
          <AccountRow />
          <AccountVoiceRow />
          <RequestedModelRow />
        </>
      ) : null}
      {enabled ? <ViewportRoutingRow /> : null}
    </SettingsSection>
  );
}
