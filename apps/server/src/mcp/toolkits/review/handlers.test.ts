// oxlint-disable effecttsgo/node-builtin-import -- The fixture is a real Git worktree with symlinks and an Ed25519 key file.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ManagedLaunchReviewVerdictCredentialKind } from "@t3tools/contracts/managedLaunch";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ServerConfig } from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ReviewVerdictTokens from "../../../managedLaunch/ReviewVerdictTokenStore.ts";
import * as Signing from "../../../managedLaunch/Signing.ts";
import { ProjectionStoreV2 } from "../../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { descriptorOf } from "../../../peer/PeerLinks.testkit.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as ReviewHandlers from "./handlers.ts";
import { ReviewToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment-review");
const threadId = ThreadId.make("thread-review");
const dispatchRequestId = "dispatch-review-1";
const beadId = "bead-review-1";
const verdictToken = "verdict-token-secret-0123456789";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Reviewer",
      GIT_AUTHOR_EMAIL: "reviewer@example.com",
      GIT_COMMITTER_NAME: "Reviewer",
      GIT_COMMITTER_EMAIL: "reviewer@example.com",
    },
  }).trim();

const fixtureRoots: Array<string> = [];
afterAll(() => {
  for (const root of fixtureRoots) NodeFS.rmSync(root, { recursive: true, force: true });
});

/** A repository whose head commit changes `src/a.ts`, with symlinks inside and outside it. */
const makeFixture = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-review-"));
  fixtureRoots.push(root);
  const worktree = NodePath.join(root, "worktree");
  const outside = NodePath.join(root, "outside");
  NodeFS.mkdirSync(NodePath.join(worktree, "src"), { recursive: true });
  NodeFS.mkdirSync(outside);
  NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "outside needle\n");
  git(worktree, "init", "-q", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(worktree, "README.md"), "# Review\n");
  NodeFS.writeFileSync(NodePath.join(worktree, "src", "a.ts"), "export const a = 1;\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", "base commit");
  const base = git(worktree, "rev-parse", "HEAD");
  NodeFS.writeFileSync(
    NodePath.join(worktree, "src", "a.ts"),
    "export const a = 2;\n// needle here\n",
  );
  git(worktree, "commit", "-q", "-am", "head commit");
  const head = git(worktree, "rev-parse", "HEAD");
  NodeFS.symlinkSync(outside, NodePath.join(worktree, "escape"));
  NodeFS.symlinkSync(NodePath.join(worktree, "src"), NodePath.join(worktree, "inside"));
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const keyFile = NodePath.join(root, "claim.key");
  NodeFS.writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }));
  return { root, worktree, base, head, keyFile };
};

const reviewThread = (
  fixture: ReturnType<typeof makeFixture>,
  overrides: {
    readonly executionProfile?: "read_only" | "read_only_docs";
    readonly sealed?: boolean;
  } = {},
) =>
  ({
    id: threadId,
    deletedAt: null,
    delegationSealedAt:
      overrides.sealed === true ? DateTime.makeUnsafe("2026-01-01T00:00:00.000Z") : null,
    worktreePath: fixture.worktree,
    managedLaunch: {
      launchPath: "daemon",
      launchKind: "review",
      beadId,
      dispatchRequestId,
      review: {
        executionProfile: overrides.executionProfile ?? "read_only",
        handoffCommit: fixture.head,
        handoffRev: 3,
        reviewDepth: "deep",
        comparisonBaseSha: fixture.base,
        packetDigest: "sha256:packet",
        verdictDeadline: "2099-01-01T00:00:00.000Z",
      },
    },
  }) as unknown as OrchestrationV2AppThread;

const reviewScope = (
  profile: "read_only" | "read_only_docs",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "review-session",
  thread: {
    threadId,
    providerSessionId: "review-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
    reviewOnly: true,
  },
  client: undefined,
  capabilities: new Set(profile === "read_only_docs" ? ["review", "review-docs"] : ["review"]),
  issuedAt: 0,
});

