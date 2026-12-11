import {
  ManagedLaunchStartGrantKind,
  type EnvironmentId,
  type ManagedLaunchManualDigestRequest,
  type ProjectId,
} from "@t3tools/contracts";
import { ProviderAdapterV2 } from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import vectors from "../../../../packages/contracts/src/__fixtures__/managedLaunchV1Vectors.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import {
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { WorktreeSetupTracker } from "../project/WorktreeSetupTracker.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ManagedLaunch from "./ManagedLaunchService.ts";
import * as Signing from "./Signing.ts";
import * as StoreEpoch from "./StoreEpoch.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const manualAdmissionFixture = Effect.fn("manualAdmissionFixture")(function* (
  projectId: ProjectId,
  environmentId: EnvironmentId,
) {
  const ledger = vectors.testKeys.ledger;
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-manual-admission-" });
  const testConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const policyFile = path.join(config.baseDir, "launch-policy.json");
      yield* fs.writeFileString(
        policyFile,
        yield* encodeJson({
          keys: { [ledger.kid]: ledger.publicKeyBase64Url },
          projects: {
            [projectId]: {
              activeKeyIds: [ledger.kid],
              requireStartGrantForBeads: true,
            },
          },
        }),
      );
      return { ...config, managedLaunchPolicyFile: policyFile };
    }),
  ).pipe(Layer.provide(configLayer));
  const dependencies = Layer.mergeAll(
    Layer.mock(ProjectionStoreV2)({
      getThread: (threadId) => Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId })),
    }),
    Layer.mock(ThreadLaunchService)({ checkWorktreeBase: () => Effect.void }),
    Layer.mock(ThreadManagementService)({}),
    Layer.mock(ProjectService)({}),
    Layer.mock(WorktreeSetupTracker)({}),
    Layer.mock(ProviderRegistry)({}),
    Layer.mock(ProviderAdapterRegistryV2)({
      get: (instanceId) =>
        Effect.succeed({
          instanceId,
          supportsClaimProcessEnvironment: true,
        } as ProviderAdapterV2["Service"]),
    }),
    Layer.succeed(ServerEnvironmentIdentity, { getEnvironmentId: Effect.succeed(environmentId) }),
  );
  const runtime = yield* Layer.build(
    ManagedLaunch.layer.pipe(
      Layer.provideMerge(StoreEpoch.layer),
      Layer.provide(dependencies),
      Layer.provide(Sqlite.layerMemory),
      Layer.provideMerge(testConfig),
      Layer.provide(NodeServices.layer),
    ),
  );
  const { storeEpoch } = yield* StoreEpoch.StoreEpochService.pipe(
    Effect.flatMap((epochs) => epochs.reconcileOnStartup()),
    Effect.provide(runtime),
  );
  return {
    layer: Layer.succeedContext(runtime),
    sign: (
      input: Omit<
        ManagedLaunchManualDigestRequest,
        "projectId" | "environmentId" | "startDeadline"
      >,
    ) => {
      const startDeadline = "2099-01-01T00:00:00Z";
      return {
        startDeadline,
        startGrant: Signing.signManagedLaunchEnvelope({
          kind: ManagedLaunchStartGrantKind,
          kid: ledger.kid,
          privateKeySeed: Buffer.from(ledger.seedHex, "hex"),
          payload: {
            ledgerId: "test-ledger",
            projectId,
            environmentId,
            storeEpoch,
            launchPath: "manual",
            beadId: input.beadId,
            dispatchRequestId: input.dispatchRequestId,
            startDeadline,
            issuedAt: "2000-01-01T00:00:00Z",
            payloadDigest: Signing.computeManualPayloadDigest({
              ...input,
              projectId,
              environmentId,
              startDeadline,
            }),
          },
        }),
      };
    },
  };
});
