import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ManagedLaunchStartGrantKind,
  type ManagedLaunchManualDigestRequest,
} from "@t3tools/contracts/managedLaunch";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import vectors from "../../../../packages/contracts/src/__fixtures__/managedLaunchV1Vectors.json" with { type: "json" };
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedLaunch from "./ManagedLaunchService.ts";
import * as Signing from "./Signing.ts";
import * as StoreEpoch from "./StoreEpoch.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const manualAdmissionFixture = Effect.fn("manualAdmissionFixture")(function* (
  projectId: ProjectId,
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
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
  const database = Sqlite.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const adapter = {
    ...McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      model: "test-model",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns: [],
    }),
    supportsClaimProcessEnvironment: true,
  } as const;
  const dependencies = McpToolkitSupport.makeMcpTestBaseLayer({
    name: "manual-admission",
    databaseLayer: database,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
  });
  const runtime = yield* Layer.build(
    ManagedLaunch.layer.pipe(
      Layer.provideMerge(StoreEpoch.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provideMerge(testConfig),
      Layer.provide(dependencies),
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
