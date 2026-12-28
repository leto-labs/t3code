import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import {
  liveVoiceAccountReadiness,
  type LiveVoiceAccountVoice,
} from "@t3tools/contracts/liveVoice";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  readAutoPools,
  resolveProjectProviderInstanceEnabled,
  type AutoPoolConfig,
  type LiveVoiceEngine,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { msg, type M } from "gt-i18n";

import { resolveProviderInstanceDisplayName } from "../state/providerInstanceDisplay.ts";

type AccountSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

export interface LiveVoiceAccountOption {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  /** An Auto pool, which calls on the accounts that are listed too. */
  readonly pool: boolean;
  readonly provider: ServerProvider;
}

/** Every Codex account and Auto pool that is turned on, pools first. */
export function liveVoiceAccounts(
  providers: ReadonlyArray<ServerProvider>,
  settings: AccountSettings,
  projectId: ProjectId | null,
): ReadonlyArray<LiveVoiceAccountOption> {
  const pools = new Set(
    readAutoPools(settings.providerInstances).map(({ instanceId }) => instanceId),
  );
  return providers
    .filter(
      ({ driver, instanceId }) =>
        driver === "codex" &&
        resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
    )
    .map((provider) => ({
      instanceId: provider.instanceId,
      displayName: resolveProviderInstanceDisplayName(provider),
      pool: pools.has(provider.instanceId),
      provider,
    }))
    .sort((left, right) => Number(right.pool) - Number(left.pool));
}

/** The engine a call runs on, from a client that has both. An older server only has Codex Live. */
export const chosenLiveVoiceEngine = (
  settings: Pick<ServerSettings, "liveVoiceEngine">,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "streamingVoice">,
): LiveVoiceEngine =>
  settings.liveVoiceEngine === "streaming" && capabilities.streamingVoice === true
    ? "streaming"
    : "codex_live";

/**
 * Whether a call can start. A streaming call needs no Codex account. Others run on Codex whatever
 * the thread runs on, so any account of it will do. A pool counts through its accounts, as it can
 * look ready when none of them is. A signed-out account is one step from calling; one that is not
 * installed is not in use.
 */
export function liveVoiceAccountAvailability(
  providers: ReadonlyArray<ServerProvider>,
  settings: AccountSettings & Pick<ServerSettings, "liveVoiceEnabled">,
  projectId: ProjectId | null,
  engine: LiveVoiceEngine = "codex_live",
): "usable" | "signed-out" | "unavailable" {
  if (!settings.liveVoiceEnabled) return "unavailable";
  if (engine === "streaming") return "usable";
  const accounts = liveVoiceAccounts(providers, settings, projectId).filter(({ pool }) => !pool);
  if (accounts.some(({ provider }) => liveVoiceAccountReadiness(provider) !== "unusable"))
    return "usable";
  return accounts.some(({ provider }) => provider.auth.status === "unauthenticated")
    ? "signed-out"
    : "unavailable";
}

/**
 * The accounts a call can land on, in the order the server tries them: the account or pool in
 * settings, then every pool, since a thread's own goes first, then any other. Any of them can be
 * next, as T3 only learns that a sign-in ended when an account does not open. Those that cannot
 * take a call stay listed, to say why.
 */
export function liveVoiceCallAccounts(
  accounts: ReadonlyArray<LiveVoiceAccountVoice>,
  pools: ReadonlyArray<Pick<AutoPoolConfig, "instanceId" | "memberIds">>,
  chosen: ProviderInstanceId | null,
): ReadonlyArray<LiveVoiceAccountVoice> {
  const order = new Set([
    ...(pools.find(({ instanceId }) => instanceId === chosen)?.memberIds ?? [chosen]),
    ...pools.flatMap(({ memberIds }) => memberIds),
    ...accounts.map(({ providerInstanceId }) => providerInstanceId),
  ]);
  return Array.from(order).flatMap((id) =>
    accounts.filter(({ providerInstanceId }) => providerInstanceId === id),
  );
}

/** Whether T3 choosing another account would change the voice, as far as it could read them. */
export function liveVoicesDiffer(accounts: ReadonlyArray<LiveVoiceAccountVoice>): boolean {
  return new Set(accounts.flatMap(({ voice }) => (voice === null ? [] : [voice.id]))).size > 1;
}

/** What settings say about the voices that calls can speak with. */
export function liveVoiceAccountAudit(
  saved: ReadonlyArray<LiveVoiceAccountVoice>,
  settings: Pick<ServerSettings, "providerInstances" | "liveVoiceProviderInstanceId">,
) {
  const accounts = liveVoiceCallAccounts(
    saved,
    readAutoPools(settings.providerInstances),
    settings.liveVoiceProviderInstanceId,
  );
  const differ = liveVoicesDiffer(accounts);
  return {
    accounts,
    differ,
    /** One voice for all of them says enough, unless an account cannot speak with it. */
    listed:
      accounts.length > 1 && (differ || accounts.some(({ problem }) => problem !== undefined)),
  };
}

/** What one account speaks with, or why T3 cannot say. */
export function liveVoiceSavedVoiceLabel(
  { problem, voice }: Pick<LiveVoiceAccountVoice, "problem" | "voice">,
  m: M,
): string {
  if (problem === "signed-out") return m(msg("Not signed in to ChatGPT"));
  if (problem === "unsupported") return m(msg("Not available for this account"));
  if (voice === null) return m(msg("Could not read the voice"));
  return problem === undefined
    ? voice.name
    : m(msg`${{ voice: voice.name }} (could not check again)`);
}
