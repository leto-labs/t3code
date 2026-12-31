import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { voiceApiKeyRemoval, voiceApiKeyUse, type VoiceApiKeyScope } from "./voiceApiKeys.ts";

const environmentId = EnvironmentId.make("laptop");
const elsewhere = EnvironmentId.make("desktop");
const projectId = ProjectId.make("project");
const NONE = { elevenlabs: false, openai: false };
const BOTH = { elevenlabs: true, openai: true };
const streaming = { liveVoiceEngine: "streaming" } as const;
const unused = "Not used right now";

const makeScope = (
  settings: Partial<ServerSettings> | ReadonlyArray<Partial<ServerSettings>>,
  scope: Partial<Omit<VoiceApiKeyScope, "settings">> = {},
): VoiceApiKeyScope => ({
  environmentId,
  capabilities: { streamingVoice: true },
  settings: [settings].flat().map((patch) => ({ ...DEFAULT_SERVER_SETTINGS, ...patch })),
  isProject: false,
  keys: BOTH,
  dictation: null,
  readAloud: { provider: "off", environmentId: null },
  ...scope,
});

const use = (...args: Parameters<typeof makeScope>) => {
  const full = makeScope(...args);
  return [
    voiceApiKeyUse("elevenlabs", full, "en", mSource),
    voiceApiKeyUse("openai", full, "en", mSource),
  ];
};

describe("voiceApiKeyUse", () => {
  it.each([
    ["Codex Live calls", use({}), [unused, unused]],
    ["Automatic with both keys", use(streaming), ["Used for Streaming speech", unused]],
    [
      "Automatic with OpenAI's key",
      use(streaming, { keys: { ...NONE, openai: true } }),
      [unused, "Used for Streaming speech"],
    ],
    ["Automatic without a key", use(streaming, { keys: NONE }), [unused, unused]],
    [
      "a chosen provider without its key, beside routing",
      use(
        {
          ...streaming,
          liveVoiceStreamingSpeechProvider: "elevenlabs",
          liveVoiceDecisionsEnabled: true,
        },
        { keys: { ...NONE, openai: true } },
      ),
      ["Needed for Streaming speech", "Used for Fast viewport routing"],
    ],
    [
      "calls turned off",
      use({ ...streaming, liveVoiceEnabled: false, liveVoiceDecisionsEnabled: true }),
      [unused, unused],
    ],
    ["a server without Streaming", use(streaming, { capabilities: {} }), [unused, unused]],
    [
      "this device's dictation and read aloud",
      use(
        { liveVoiceDecisionsEnabled: true },
        {
          dictation: { kind: "cloud", provider: "openai", environmentId },
          readAloud: { provider: "elevenlabs", environmentId },
        },
      ),
      ["Used for read aloud", "Used for Fast viewport routing and dictation"],
    ],
    [
      "dictation and read aloud on another environment",
      use(
        {},
        {
          dictation: { kind: "cloud", provider: "openai", environmentId: elsewhere },
          readAloud: { provider: "elevenlabs", environmentId: elsewhere },
        },
      ),
      [unused, unused],
    ],
    [
      "a project's own provider, seen from its environment",
      use({
        ...streaming,
        projectSettingsOverrides: {
          [projectId]: { liveVoiceStreamingSpeechProvider: "openai" },
        },
      }),
      ["Used for Streaming speech", "Used for Streaming speech in some projects"],
    ],
    [
      "a project whose checkouts differ",
      use(
        [
          { ...streaming, liveVoiceStreamingSpeechProvider: "openai" },
          { ...streaming, liveVoiceStreamingSpeechProvider: "elevenlabs" },
        ],
        { isProject: true },
      ),
      [null, null],
    ],
  ])("%s", (_, actual, expected) => {
    expect(actual).toEqual(expected);
  });
});

describe("voiceApiKeyRemoval", () => {
  const others = (company: string) =>
    `Other devices that use ${company} through Laptop lose access too.`;
  const removal = (provider: "elevenlabs" | "openai", ...args: Parameters<typeof makeScope>) =>
    voiceApiKeyRemoval(provider, makeScope(...args), "Laptop", "en", mSource);

  it("says that Automatic goes on with the other provider", () => {
    expect(
      removal("elevenlabs", streaming, { readAloud: { provider: "elevenlabs", environmentId } }),
    ).toBe(
      `Stops working: read aloud. Streaming speech will switch to OpenAI. ${others("ElevenLabs")}`,
    );
  });

  it.each([
    ["a chosen provider", { ...streaming, liveVoiceStreamingSpeechProvider: "elevenlabs" }, BOTH],
    ["Automatic without another key", streaming, { ...NONE, elevenlabs: true }],
  ] as const)("says that %s stops", (_, settings, keys) => {
    expect(removal("elevenlabs", settings, { keys })).toBe(
      `Stops working: Streaming speech. ${others("ElevenLabs")}`,
    );
  });

  it("tells a project's own choice from its environment's", () => {
    expect(
      removal("elevenlabs", {
        ...streaming,
        projectSettingsOverrides: {
          [projectId]: { liveVoiceStreamingSpeechProvider: "elevenlabs" },
        },
      }),
    ).toBe(
      `Stops working: Streaming speech in some projects. Streaming speech will switch to OpenAI. ${others("ElevenLabs")}`,
    );
  });

  it("leaves out calls that already run on the other provider", () => {
    expect(removal("openai", streaming)).toBe(others("OpenAI"));
  });
});