const makeSupport = (fixture: ReturnType<typeof makeFixture>) => {
  let thread = reviewThread(fixture);
  const layer = Layer.mergeAll(
    Layer.succeed(ProjectionStoreV2, {
      findThread: () => Effect.succeed(thread),
    } as unknown as ProjectionStoreV2["Service"]),
    Layer.succeed(ServerConfig, {
      managedLaunchClaimKeyFile: fixture.keyFile,
      managedLaunchClaimKeyId: "review-test-kid",
    } as unknown as ServerConfig["Service"]),
    ReviewVerdictTokens.layer,
  );
  return {
    layer,
    setThread: (next: OrchestrationV2AppThread) => {
      thread = next;
    },
  };
};

interface ExecutorCall {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
}

const harness = Effect.fnUntraced(function* (fixture: ReturnType<typeof makeFixture>) {
  const support = makeSupport(fixture);
  const context = yield* Layer.build(support.layer);
  const tokens = Context.get(context, ReviewVerdictTokens.ReviewVerdictTokenStore);
  const toolkit = yield* ReviewToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ReviewHandlers.layer).pipe(
        Layer.provide(Layer.succeedContext(context)),
      ),
    ),
  );
  const calls: Array<ExecutorCall> = [];
  let exitCode = 0;
  const executor = (command: ExecutorCall) =>
    Effect.sync(() => {
      calls.push(command);
      return {
        exitCode,
        stdout: `accepted ${verdictToken}`,
        stderr: exitCode === 0 ? "" : `rejected token ${verdictToken}`,
      };
    });
  const call = <Name extends keyof typeof ReviewToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    profile: "read_only" | "read_only_docs" = "read_only",
    scope: McpInvocationContext.McpInvocationScope = reviewScope(profile),
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown>),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ReviewHandlers.ReviewVerdictExecutor, executor),
    );
  return {
    call,
    calls,
    tokens,
    setThread: support.setThread,
    setExitCode: (code: number) => {
      exitCode = code;
    },
  };
});

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const refused = (code: string) => ({ _tag: "OrchestratorMcpFailure", code });

it.effect("git diff, show, and log read the handoff and refuse option injection", () =>
  Effect.gen(function* () {
    const fixture = makeFixture();
    const { call } = yield* harness(fixture);

    const diff = yield* call("t3_review_git_diff", {});
    expect(diff).toMatchObject({ base: fixture.base, head: fixture.head, truncated: false });
    expect(diff.diff).toContain("+export const a = 2;");
    expect(yield* call("t3_review_git_diff", { statOnly: true })).toMatchObject({
      diff: expect.stringContaining("src/a.ts"),
    });
    expect(yield* call("t3_review_git_diff", { maxBytes: 10 })).toMatchObject({
      truncated: true,
    });

    const show = yield* call("t3_review_git_show", { path: "src/a.ts" });
    expect(show.output).toBe("export const a = 2;\n// needle here\n");
    expect((yield* call("t3_review_git_show", {})).output).toContain("head commit");

    const log = yield* call("t3_review_git_log", {});
    expect(log.commits).toEqual([
      expect.objectContaining({ sha: fixture.head, subject: "head commit" }),
    ]);

    for (const result of [
      yield* call("t3_review_git_diff", { base: "--output=/tmp/pwned" }),
      yield* call("t3_review_git_diff", { head: "HEAD\u0000" }),
      yield* call("t3_review_git_diff", { paths: ["--output=x"] }),
      yield* call("t3_review_git_show", { ref: "-p" }),
      yield* call("t3_review_git_show", { path: "../outside/secret.txt" }),
      yield* call("t3_review_git_log", { head: "--all" }),
    ]) {
      expect(result).toMatchObject(refused("invalid_request"));
    }
  }),
);

