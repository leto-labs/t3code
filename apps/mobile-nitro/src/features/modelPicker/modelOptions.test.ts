import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { buildModelOptions, isModelSelectionUnavailable } from "./modelOptions";

it("offers the Auto pool and standalone providers while reserving its members", () => {
  const member = ProviderInstanceId.make("codex_work");
  const pool = ProviderInstanceId.make("codex_auto");
  const standalone = ProviderInstanceId.make("codex_personal");
  const driver = ProviderDriverKind.make("codex");
  const model = "gpt-6";
  const providers: ServerProvider[] = [member, pool, standalone].map((instanceId) => ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T00:00:00.000Z",
    models: [{ slug: model, name: "GPT-6", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  }));
  const config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [member]: { driver, enabled: true },
        [pool]: { driver, enabled: true, config: { autoPoolMemberIds: [member] } },
        [standalone]: { driver, enabled: true },
      },
    },
    providers,
  } as unknown as ServerConfig;
  const current = { instanceId: member, model };

  expect(buildModelOptions(config, current, null).map(({ providerKey }) => providerKey)).toEqual([
    pool,
    standalone,
  ]);
  expect(isModelSelectionUnavailable(config, current, null)).toBe(true);
});
