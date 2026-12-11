import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Net from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import { deriveServerPaths } from "../config.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import { managedLaunchCommand } from "./managedLaunch.ts";

const output = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      previousStoreEpoch: Schema.String,
      storeEpoch: Schema.String,
      highWaterLaunchSeq: Schema.Number,
      highWaterEventSeq: Schema.Number,
      rotatedAt: Schema.String,
    }),
  ),
);
const sidecar = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ storeEpoch: Schema.String })),
);

it.effect("rotates the offline store and refuses to rotate under a live ownership lock", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "managed-launch-cli-" });
    const sidecarPath = path.join(baseDir, "epoch.json");
    const { serverRuntimeStatePath } = yield* deriveServerPaths(baseDir, undefined);
    const rotate = Command.runWith(managedLaunchCommand, { version: "0.0.0" })([
      "rotate-epoch",
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3_STORE_EPOCH_FILE: sidecarPath } })),
      ),
    );
    yield* rotate;
    const first = yield* output((yield* TestConsole.logLines).at(-1));

    const locked = yield* Effect.scoped(
      holdServerOwnershipLock(serverRuntimeStatePath).pipe(Effect.andThen(Effect.flip(rotate))),
    );
    assert.propertyVal(locked, "_tag", "ServerAlreadyRunningError");
    assert.equal((yield* TestConsole.logLines).length, 1);

    yield* rotate;
    const second = yield* output((yield* TestConsole.logLines).at(-1));
    const saved = yield* sidecar(yield* fs.readFileString(sidecarPath));
    assert.equal(second.previousStoreEpoch, first.storeEpoch);
    assert.notEqual(second.storeEpoch, first.storeEpoch);
    assert.equal(second.highWaterLaunchSeq, first.highWaterLaunchSeq + 1);
    assert.equal(second.highWaterEventSeq, first.highWaterEventSeq);
    assert.equal(saved.storeEpoch, second.storeEpoch);
    yield* Command.runWith(managedLaunchCommand, { version: "0.0.0" })([
      "rotate-epoch",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
    assert.equal((yield* TestConsole.errorLines).at(-1), "Warning: T3_STORE_EPOCH_FILE is unset.");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Net.layer, TestConsole.layer),
    ),
  ),
);