it.effect("file tools stay inside the worktree, out of .git, and off escaping symlinks", () =>
  Effect.gen(function* () {
    const fixture = makeFixture();
    const { call } = yield* harness(fixture);

    expect(yield* call("t3_review_read_file", { path: "src/a.ts", startLine: 2 })).toEqual({
      path: "src/a.ts",
      content: "// needle here\n",
      truncated: false,
    });
    expect(yield* call("t3_review_read_file", { path: "inside/a.ts" })).toMatchObject({
      path: "src/a.ts",
    });
    for (const path of [
      "../outside/secret.txt",
      "src/../../outside/secret.txt",
      NodePath.join(fixture.root, "outside", "secret.txt"),
      "escape/secret.txt",
      ".git/config",
      ".git/HEAD",
    ]) {
      expect(yield* call("t3_review_read_file", { path })).toMatchObject(
        refused("invalid_request"),
      );
    }

    const listed = yield* call("t3_review_list_files", {});
    expect(listed.entries).toEqual([
      { name: "inside", type: "symlink" },
      { name: "README.md", type: "file" },
      { name: "src", type: "directory" },
    ]);
    expect(yield* call("t3_review_list_files", { path: "escape" })).toMatchObject(
      refused("invalid_request"),
    );
    expect(yield* call("t3_review_list_files", { path: ".git" })).toMatchObject(
      refused("invalid_request"),
    );

    expect(yield* call("t3_review_search_files", { query: "needle" })).toEqual({
      matches: [{ path: "src/a.ts", line: 2, text: "// needle here" }],
      truncated: false,
    });
    expect(
      (yield* call("t3_review_search_files", { query: "const a = \\d", regex: true })).matches,
    ).toHaveLength(1);
    expect(yield* call("t3_review_search_files", { query: "x", path: "escape" })).toMatchObject(
      refused("invalid_request"),
    );
  }),
);

it.effect("openspec validation runs only under the docs profile", () =>
  Effect.gen(function* () {
    const fixture = makeFixture();
    const { call, setThread } = yield* harness(fixture);

    expect(yield* call("t3_review_openspec_validate", {})).toMatchObject(
      refused("capability_denied"),
    );
    // The docs capability without the docs profile on the thread is still refused.
    expect(yield* call("t3_review_openspec_validate", {}, "read_only_docs")).toMatchObject(
      refused("capability_denied"),
    );

    setThread(reviewThread(fixture, { executionProfile: "read_only_docs" }));
    expect(
      yield* call(
        "t3_review_openspec_validate",
        { args: ["--strict; rm -rf /"] },
        "read_only_docs",
      ),
    ).toMatchObject(refused("invalid_request"));
    const result = yield* call("t3_review_openspec_validate", {}, "read_only_docs");
    // Whether openspec is installed is the host's business; the profile admitted the run.
    expect(result.code).not.toBe("capability_denied");
  }),
);

