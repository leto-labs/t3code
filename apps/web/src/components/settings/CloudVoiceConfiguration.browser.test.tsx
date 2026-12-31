import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
} from "@t3tools/contracts/readAloud";
import * as Option from "effect/Option";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { chooseAudioDestination } from "../../speech/voiceConsent";
import {
  useEnvironmentScope,
  useEnvironmentsWithScope,
  usePreparedConnection,
} from "../../state/session";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";
import { SettingsScopeProvider } from "./SettingsScopeContext";

let serverSettings = DEFAULT_SERVER_SETTINGS;
const settingsListeners = new Set<() => void>();
const subscribeSettings = (listener: () => void) => {
  settingsListeners.add(listener);
  return () => settingsListeners.delete(listener);
};
function publishSettings(settings: typeof DEFAULT_SERVER_SETTINGS) {
  serverSettings = settings;
  for (const listener of settingsListeners) listener();
}
const SAVED_CREDENTIAL = "••••••";

vi.mock(import("../../state/session"), { spy: true });
vi.mock("../../state/environments", async (importOriginal) => {
  const presentationById = new Map();
  return {
    ...(await importOriginal<typeof import("../../state/environments")>()),
    useEnvironments: () => ({
      presentationById,
      environments: [
        {
          environmentId: "voice-host",
          label: "Laptop",
          connection: { phase: "connected" },
          serverConfig: {
            featureFlags: { secretProviders: true },
            secretReferences: true,
            settings: {
              ...useSyncExternalStore(subscribeSettings, () => serverSettings),
              secretProviders: {
                work: { kind: "one_password", label: "Work vault", config: { account: "work" } },
              },
            },
            environment: {
              platform: { os: "linux", arch: "x64" },
              capabilities: {
                voiceTranscription: true,
                cloudVoiceTranscription: true,
                streamingVoice: true,
              },
            },
          },
        },
      ],
    }),
  };
});

const id = EnvironmentId.make("voice-host");

async function withVoicePanel(
  route: (url: URL, request: RequestInfo | URL, init?: RequestInit) => Promise<Response> | null,
  body: (screen: Awaited<ReturnType<typeof render>>) => Promise<void>,
  httpBaseUrl = window.location.origin,
) {
  const target = new PrimaryConnectionTarget({
    environmentId: id,
    label: "Laptop",
    httpBaseUrl,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = Option.some({
    ...target,
    target,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
  });
  using cleanup = new DisposableStack();
  cleanup.defer(() => chooseAudioDestination(null));
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request, window.location.href);
    return route(url, request, init) ?? fetch(request, init);
  });
  await vi.mocked(useEnvironmentsWithScope).withImplementation(
    () => new Set([id]),
    () =>
      vi.mocked(useEnvironmentScope).withImplementation(
        () => true,
        async () => {
          await vi.mocked(usePreparedConnection).withImplementation(
            () => prepared,
            async () => {
              await using screen = await render(
                <AppAtomRegistryProvider>
                  <SettingsScopeProvider search={{}} onChange={() => {}}>
                    <VoiceSettingsPanel />
                  </SettingsScopeProvider>
                </AppAtomRegistryProvider>,
              );
              await body(screen);
            },
          );
        },
      ),
  );
}

