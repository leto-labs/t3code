import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Ref from "effect/Ref";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ManagedLaunchCreation } from "../managedLaunch/threadStamp.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:review-session");
const captured = Ref.makeUnsafe<ReadonlyArray<CapturedTurn>>([]);
// Real credentials: a review session refuses to open unless its MCP scope is review-only.
const layerMcpSessionRegistry = McpSessionRegistry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(
        ServerEnvironment,
        ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:review-session")),
          getDescriptor: Effect.die("unused"),
        }),
      ),
      Layer.succeed(
        HttpServer.HttpServer,
        HttpServer.HttpServer.of({
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43124),
          serve: () => Effect.void,
        }),
      ),
      NodeCrypto.layer,
    ),
  ),
);
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "review-session" },
  ProviderAdapterRegistry.layerFromAdapters([
    {
      ...makeCapturingCodexAdapter(captured, { response: "Done.", modelSelection }),
      supportsReviewReadOnlyProfile: true,
    },
  ]),
  {
    databaseLayer: SqlitePersistence.layerMemory,
    runEffectWorker: false,
    mcpSessionRegistry: layerMcpSessionRegistry,
  },
);

it.effect("each managed review gets a dedicated session beside the shared instance session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const start = (threadId: ThreadId, fullAccess = false) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        title: threadId,
        modelSelection,
        runtimeMode: fullAccess ? "full-access" : "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "server",
        initialMessage: {
          messageId: MessageId.make(`${threadId}:message`),
          text: `Work on ${threadId}`,
          attachments: [],
        },
      });
    const normal = ThreadId.make("thread:review-session:normal");
    yield* start(normal);
    const reviews: ThreadId[] = [];
    for (const executionProfile of ["read_only", "worktree_full_access"] as const) {
      const review = ThreadId.make(`thread:review-session:${executionProfile}`);
      yield* start(review, executionProfile === "worktree_full_access").pipe(
        Effect.provideService(ManagedLaunchCreation, {
          threadId: review,
          stamp: {
            launchPath: "daemon",
            launchKind: "review",
            beadId: `bead-review-session-${executionProfile}`,
            dispatchRequestId: `dispatch-review-session-${executionProfile}`,
            projectId,
            review: {
              executionProfile,
              handoffCommit: "1".repeat(40),
              handoffRev: 1,
              reviewDepth: "light",
              comparisonBaseSha: "2".repeat(40),
              packetDigest: `sha256:${"0".repeat(64)}`,
              verdictDeadline: "2099-01-01T00:00:00Z",
            },
          },
        }),
      );
      reviews.push(review);
    }
    yield* worker.drain();

    assert.sameMembers(
      (yield* Ref.get(captured)).map((turn) => turn.threadId),
      [normal, ...reviews],
    );
    const sessionOf = Effect.fnUntraced(function* (threadId: ThreadId) {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(projection.providerThreads, 1);
      return projection.providerThreads[0]!.providerSessionId;
    });
    assert.equal(
      yield* sessionOf(normal),
      derive.providerSession({ providerInstanceId: instanceId }),
    );
    const sessions = yield* Effect.forEach([normal, ...reviews], sessionOf);
    assert.equal(new Set(sessions).size, sessions.length);
  }).pipe(Effect.provide(layerTest)),
);