it.effect("verdicts carry a signed credential and the token over stdin only, once", () =>
  Effect.gen(function* () {
    const fixture = makeFixture();
    const { call, calls, tokens, setThread, setExitCode } = yield* harness(fixture);
    const key = yield* Effect.promise(() =>
      Signing.loadHostClaimSigningKey(fixture.keyFile, "review-test-kid"),
    );

    expect(yield* call("t3_review_submit_pass", { summary: "Looks good" })).toMatchObject(
      refused("capability_denied"),
    );
    yield* tokens.store({ threadId, dispatchRequestId, verdictToken });

    expect(
      yield* call("t3_review_submit_rework", {
        summary: "Nits only",
        findings: [
          { severity: "p2", pathOrInvariant: "src/a.ts", evidence: "e", requestedCorrection: "c" },
        ],
      }),
    ).toMatchObject(refused("invalid_request"));

    setExitCode(1);
    const rejected = yield* call("t3_review_submit_pass", { summary: "Looks good" });
    expect(rejected).toMatchObject(refused("orchestration_error"));
    expect(JSON.stringify(rejected)).not.toContain(verdictToken);
    expect(yield* tokens.getByThread(threadId)).toBeDefined();

    setExitCode(0);
    const passed = yield* call("t3_review_submit_pass", { summary: "Looks good" });
    expect(passed).toEqual({
      accepted: true,
      verdict: "pass",
      beadId,
      handoffCommit: fixture.head,
      reviewDepth: "deep",
      output: "accepted [redacted]",
    });
    expect(yield* tokens.getByThread(threadId)).toBeUndefined();

    const sent = calls.at(-1)!;
    expect(sent.command).toBe("t3-fleet");
    expect(sent.args).toEqual(["lease", "review-pass", "--managed-verdict-stdin"]);
    expect(sent.args.join(" ")).not.toContain(verdictToken);
    const stdin = (yield* decodeJson(sent.stdin)) as Record<string, unknown> & {
      readonly verdictCredential: { readonly payload: object };
    };
    expect(stdin).toMatchObject({ verdictToken, verdict: "pass", summary: "Looks good" });
    expect(stdin.verdictCredential.payload).toMatchObject({
      environmentId,
      threadId,
      threadOrigin: "managed_review",
      dispatchRequestId,
      beadId,
      handoffCommit: fixture.head,
      handoffRev: 3,
      reviewDepth: "deep",
    });
    expect(
      Signing.verifyManagedLaunchEnvelope({
        envelope: stdin.verdictCredential,
        expectedKind: ManagedLaunchReviewVerdictCredentialKind,
        publicKeyBase64Url: key.publicKeyBase64Url,
        expectedKid: "review-test-kid",
      }),
    ).toBe(true);

    expect(yield* call("t3_review_submit_pass", { summary: "Again" })).toMatchObject(
      refused("capability_denied"),
    );

    yield* tokens.store({ threadId, dispatchRequestId, verdictToken });
    const rework = yield* call("t3_review_submit_rework", {
      summary: "Needs work",
      findings: [
        { severity: "p1", pathOrInvariant: "src/a.ts", evidence: "e", requestedCorrection: "c" },
        { severity: "p2", pathOrInvariant: "README.md", evidence: "e", requestedCorrection: "c" },
      ],
    });
    expect(rework).toMatchObject({ accepted: true, verdict: "rework", findingCount: 2 });
    expect(calls.at(-1)!.args).toEqual(["lease", "review-rework", "--managed-verdict-stdin"]);

    yield* tokens.store({ threadId, dispatchRequestId, verdictToken });
    setThread(reviewThread(fixture, { sealed: true }));
    expect(yield* call("t3_review_submit_pass", { summary: "Late" })).toMatchObject(
      refused("delegation_sealed"),
    );
    expect(yield* tokens.getByThread(threadId)).toBeDefined();
  }),
);

it.effect("review tools refuse callers that are not review threads", () =>
  Effect.gen(function* () {
    const fixture = makeFixture();
    const { call } = yield* harness(fixture);
    const ordinary: McpInvocationContext.McpInvocationScope = {
      ...reviewScope("read_only"),
      thread: { ...reviewScope("read_only").thread!, reviewOnly: false },
      capabilities: new Set(["orchestration", "worktree"]),
    };
    expect(yield* call("t3_review_git_diff", {}, "read_only", ordinary)).toMatchObject(
      refused("capability_denied"),
    );
  }),
);

const DecoyToolkit = Toolkit.make(
  Tool.make("delegate_task", { success: Schema.String, dependencies: [] }),
  Tool.make("t3_thread_read", { success: Schema.String, dependencies: [] }),
);
const decoyHandlers = McpToolAccess.toLayer(DecoyToolkit, {
  delegate_task: McpToolAccess.reads(() => Effect.succeed("delegated")),
  t3_thread_read: McpToolAccess.reads(() => Effect.succeed("read")),
});

