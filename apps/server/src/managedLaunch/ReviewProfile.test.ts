import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  ManagedLaunchReviewStartGrantKind,
  ManagedLaunchReviewVerdictCredentialKind,
} from "@t3tools/contracts/managedLaunch";
import {
  OrchestrationV2BeadId,
  OrchestrationV2DispatchRequestId,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  managedReviewAllowedT3Tools,
  type ManagedReviewExecutionProfile,
  type McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeDynamicToolItem,
  makeThread,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  buildCodexTurnStartParams,
  codexThreadRuntimeParams,
} from "../orchestration-v2/Adapters/CodexAdapter.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { makeAutoPoolAdapter } from "../provider/AutoPoolAdapter.ts";
import { CodexAutoCapabilities } from "../provider/Drivers/CodexAutoProvider.ts";
import {
  makeClaimProcessEnvironmentIssuer,
  scrubClaimCredential,
} from "./claimProcessEnvironment.ts";
import { decodeClaimCredentialEnv } from "./Signing.ts";
import { managedReadOnlyProfile, managedSessionProfile } from "./threadStamp.ts";

const threadId = ThreadId.make("managed-review");
const environmentId = EnvironmentId.make("test-environment");
const providerInstanceId = ProviderInstanceId.make("test-provider");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };
const profiles = ["read_only", "read_only_docs", "background_read_only"] as const;
const secretEnvironment = {
  T3CODE_CLAIM_CREDENTIAL: "claim-secret",
  T3CODE_IDENTITY_ASSERTION_TOKEN: "identity-secret",
  T3CODE_IDENTITY_ASSERTION_URL: "https://example.test/identity",
  T3_BEADS_URL: "https://example.test/beads",
  T3_BEADS_TOKEN: "beads-secret",
  GH_TOKEN: "github-secret",
  GITHUB_TOKEN: "github-secret",
  BWS_ACCESS_TOKEN: "bitwarden-secret",
  AWS_ACCESS_KEY_ID: "aws-key-id",
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  AWS_SESSION_TOKEN: "aws-session",
  T3_OPERATOR_TOKEN: "operator-secret",
  T3_FLEET_TOKEN: "fleet-secret",
};

function reviewMcpSession(reviewProfile: ManagedReviewExecutionProfile): McpProviderSessionConfig {
  return {
    threadId,
    providerInstanceId,
    environmentId,
    providerSessionId: "test-session",
    browserToolsAvailable: true,
    capabilities: new Set(["preview", "device"]),
    reviewProfile,
    endpoint: "http://127.0.0.1:12345/mcp",
    authorizationHeader: "Bearer reviewer-token",
    identityAssertion: { url: "https://example.test/identity", token: "identity-secret" },
    tools: {
      servers: [
        {
          name: "user-stdio",
          transport: { type: "stdio", command: "user-mcp", args: [], env: [] },
        },
      ],
      disabledSkills: ["user-skill"],
      fingerprint: "user-tools",
    },
  };
}