it("manages the OpenAI key under Voice API keys, and asks for it where it is missing", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => publishSettings(DEFAULT_SERVER_SETTINGS));
  publishSettings({
    ...DEFAULT_SERVER_SETTINGS,
    liveVoiceDecisionsEnabled: true,
    cloudSpeechCredentials: {
      ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
      openai: SAVED_CREDENTIAL,
    },
  });
  let saved = true;
  const writes: unknown[] = [];
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: saved, xai: false, elevenlabs: false }));
      if (url.pathname !== "/api/voice/cloud/openai/key") return null;
      return new Request(request, init).json().then((body) => {
        writes.push(body);
        saved = false;
        publishSettings({
          ...serverSettings,
          cloudSpeechCredentials: DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
        });
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const required = screen.getByText("An OpenAI API key is required");
      await expect.element(screen.getByText("Used for Fast viewport routing")).toBeVisible();
      await expect.element(screen.getByText("Not used right now")).toBeVisible();
      await expect.element(required).not.toBeInTheDocument();
      await screen.getByRole("button", { name: "Manage OpenAI key" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Remove key…" }).click();
      await dialog.getByRole("button", { name: "Remove key", exact: true }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(screen.getByText("Needed for Fast viewport routing")).toBeVisible();
      await expect.element(required).toBeVisible();
      await expect
        .poll(() => screen.getByRole("button", { name: "Add OpenAI key" }).all())
        .toHaveLength(2);
      publishSettings({ ...serverSettings, liveVoiceDecisionsEnabled: false });
      await expect.element(required).not.toBeInTheDocument();
      expect(writes).toEqual([{ key: null }]);
    },
  );
});

it("updates the automatic streaming provider when Read aloud saves a key", async () => {
  let catalogReads = 0;
  using cleanup = new DisposableStack();
  cleanup.defer(() => {
    publishSettings(DEFAULT_SERVER_SETTINGS);
  });
  publishSettings({
    ...DEFAULT_SERVER_SETTINGS,
    liveVoiceEngine: "streaming",
    cloudSpeechCredentials: {
      ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
      openai: SAVED_CREDENTIAL,
    },
  });
  const previous = getClientSettings().readAloud;
  await updateClientSettings({ readAloud: DEFAULT_READ_ALOUD_SETTINGS });
  try {
    await withVoicePanel(
      (url) => {
        if (url.pathname === "/api/voice/cloud/keys") {
          return Promise.resolve(
            Response.json({
              openai: true,
              xai: false,
              elevenlabs: Boolean(serverSettings.cloudSpeechCredentials.elevenlabs),
            }),
          );
        }
        if (url.pathname === "/api/voice/cloud/elevenlabs/key") {
          publishSettings({
            ...serverSettings,
            cloudSpeechCredentials: {
              ...serverSettings.cloudSpeechCredentials,
              elevenlabs: SAVED_CREDENTIAL,
            },
          });
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (url.pathname === "/api/voice/synthesis/elevenlabs/models") {
          catalogReads += 1;
          return Promise.resolve(
            Response.json({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, apiKeyProvider: "elevenlabs" }),
          );
        }
        return null;
      },
      async (screen) => {
        await expect
          .element(screen.getByRole("switch", { name: "Fast viewport routing (gpt-6-luna)" }))
          .toBeVisible();
        await expect.element(screen.getByText("Uses OpenAI.", { exact: true })).toBeVisible();

        await screen.getByRole("combobox", { name: "Read-aloud provider" }).click();
        await page.getByRole("option", { name: "ElevenLabs via Laptop" }).click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabelText("ElevenLabs API key", { exact: true }).fill("test-speech-key");
        await dialog.getByRole("button", { name: "Save and enable" }).click();
        await expect.element(dialog).not.toBeInTheDocument();

        await expect.element(screen.getByText("Uses ElevenLabs.", { exact: true })).toBeVisible();

        const manage = screen.getByRole("button", { name: "Manage ElevenLabs key" });
        await manage.click();
        await expect.poll(() => catalogReads).toBeGreaterThan(0);
        const before = catalogReads;
        await dialog.getByLabelText("ElevenLabs API key", { exact: true }).fill("replaced-key");
        await dialog.getByRole("button", { name: "Save key" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.poll(() => catalogReads).toBeGreaterThan(before);

        await manage.click();
        await dialog.getByRole("button", { name: "Remove key…" }).click();
        await expect
          .element(
            dialog.getByText(
              "Stops working: read aloud. Streaming speech will switch to OpenAI. Other devices that use ElevenLabs through Laptop lose access too.",
            ),
          )
          .toBeVisible();
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("cancelling a provider's setup keeps the current destination and writes nothing", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const writes: unknown[] = [];
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: false, xai: true }));
      if (url.pathname !== "/api/voice/cloud/openai/key") return null;
      return new Request(request, init).json().then((body) => {
        writes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await expect.element(destination).toHaveTextContent("Laptop");
      await destination.click();
      await page.getByRole("option", { name: "OpenAI via Laptop" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(destination).toHaveTextContent("Laptop");
      expect(writes).toEqual([]);
    },
  );
});

it("enables the chosen provider only after a successful setup", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const writes: unknown[] = [];
  let rejectNextWrite = true;
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: writes.length > 0, xai: true }));
      if (url.pathname !== "/api/voice/cloud/openai/key") return null;
      if (rejectNextWrite) {
        rejectNextWrite = false;
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return new Request(request, init).json().then((body) => {
        writes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await destination.click();
      await page.getByRole("option", { name: "OpenAI via Laptop" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("combobox", { name: "OpenAI API key source" }).click();
      await page.getByRole("option", { name: "Work vault" }).click();
      await dialog.getByLabelText("OpenAI API key reference").fill("op://Work/Voice/key");
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog.getByRole("alert")).toBeVisible();
      expect(writes).toEqual([]);
      await expect.element(dialog.getByRole("button", { name: "Save and enable" })).toBeEnabled();
      await dialog.getByLabelText("OpenAI API key reference").click();
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(destination).toHaveTextContent("OpenAI via Laptop");
      expect(writes).toEqual([{ key: { provider: "work", reference: "op://Work/Voice/key" } }]);
    },
  );
});

it("uses a provider's saved key without writing it, and turns dictation off", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  await withVoicePanel(
    (url) =>
      url.pathname === "/api/voice/cloud/keys"
        ? Promise.resolve(Response.json({ openai: false, xai: true }))
        : null,
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await destination.click();
      await page.getByRole("option", { name: "Grok Voice Transcribe via Laptop" }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Use Grok Voice Transcribe" })
        .click();
      await expect.element(destination).toHaveTextContent("Grok Voice Transcribe via Laptop");
      await destination.click();
      await page.getByRole("option", { name: "Off", exact: true }).click();
      await expect.element(destination).toHaveTextContent("Off");
    },
  );
});

it("finishes an OpenRouter sign-in with a pasted code", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const codes: unknown[] = [];
  using _tab = vi
    .spyOn(window, "open")
    .mockReturnValue({ document: document.implementation.createHTMLDocument() } as Window);
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: false, xai: false, openrouter: false }));
      if (url.pathname === "/api/voice/cloud/openrouter/sign-in")
        return Promise.resolve(
          Response.json({ authorizationUrl: "https://openrouter.ai/auth", state: "test-state" }),
        );
      if (url.pathname !== "/api/voice/cloud/openrouter/sign-in/code")
        return Promise.resolve(new Response(null, { status: 404 }));
      return new Request(request, init).json().then((body) => {
        codes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await destination.click();
      await page.getByRole("option", { name: "OpenRouter via Laptop" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Sign in with OpenRouter" }).click();
      await dialog.getByLabelText("Code from OpenRouter").fill("test-code");
      await dialog.getByRole("button", { name: "Finish" }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      expect(codes).toEqual([{ state: "test-state", code: "test-code" }]);
      await expect.element(destination).toHaveTextContent("OpenRouter via Laptop");
    },
    // OpenRouter asks for a pasted code only when it can't return to an https or localhost server.
    "http://192.0.2.1",
  );
});

it("confirms a read-aloud provider in its key dialog, after the key lookup", async () => {
  let finishLookup: () => void = () => {};
  const lookup = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  const writes: unknown[] = [];
  const previous = getClientSettings().readAloud;
  await updateClientSettings({ readAloud: DEFAULT_READ_ALOUD_SETTINGS });
  try {
    await withVoicePanel(
      (url, request, init) => {
        if (url.pathname === "/api/voice/cloud/keys")
          return lookup.then(() => Response.json({ openai: false, xai: false, openrouter: false }));
        if (url.pathname === "/api/voice/cloud/xai/key")
          return new Request(request, init).json().then((body) => {
            writes.push(body);
            return new Response(null, { status: 204 });
          });
        if (url.pathname === "/api/voice/synthesis/xai/models")
          return Promise.resolve(
            Response.json({
              ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
              apiKeyProvider: "xai",
              defaultModel: "server-default",
              supportsModelSelection: true,
              models: [{ id: "server-default", name: "Server default", voices: [] }],
            }),
          );
        return null;
      },
      async (screen) => {
        const provider = screen.getByRole("combobox", { name: "Read-aloud provider" });
        const dialog = page.getByRole("dialog");
        await provider.click();
        await page.getByRole("option", { name: "Grok TTS via Laptop" }).click();
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(provider).toHaveTextContent("Off");
        await provider.click();
        await page.getByRole("option", { name: "Grok TTS via Laptop" }).click();
        await expect.element(dialog.getByText(/Checking for an API key/)).toBeVisible();
        await expect
          .element(dialog.getByLabelText("xAI API key", { exact: true }))
          .not.toBeInTheDocument();
        finishLookup();
        await dialog.getByLabelText("xAI API key", { exact: true }).fill("test-speech-key");
        await dialog.getByRole("button", { name: "Save and enable" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        expect(writes).toEqual([{ key: "test-speech-key" }]);
        await expect.element(provider).toHaveTextContent("Grok TTS via Laptop");
        await expect
          .element(screen.getByRole("combobox", { name: "Read-aloud model" }))
          .toHaveValue("Server default");
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("shows a catalog transport failure instead of empty model controls", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => publishSettings(DEFAULT_SERVER_SETTINGS));
  publishSettings({
    ...DEFAULT_SERVER_SETTINGS,
    cloudSpeechCredentials: {
      ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
      xai: SAVED_CREDENTIAL,
    },
  });
  const previous = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai", environmentId: id },
  });
  try {
    await withVoicePanel(
      (url) =>
        url.pathname === "/api/voice/synthesis/xai/models"
          ? Promise.resolve(new Response(null, { status: 500 }))
          : null,
      async (screen) => {
        await expect
          .element(
            screen.getByText(
              "Could not load speech models. Check the selected environment and provider configuration.",
            ),
          )
          .toBeVisible();
        await expect
          .element(screen.getByRole("combobox", { name: "Read-aloud model" }))
          .not.toBeInTheDocument();
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("updates the read-aloud missing-key warning after saving and removing a key", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => publishSettings(DEFAULT_SERVER_SETTINGS));
  let hasXaiKey = false;
  const previous = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai", environmentId: id },
  });
  try {
    await withVoicePanel(
      (url, request, init) => {
        if (url.pathname === "/api/voice/cloud/keys")
          return Promise.resolve(
            Response.json({ openai: false, xai: hasXaiKey, openrouter: false, elevenlabs: false }),
          );
        if (url.pathname === "/api/voice/cloud/xai/key")
          return new Request(request, init).json().then((body: { key: unknown }) => {
            hasXaiKey = body.key !== null;
            publishSettings({
              ...serverSettings,
              cloudSpeechCredentials: {
                ...serverSettings.cloudSpeechCredentials,
                xai: hasXaiKey ? SAVED_CREDENTIAL : "",
              },
            });
            return new Response(null, { status: 204 });
          });
        if (url.pathname === "/api/voice/synthesis/xai/models")
          return Promise.resolve(
            Response.json({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, apiKeyProvider: "xai" }),
          );
        return null;
      },
      async (screen) => {
        const missingKey = screen.getByText(
          "Laptop has no xAI API key. Add one with the key button.",
        );
        const dialog = page.getByRole("dialog");
        await expect.element(missingKey).toBeVisible();

        await screen.getByRole("button", { name: "Manage read-aloud key" }).click();
        await dialog.getByLabelText("xAI API key", { exact: true }).fill("xai-speech-key");
        await dialog.getByRole("button", { name: "Save key" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(missingKey).not.toBeInTheDocument();

        await screen.getByRole("button", { name: "Manage read-aloud key" }).click();
        await dialog.getByRole("button", { name: "Remove key…" }).click();
        await dialog.getByRole("button", { name: "Remove key" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(missingKey).toBeVisible();
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});