it.effect("/mcp shows review credentials only the review toolkit, and no one else", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = makeFixture();
      const support = makeSupport(fixture);
      const descriptor = descriptorOf(environmentId, "Review MCP test");
      const registryContext = yield* Layer.build(
        McpSessionRegistry.layer.pipe(
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(environmentId),
              getDescriptor: Effect.succeed(descriptor),
            }),
          ),
          Layer.provide(PlatformNodeCrypto.layer),
        ),
      );
      const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
      const tokenOf = (issued: McpSessionRegistry.McpIssuedCredential) =>
        issued.config.authorizationHeader.slice("Bearer ".length);
      const reviewToken = tokenOf(
        yield* registry.issue({
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          reviewProfile: "read_only",
        }),
      );
      const backgroundToken = tokenOf(
        yield* registry.issue({
          threadId: ThreadId.make("background"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          reviewProfile: "background_read_only",
        }),
      );
      const ordinaryToken = tokenOf(
        yield* registry.issue({
          threadId: ThreadId.make("thread-ordinary"),
          providerInstanceId: ProviderInstanceId.make("codex"),
        }),
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(ReviewToolkit, ReviewHandlers.layer),
          McpHttpServer.toolkitRegistration(DecoyToolkit, decoyHandlers),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(support.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.succeedContext(registryContext)),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const rpc = (token: string, method: string, params: object) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          });
          const text = yield* response.text;
          const messages = text.startsWith("data:")
            ? text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
            : [JSON.parse(text) as { readonly id?: number }];
          return messages.find((message) => message.id === 2) as {
            readonly result?: {
              readonly tools?: ReadonlyArray<{ readonly name: string }>;
              readonly isError?: boolean;
              readonly structuredContent?: Record<string, unknown>;
            };
            readonly error?: { readonly message: string };
          };
        });
      const listed = (token: string) =>
        rpc(token, "tools/list", {}).pipe(
          Effect.map((body) => body.result?.tools?.map((tool) => tool.name).toSorted()),
        );
      const callTool = (token: string, name: string, args: object = {}) =>
        rpc(token, "tools/call", { name, arguments: args });

      expect(yield* listed(backgroundToken)).toEqual([
        "t3_review_list_files",
        "t3_review_read_file",
        "t3_review_search_files",
      ]);
      expect(yield* listed(reviewToken)).toEqual([
        "t3_review_git_diff",
        "t3_review_git_log",
        "t3_review_git_show",
        "t3_review_list_files",
        "t3_review_read_file",
        "t3_review_search_files",
        "t3_review_submit_pass",
        "t3_review_submit_rework",
      ]);
      const diff = yield* callTool(reviewToken, "t3_review_git_diff", { statOnly: true });
      expect(diff.result?.structuredContent).toMatchObject({ head: fixture.head });
      for (const [name, args] of [
        ["delegate_task", {}],
        ["t3_thread_read", {}],
        ["tool_search", { query: "thread" }],
      ] as const) {
        const body = yield* callTool(reviewToken, name, args);
        expect(body.error?.message).toContain("capability_denied");
      }
      // Their `EnabledWhen` hides these before any middleware or handler runs.
      for (const name of ["t3_review_openspec_validate", "tool_call"]) {
        expect((yield* callTool(reviewToken, name, { name: "delegate_task" })).error?.message).toBe(
          `Tool '${name}' not found`,
        );
      }

      const ordinaryList = yield* listed(ordinaryToken);
      expect(ordinaryList).toEqual(["delegate_task", "t3_thread_read"]);
      expect((yield* callTool(ordinaryToken, "delegate_task")).result?.isError).not.toBe(true);
      expect((yield* callTool(ordinaryToken, "t3_review_git_diff")).error).toBeDefined();
      expect(
        (yield* callTool(ordinaryToken, "tool_call", { name: "t3_review_git_diff" })).error
          ?.message,
      ).toContain("capability_denied");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
