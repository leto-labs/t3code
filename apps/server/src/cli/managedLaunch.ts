import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as StoreEpoch from "../managedLaunch/StoreEpoch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";

const encodeOutput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const rotateEpochCommand = Command.make("rotate-epoch", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Rotate the managed launch store epoch while the server is offline."),
  Command.withHandler(
    Effect.fn("cli.managedLaunch.rotateEpoch")(function* (flags) {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
      if (config.managedLaunchStoreEpochFile === undefined) {
        yield* Console.error("Warning: T3_STORE_EPOCH_FILE is unset.");
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* holdServerOwnershipLock(config.serverRuntimeStatePath);
          const output = yield* Effect.gen(function* () {
            const epoch = yield* StoreEpoch.StoreEpochService;
            const previous = yield* epoch.reconcileOnStartup();
            const rotated = yield* epoch.rotateEpoch();
            return {
              previousStoreEpoch: previous.storeEpoch,
              storeEpoch: rotated.storeEpoch,
              highWaterEventSeq: rotated.maxEventSequence,
              highWaterLaunchSeq: rotated.highWaterLaunchSeq,
              rotatedAt: rotated.rotatedAt,
            };
          }).pipe(
            Effect.provide(
              StoreEpoch.layer.pipe(
                Layer.provide(
                  Layer.merge(
                    SqlitePersistence.layerConfig,
                    ServerEnvironment.layerIdentity.pipe(Layer.provide(ServerSecretStore.layer)),
                  ),
                ),
                Layer.provide(ServerConfig.layer(config)),
                Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
              ),
            ),
          );
          yield* Console.log(yield* encodeOutput(output));
        }),
      );
    }),
  ),
);

export const managedLaunchCommand = Command.make("managed-launch").pipe(
  Command.withDescription("Manage the local managed launch store."),
  Command.withSubcommands([rotateEpochCommand]),
);
