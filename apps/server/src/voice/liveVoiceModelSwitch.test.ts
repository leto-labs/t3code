import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { describe, expect, it } from "@effect/vitest";

import {
  asksWhichModel,
  classifiedModelRequest,
  matchSpokenModel,
  modelSwitchRequest,
} from "./liveVoiceModelSwitch.ts";

const sol = {
  slug: "gpt-6-sol",
  name: "GPT-6 Sol",
  shortName: "Sol",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
      {
        id: "serviceTier",
        label: "Speed",
        type: "select",
        options: [
          { id: "default", label: "Standard", isDefault: true },
          { id: "priority", label: "Fast" },
          { id: "ultrafast", label: "Ultrafast" },
        ],
      },
      {
        id: "approval",
        label: "Approval",
        type: "select",
        role: "mode",
        options: [{ id: "high", label: "High" }],
      },
    ],
  },
} satisfies ServerProviderModel;
const model = (slug: string, name: string, shortName?: string): ServerProviderModel => ({
  slug,
  name,
  ...(shortName ? { shortName } : {}),
  isCustom: false,
  capabilities: null,
});
const instance = (
  id: string,
  driver: string,
  models: ReadonlyArray<ServerProviderModel>,
  pooled: boolean,
  eligible = true,
) => {
  const provider: ServerProvider = {
    displayName: id,
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(driver),
    enabled: eligible,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    version: null,
    slashCommands: [],
    skills: [],
    models,
  };
  return models.map((model) => ({ provider, model, eligible, pooled }));
};
const catalog = [
  ...instance("codex-home", "codex", [sol], false),
  ...instance(
    "codex-auto",
    "codex",
    [sol, model("gpt-6-inkling", "GPT-6 Inkling", "Inkling")],
    true,
  ),
  ...instance(
    "claude-auto",
    "claudeAgent",
    [
      {
        ...model("claude-opus-5-6", "Claude Opus 5.6", "Opus"),
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              role: "reasoning",
              type: "select",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
      model("claude-sonnet-5-6", "Claude Sonnet 5.6", "Sonnet"),
    ],
    true,
  ),
  ...instance("disabled", "acpRegistry", [model("starling", "Starling")], false, false),
  ...instance(
    "wide",
    "cursor",
    [
      model("gpt-5-chat", "GPT-5 Chat", "Chat"),
      model("composer-2", "Composer 2", "Composer"),
      model("fable-5-2", "Fable 5.2"),
      model("auto", "Auto", "Default"),
      model("dev-preview", "Dev Preview"),
    ],
    false,
  ),
  ...instance("copilot", "copilot", [model("gh", "GitHub")], false, false),
];

const resolve = (phrase: string, classified = false) => {
  if (asksWhichModel(phrase)) return { kind: "ask_name" as const, selection: undefined };
  const parsed = classified ? classifiedModelRequest(phrase) : modelSwitchRequest(phrase);
  if (!parsed) return undefined;
  const target = matchSpokenModel(
    parsed.name,
    catalog,
    classified ? "classified" : "partial" in parsed && parsed.partial ? "partial" : "exact",
  );
  return target.kind === "match" || target.kind === "unsure"
    ? { ...target, followUp: parsed.followUp }
    : classified
      ? { kind: "ask_name" as const, selection: undefined }
      : undefined;
};

describe("spoken model selection", () => {
  it.each([
    [
      "Switch to Sol ultrafast",
      "codex-auto",
      "gpt-6-sol",
      [{ id: "serviceTier", value: "ultrafast" }],
    ],
    [
      "Switch the model, I think. Let's switch it to like Sol ultrafast",
      "codex-auto",
      "gpt-6-sol",
      [{ id: "serviceTier", value: "ultrafast" }],
    ],
    ["Upgrade to Opus", "claude-auto", "claude-opus-5-6", undefined],
    [
      "Switch to Opus with high reasoning",
      "claude-auto",
      "claude-opus-5-6",
      [{ id: "effort", value: "high" }],
    ],
    ["Use Claude Sonnet", "claude-auto", "claude-sonnet-5-6", undefined],
    ["Go back to Inkling", "codex-auto", "gpt-6-inkling", undefined],
    ["Use Sol on high", "codex-auto", "gpt-6-sol", [{ id: "reasoningEffort", value: "high" }]],
    [
      "Could you switch to Sol on low and fast, please?",
      "codex-auto",
      "gpt-6-sol",
      [
        { id: "reasoningEffort", value: "low" },
        { id: "serviceTier", value: "priority" },
      ],
    ],
    ["Switch to Sol", "codex-auto", "gpt-6-sol", undefined],
  ])(
    "picks a catalog model and only the stated options (case %#)",
    (phrase, instanceId, model, options) => {
      expect(resolve(phrase)).toMatchObject({ kind: "match", selection: { instanceId, model } });
      expect(resolve(phrase)?.selection?.options).toEqual(options);
      expect(resolve(phrase)).toHaveProperty("followUp", undefined);
    },
  );

  it.each([
    "Set it to 5",
    "Set it to 2",
    "Pick 2",
    "Set it to 120",
    "Use Opus to review this",
    "Use Opus and explain this",
    "Pick Opus and explain this",
    "Select Opus, then explain this",
    "Switch to chat",
    "Use the composer",
    "Use the default",
    "Set it to auto",
    "Switch to dev",
    "Switch to next",
    "Switch to preview",
    "Use GitHub to find the issue",
    "Change the model to include an email field",
    "Set the model to Opus in the config",
    "Set the model to low reasoning",
    "Switch the model to low reasoning",
    "Switch to sonic",
    "Don't switch to Opus",
    "Should we switch to Opus?",
    "Use the fast path",
    "Switch to dark mode",
    "Use React",
    "Switch to main",
    "Change to Opus later",
    "Go back to the previous one",
    "Pick the first option",
    "Is Opus better than Sol?",
    "Add Sonnet to the model list",
    "Explain how to switch to Sol",
    "Use the Sol file",
    "Switch to the Claude project",
    "Switch the model to Starling",
  ])("routes ordinary speech as work (review case %#)", (phrase) => {
    expect(resolve(phrase)).toBeUndefined();
  });

  it.each([
    "Use Opus to review this",
    "Use Opus and explain this",
    "Pick Opus and explain this",
    "Select Opus, then explain this",
    "Change the model to include an email field",
    "Set the model to Opus in the config",
    "Set the model to low reasoning",
    "Switch the text agent to low reasoning",
    "Don't switch to Opus",
    "Is Opus better than Sol?",
    "Add Sonnet to the model list",
  ])("routes work even if Decisions classifies it as a switch (case %#)", (phrase) => {
    expect(resolve(phrase, true)).toBeUndefined();
  });

  it.each([
    ["Switch to Sonnet 5.6", "claude-sonnet-5-6"],
    ["Can you switch to Opus?", "claude-opus-5-6"],
    ["Change the model to Opus", "claude-opus-5-6"],
    ["Set the model to Opus", "claude-opus-5-6"],
    ["Switch to Sonnet instead", "claude-sonnet-5-6"],
    ["Switch to Opus for now", "claude-opus-5-6"],
    ["Switch to GPT six Sol", "gpt-6-sol"],
    ["Switch to Opus five point six", "claude-opus-5-6"],
    ["Hey, switch to Opus", "claude-opus-5-6"],
    ["Actually, switch to Opus", "claude-opus-5-6"],
    ["Yeah, switch to Opus", "claude-opus-5-6"],
    ["Just switch to Opus", "claude-opus-5-6"],
  ])("matches the whole requested model (review case %#)", (phrase, model) => {
    expect(resolve(phrase)).toMatchObject({ kind: "match", selection: { model } });
  });

  it.each([
    "Switch the model",
    "Switch to another model",
    "Switch to another model, please",
    "Switch models",
    "Switch to a different model",
    "Switch to a faster model",
  ])("asks for a name (review case %#)", (phrase) =>
    expect(resolve(phrase)?.kind).toBe("ask_name"),
  );
  it.each([
    "Switch this thread to Opus",
    "Hey, switch this thread to Opus instead",
    "Go with Opus",
    "Make it Opus",
    "I'd prefer Opus",
  ])("extracts a name following a positive classification (review case %#)", (phrase) => {
    expect(resolve(phrase)).toBeUndefined();
    expect(resolve(phrase, true)).toMatchObject({
      kind: "match",
      selection: { model: "claude-opus-5-6" },
    });
  });

  it("preserves follow-up work and handles missing options, ambiguous matches and unavailable models", () => {
    expect(resolve("Switch to Opus and explain this")).toMatchObject({
      kind: "match",
      followUp: "explain this",
    });
    expect(resolve("Switch to Opus. Then run the tests.")).toMatchObject({
      kind: "match",
      followUp: "run the tests.",
    });
    expect(resolve("Switch to Opus, thanks")).toMatchObject({
      kind: "match",
      followUp: undefined,
    });
    expect(resolve("Switch to Opus, extra high")).toMatchObject({
      kind: "match",
      followUp: undefined,
      unsupported: ["extra high"],
    });
    expect(resolve("Use Sonnet ultrafast")).toMatchObject({
      kind: "match",
      unsupported: ["ultrafast"],
    });
    expect(resolve("Switch to Sonn")).toMatchObject({ kind: "unsure", label: "Claude Sonnet 5.6" });
    expect(resolve("Switch to Claude")).toMatchObject({ kind: "unsure" });
    expect(resolve("Use Sonn")).toBeUndefined();
    expect(resolve("Switch to Opus and refactor this")).toMatchObject({
      kind: "match",
      followUp: "refactor this",
    });
    expect(resolve("Set the model to Purple Ferret", true)?.kind).toBe("ask_name");
    expect(resolve("I'd prefer Opus", true)).toMatchObject({ kind: "match" });
    expect(
      matchSpokenModel("I want either Opus or Claude Sonnet", catalog, "classified"),
    ).toMatchObject({
      kind: "unsure",
    });
  });
});