it.effect("withholds the claim credential from reviews with claim signing configured", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const managedLaunchClaimKeyFile = yield* fs.makeTempFileScoped();
    yield* fs.writeFileString(
      managedLaunchClaimKeyFile,
      JSON.stringify({
        kid: "test-key",
        privateKeySeed: Buffer.alloc(32, 1).toString("base64url"),
      }),
    );
    const config = yield* ServerConfig;
    const issue = yield* makeClaimProcessEnvironmentIssuer.pipe(
      Effect.provideService(ServerConfig, { ...config, managedLaunchClaimKeyFile }),
      Effect.provideService(ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    );
    const now = yield* DateTime.now;
    const thread = makeThread(threadId, now);
    const managedLaunch = {
      projectId: thread.projectId,
      launchPath: "daemon" as const,
      beadId: OrchestrationV2BeadId.make("test-bead"),
      dispatchRequestId: OrchestrationV2DispatchRequestId.make("test-dispatch"),
    };
    const { T3CODE_CLAIM_CREDENTIAL } = yield* issue({
      ...thread,
      managedLaunch: { ...managedLaunch, launchKind: "implement" },
    });
    expect(T3CODE_CLAIM_CREDENTIAL).toEqual(expect.any(String));
    expect(decodeClaimCredentialEnv(T3CODE_CLAIM_CREDENTIAL!).payload.threadId).toBe(threadId);
    expect(
      yield* issue({
        ...thread,
        managedLaunch: {
          launchKind: "background",
          launchPath: "daemon",
          dispatchRequestId: managedLaunch.dispatchRequestId,
          projectId: thread.projectId,
          parentThreadId: ThreadId.make("parent"),
          parentTitle: "Parent",
          parentEnvironmentId: environmentId,
          notifyParentOnComplete: "never",
        },
      }),
    ).toEqual({});
    expect(
      yield* issue({ ...thread, managedLaunch: { ...managedLaunch, launchKind: "review" } }),
    ).toEqual({});
    const fullAccessReview = {
      ...managedLaunch,
      launchKind: "review",
      review: {
        executionProfile: "worktree_full_access",
        handoffCommit: "1".repeat(40),
        handoffRev: 1,
        reviewDepth: "deep",
        comparisonBaseSha: "2".repeat(40),
        packetDigest: `sha256:${"0".repeat(64)}`,
        verdictDeadline: "2099-01-01T00:00:00Z",
      },
    } as const;
    expect(managedSessionProfile(fullAccessReview)).toBe("worktree_full_access");
    expect(managedReadOnlyProfile(fullAccessReview)).toBeUndefined();
    expect(yield* issue({ ...thread, managedLaunch: fullAccessReview })).toEqual({});
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "review-profile-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it("scrubs named session credentials and exact strings without mutating unrelated data", () => {
  const clean = { text: "Bearer unrelated", items: ["ordinary output"] };
  expect(scrubClaimCredential(clean)).toBe(clean);
  expect(
    scrubClaimCredential(
      {
        CLAUDE_CODE_MESSAGING_TOKEN: "hidden",
        "env.T3_ACP_MCP_AUTHORIZATION": "Bearer hidden",
        env: [
          { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer abc" },
          { name: "OTHER", value: "keep" },
        ],
        lines: [
          "CLAUDE_CODE_MESSAGING_TOKEN=hidden",
          "T3_ACP_MCP_AUTHORIZATION=Bearer hidden",
          't3_acp_mcp_authorization="Bearer hidden"',
          '{\\"CLAUDE_CODE_MESSAGING_TOKEN\\":\\"abc\\"}',
          '{"name":"T3_ACP_MCP_AUTHORIZATION","value":"Bearer abc"}',
          'T3_ACP_MCP_AUTHORIZATION="Bearer abc123',
          "raw: value.only value.only",
        ],
      },
      ["value.only"],
    ),
  ).toEqual({
    env: [
      { name: "T3_ACP_MCP_AUTHORIZATION", value: "[redacted]" },
      { name: "OTHER", value: "keep" },
    ],
    lines: [
      "CLAUDE_CODE_MESSAGING_TOKEN=[redacted]",
      "T3_ACP_MCP_AUTHORIZATION=[redacted]",
      't3_acp_mcp_authorization="[redacted]"',
      '{\\"CLAUDE_CODE_MESSAGING_TOKEN\\":\\"[redacted]\\"}',
      '{"name":"T3_ACP_MCP_AUTHORIZATION","value":"[redacted]"}',
      'T3_ACP_MCP_AUTHORIZATION="[redacted]',
      "raw: [redacted] [redacted]",
    ],
  });
});

it("scrubs managed review verdict and start credentials", () => {
  for (const kind of [
    ManagedLaunchReviewVerdictCredentialKind,
    ManagedLaunchReviewStartGrantKind,
  ]) {
    const envelope = { kind, payload: "secret" };
    const encoded = Buffer.from(JSON.stringify(envelope)).toString("base64url");
    expect(scrubClaimCredential({ items: [envelope] })).toEqual({ items: ["[redacted]"] });
    expect(scrubClaimCredential(`credential=${encoded}`)).toBe("credential=[redacted]");
  }
  expect(
    scrubClaimCredential({
      "tool.verdictToken": "secret",
      VERDICT_TOKEN: "secret",
      "tool.T3CODE_VERDICT_TOKEN": "secret",
      verdictCredential: "secret",
      "tool.verdict_credential": "secret",
      keep: 'prefix {"verdictToken" : "secret", "message": "keep"}',
    }),
  ).toEqual({ keep: 'prefix {"verdictToken":"[redacted]", "message": "keep"}' });
});

it.effect("strips verdict fields from both persisted tool inputs and embedded JSON", () =>
  Effect.gen(function* () {
    const sink = yield* EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const verbatim = '{ "note": "mentions verdictToken", "value": 1.00 }';
    const item = makeDynamicToolItem(threadId, TurnItemId.make("review-verdict"), now, {
      toolName: "t3_review_submit_pass",
      input: {
        verdictToken: "secret-token",
        verdictCredential: "secret-credential",
        arguments:
          '{"verdictToken": "token", "verdictCredential": "credential", "summary": "pass"}',
        verbatim,
      },
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("review-created", makeThread(threadId, now)),
        turnItemUpdatedEvent("review-verdict-event", item),
      ],
    });
    const rows = yield* sql<{ inputJson: string }>`
      SELECT json_extract(payload_json, '$.input') AS inputJson
      FROM orchestration_events WHERE event_id = 'review-verdict-event'
      UNION ALL
      SELECT json_extract(payload_json, '$.input') AS inputJson
      FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'review-verdict'
    `;
    const expected = { arguments: '{"summary":"pass"}', verbatim };
    expect(rows.map((row) => JSON.parse(row.inputJson))).toEqual([expected, expected]);
  }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
);

it.each(profiles)("isolates Claude's %s review query", (profile) => {
  const mcpSession = reviewMcpSession(profile);
  const query = makeClaudeQueryOptions({
    nativeThreadId: threadId,
    resume: false,
    cwd: "/review",
    modelSelection,
    mcpSession,
    mcpServers: { unrelated: { type: "stdio", command: "unrelated" } },
    allowedTools: ["Bash"],
    sdkSettings: { env: { GH_TOKEN: "from-settings" } },
    appendSystemPromptFileText: "Unrelated system prompt",
    browserToolsAvailable: true,
    deviceToolsAvailable: true,
    agentFeedback: "auto",
    environment: {
      ...secretEnvironment,
      HOME: "/home/test",
      PATH: "/bin",
      ANTHROPIC_API_KEY: "claude-auth",
    },
  });
  expect(query.tools).toEqual([]);
  expect(query.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Edit", "Write", "Agent"]));
  expect(query.allowedTools).toEqual(
    managedReviewAllowedT3Tools(profile).map((name) => `mcp__t3-code__${name}`),
  );
  expect(query.mcpServers).toEqual({
    "t3-code": {
      type: "http",
      url: mcpSession.endpoint,
      headers: { Authorization: mcpSession.authorizationHeader },
      timeout: expect.any(Number),
    },
  });
  expect(query).toMatchObject({
    permissionMode: "dontAsk",
    permissionPrompts: "none",
    settingSources: [],
    strictMcpConfig: true,
    plugins: [],
    skills: [],
    settings: { disableAllHooks: true, allowManagedHooksOnly: true },
    env: { HOME: "/home/test", PATH: "/bin", ANTHROPIC_API_KEY: "claude-auth" },
    systemPrompt: {
      append: expect.stringContaining(
        profile === "background_read_only" ? "file tools" : "t3_review_*",
      ),
    },
  });
  for (const name of Object.keys(secretEnvironment)) expect(query.env).not.toHaveProperty(name);
  expect(JSON.stringify(query.settings)).not.toContain("from-settings");
  expect(JSON.stringify(query.systemPrompt)).not.toMatch(
    /unrelated|preview_|device_|delegate_task/i,
  );
});

it.effect.each(profiles)("isolates Codex's %s review thread and turn", (profile) =>
  Effect.gen(function* () {
    const mcpSession = reviewMcpSession(profile);
    const policy = {
      cwd: "/review",
      runtimeMode: "full-access",
      interactionMode: "plan",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "dangerFullAccess" },
      environment: { GH_TOKEN: Redacted.make("workspace-secret") },
    } satisfies ProviderAdapterRuntimePolicy;
    const names = ["host-stdio", "host-http", "t3-code-direct"];
    const params = codexThreadRuntimeParams({
      threadId,
      mcpSession,
      mcpServerNames: { all: names, stdio: ["host-stdio"], defaultCompactLimit: true },
      modelSelection,
      runtimePolicy: policy,
      delegation: {
        beadId: OrchestrationV2BeadId.make("test-bead"),
        dispatchRequestId: OrchestrationV2DispatchRequestId.make("test-dispatch"),
      },
      claimEnvironment: secretEnvironment,
      backgroundCompaction: true,
      lateBackgroundCompaction: true,
      mcpToolRefresh: true,
    });
    expect(params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
    // Exact: a server-wide `default_tools_approval_mode` or an approval for any other tool fails.
    const approve = { approval_mode: "approve" };
    expect(params.config["mcp_servers.t3-code"]).toEqual({
      url: mcpSession.endpoint,
      tool_timeout_sec: expect.any(Number),
      http_headers: { Authorization: mcpSession.authorizationHeader },
      enabled_tools: managedReviewAllowedT3Tools(profile),
      tools: {
        ...(profile === "background_read_only"
          ? {}
          : {
              t3_review_git_diff: approve,
              t3_review_git_show: approve,
              t3_review_git_log: approve,
              t3_review_submit_pass: approve,
              t3_review_submit_rework: approve,
            }),
        t3_review_read_file: approve,
        t3_review_list_files: approve,
        t3_review_search_files: approve,
        ...(profile === "read_only_docs" ? { t3_review_openspec_validate: approve } : {}),
      },
    });
    const approvalKeys = Object.keys(params.config).filter((key) => /approval/.test(key));
    expect(approvalKeys).toEqual([]);
    for (const name of names) expect(params.config[`mcp_servers.${name}.enabled`]).toBe(false);
    expect(params.config["mcp_servers.t3-code-direct"]).toBeUndefined();
    expect(params.config["mcp_servers.user-stdio"]).toBeUndefined();
    expect(params.config["shell_environment_policy.inherit"]).toBe("none");
    expect(Object.keys(params.config).some((key) => /\.env\.|\.set\./.test(key))).toBe(false);
    expect(JSON.stringify(params.config)).not.toMatch(
      /claim-secret|identity-secret|test-bead|workspace-secret/,
    );
    expect(params.config).toMatchObject({
      "features.shell_tool": false,
      "features.unified_exec": false,
      "features.multi_agent": false,
      "features.hooks": false,
      "tools.experimental_request_user_input.enabled": false,
      web_search: "disabled",
    });
    const turn = yield* buildCodexTurnStartParams({
      nativeThreadId: "test-native-thread",
      codexInput: [],
      runtimePolicy: policy,
      modelSelection,
      hasT3Mcp: true,
      browserToolsAvailable: true,
      deviceToolsAvailable: true,
      reviewProfile: profile,
    });
    expect(turn.approvalPolicy).toBe("never");
    expect(turn.sandboxPolicy?.type).toBe("readOnly");
    expect(turn.additionalContext).toEqual({
      t3_code_review: {
        kind: "application",
        value: expect.stringContaining(
          profile === "background_read_only" ? "file tools" : "t3_review_*",
        ),
      },
    });
    expect(turn.collaborationMode?.mode).toBe("default");
  }),
);

it.effect("allows shell tools and preapproves only review MCP tools for a full-access review", () =>
  Effect.gen(function* () {
    const reviewProfile = "worktree_full_access";
    const mcpSession = reviewMcpSession(reviewProfile);
    const runtimePolicy = {
      cwd: "/review",
      runtimeMode: "full-access",
      interactionMode: "default",
    } as const;
    const reviewTools = managedReviewAllowedT3Tools(reviewProfile);
    expect(reviewTools).toContain("t3_review_submit_pass");
    expect(reviewTools).toContain("t3_review_submit_rework");
    expect(reviewTools).not.toContain("t3_review_openspec_validate");
    const claude = makeClaudeQueryOptions({
      modelSelection,
      nativeThreadId: "test-native-thread",
      resume: false,
      cwd: runtimePolicy.cwd,
      mcpSession,
      environment: { ...secretEnvironment, AWS_SECURITY_TOKEN: "legacy-token", PATH: "/bin" },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
    expect(claude).toMatchObject({
      tools: { type: "preset", preset: "claude_code" },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      strictMcpConfig: true,
      allowedTools: reviewTools.map((name) => `mcp__t3-code__${name}`),
      disallowedTools: ["AskUserQuestion", "ExitPlanMode"],
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: expect.stringContaining("t3_review_submit_pass or t3_review_submit_rework"),
      },
    });
    expect(Object.keys(claude.mcpServers ?? {})).toEqual(["t3-code"]);
    expect(claude.env?.PATH).toBe("/bin");
    for (const key of [...Object.keys(secretEnvironment), "AWS_SECURITY_TOKEN"]) {
      expect(claude.env).not.toHaveProperty(key);
    }
    const codex = codexThreadRuntimeParams({
      threadId,
      mcpSession,
      modelSelection,
      runtimePolicy,
      backgroundCompaction: false,
      lateBackgroundCompaction: false,
      mcpToolRefresh: false,
    });
    expect(codex.sandbox).toBeUndefined();
    expect(codex.config["features.shell_tool"]).toBeUndefined();
    expect(codex.config["features.unified_exec"]).toBeUndefined();
    expect(codex.config["mcp_servers.t3-code-direct"]).toBeUndefined();
    const excludes = codex.config["shell_environment_policy.exclude"];
    expect(excludes).toEqual(expect.any(Array));
    const excludesKey = (key: string) =>
      Array.isArray(excludes) &&
      excludes.some(
        (glob) =>
          typeof glob === "string" &&
          (glob.endsWith("*") ? key.startsWith(glob.slice(0, -1)) : key === glob),
      );
    for (const key of [...Object.keys(secretEnvironment), "AWS_SECURITY_TOKEN"]) {
      expect(excludesKey(key), key).toBe(true);
    }
    expect(excludesKey("PATH")).toBe(false);
    expect(codex.config["mcp_servers.t3-code"]).toMatchObject({
      enabled_tools: reviewTools,
      tools: {
        t3_review_submit_pass: { approval_mode: "approve" },
        t3_review_submit_rework: { approval_mode: "approve" },
      },
    });
    const turn = yield* buildCodexTurnStartParams({
      nativeThreadId: "test-native-thread",
      codexInput: [],
      runtimePolicy,
      modelSelection,
      reviewProfile,
    });
    expect(turn.sandboxPolicy?.type).toBe("dangerFullAccess");
    expect(turn.approvalPolicy).toMatchObject({ granular: { sandbox_approval: false } });
    expect(turn.additionalContext).toMatchObject({
      t3_code_review: {
        value: expect.stringContaining("t3_review_submit_pass or t3_review_submit_rework"),
      },
    });
  }),
);

it.each(["codex", "claudeAgent"])("advertises review support for the %s pool", (driver) => {
  const unused = () => Effect.die("Only the pool capability should be read");
  const adapter = makeAutoPoolAdapter({
    instanceId: providerInstanceId,
    driver: ProviderDriverKind.make(driver),
    label: "Test pool",
    capabilities: CodexAutoCapabilities,
    openNative: unused,
    quotaFailure: () => undefined,
    router: {
      reserve: unused,
      release: unused,
      preview: unused,
      reserveCurrent: unused,
      hasUsageAllowance: unused,
      normalizeSelection: unused,
      refreshUsage: unused,
      refreshStale: unused,
    },
  });
  expect(adapter.supportsReviewReadOnlyProfile).toBe(true);
});
