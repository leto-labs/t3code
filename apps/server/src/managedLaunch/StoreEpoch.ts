// oxlint-disable effecttsgo/node-builtin-import -- The sidecar writer syncs both the file and its parent directory using Node file handles.
import {
  ManagedLaunchRotateEpochResponse,
  ManagedLaunchUtcTimestamp,
} from "@t3tools/contracts/managedLaunch";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ServerConfig } from "../config.ts";

const counter = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const sidecarSchema = Schema.Struct({
  environmentId: Schema.String,
  storeEpoch: Schema.String.check(
    Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  ),
  highWaterEventSeq: counter,
  highWaterLaunchSeq: counter,
  updatedAt: ManagedLaunchUtcTimestamp,
});
type Sidecar = typeof sidecarSchema.Type;
const isCounter = Schema.is(counter);
type Snapshot = Omit<typeof ManagedLaunchRotateEpochResponse.Type, "previousStoreEpoch">;

export class StoreEpochError extends Schema.TaggedError<StoreEpochError>()("StoreEpochError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Managed launch store epoch could not ${this.operation}.`;
  }
}

type StoreEffect<A> = Effect.Effect<A, SqlError.SqlError | StoreEpochError>;

export class StoreEpochService extends Context.Service<
  StoreEpochService,
  {
    readonly reconcileOnStartup: () => StoreEffect<Snapshot>;
    readonly getSnapshot: () => StoreEffect<Snapshot>;
    readonly advanceLaunchWatermark: (
      nextLaunchSeq: number,
      nextEventSeq?: number,
    ) => StoreEffect<Snapshot>;
    readonly rotateEpoch: () => StoreEffect<Snapshot>;
  }
>()("t3/managedLaunch/StoreEpoch/StoreEpochService") {}

async function readSidecarJson(path: string, environmentId: string): Promise<unknown> {
  let text: string;
  try {
    text = await NodeFSP.readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    typeof json === "object" &&
    json !== null &&
    "environmentId" in json &&
    json.environmentId !== environmentId
  ) {
    throw new Error("Sidecar belongs to another environment.");
  }
  // An existing but invalid file still needs to be distinguished from an absent path.
  return json;
}

const decodeSidecarOption = Schema.decodeUnknownOption(sidecarSchema);

async function writeSidecar(
  path: string,
  sidecar: Sidecar,
  platform: NodeJS.Platform,
): Promise<void> {
  const temp = `${path}.${NodeCrypto.randomUUID()}.tmp`;
  const file = await NodeFSP.open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(sidecar) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    if ((await readSidecarJson(path, sidecar.environmentId)) === undefined) {
      // Only one environment can claim a new path, even if both start concurrently.
      await NodeFSP.link(temp, path);
    } else {
      await NodeFSP.rename(temp, path);
    }
    if (platform !== "win32") {
      const directory = await NodeFSP.open(NodePath.dirname(path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } finally {
    await NodeFSP.rm(temp, { force: true });
  }
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { managedLaunchStoreEpochFile: path } = yield* ServerConfig;
  const platform = yield* HostProcess.Platform;
  const identity = yield* ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;

  const readSnapshot = Effect.fn("StoreEpochService.readSnapshot")(function* () {
    const [snapshot] = yield* sql<Snapshot>`
      SELECT store_epoch AS storeEpoch,
        launch_seq AS highWaterLaunchSeq,
        rotated_at AS rotatedAt,
        (SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events) AS maxEventSequence
      FROM managed_launch_store_state WHERE id = 1
    `;
    return snapshot;
  });

  const requireSnapshot = Effect.fn("StoreEpochService.getSnapshot")(function* () {
    const snapshot = yield* readSnapshot();
    if (snapshot === undefined) {
      return yield* new StoreEpochError({
        operation: "read the SQLite state",
        cause: "Uninitialized",
      });
    }
    return snapshot;
  });

  const persistSidecar = Effect.fn("StoreEpochService.persistSidecar")(function* (
    snapshot: Snapshot,
    updatedAt: string,
    eventWatermark = snapshot.maxEventSequence,
    launchWatermark = snapshot.highWaterLaunchSeq,
  ) {
    if (path === undefined) return;
    yield* Effect.tryPromise({
      try: () =>
        writeSidecar(
          path,
          {
            environmentId,
            storeEpoch: snapshot.storeEpoch,
            highWaterEventSeq: eventWatermark,
            highWaterLaunchSeq: launchWatermark,
            updatedAt,
          },
          platform,
        ),
      catch: (cause) => new StoreEpochError({ operation: "persist the sidecar", cause }),
    }).pipe(Effect.uninterruptible);
  });

  const loadSidecar = Effect.fn("StoreEpochService.loadSidecar")(function* () {
    return path === undefined
      ? undefined
      : yield* Effect.tryPromise({
          try: async () =>
            Option.getOrUndefined(decodeSidecarOption(await readSidecarJson(path, environmentId))),
          catch: (cause) => new StoreEpochError({ operation: "read the sidecar", cause }),
        });
  });

  const reconcileOnStartup = Effect.fn("StoreEpochService.reconcileOnStartup")(function* () {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* readSnapshot();
        const saved = yield* loadSidecar();
        const now = DateTime.formatIso(yield* DateTime.now);
        const shouldRotate =
          current === undefined ||
          (path !== undefined &&
            (saved === undefined ||
              saved.storeEpoch !== current.storeEpoch ||
              saved.highWaterEventSeq > current.maxEventSequence ||
              saved.highWaterLaunchSeq > current.highWaterLaunchSeq));
        if (shouldRotate) {
          yield* sql`
          INSERT INTO managed_launch_store_state (id, store_epoch, rotated_at)
          VALUES (1, ${NodeCrypto.randomUUID()}, ${now})
          ON CONFLICT (id) DO UPDATE SET store_epoch = excluded.store_epoch,
            rotated_at = excluded.rotated_at
        `;
        }
        const snapshot = yield* requireSnapshot();
        yield* persistSidecar(snapshot, now);
        return snapshot;
      }),
    );
  });

  const advanceLaunchWatermark = Effect.fn("StoreEpochService.advanceLaunchWatermark")(function* (
    nextLaunchSeq: number,
    nextEventSeq?: number,
  ) {
    if (!isCounter(nextLaunchSeq) || (nextEventSeq !== undefined && !isCounter(nextEventSeq))) {
      return yield* new StoreEpochError({
        operation: "advance the watermark",
        cause: "Invalid sequence",
      });
    }
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        UPDATE managed_launch_store_state SET launch_seq = MAX(launch_seq, ${nextLaunchSeq})
        WHERE id = 1
      `;
        const snapshot = yield* requireSnapshot();
        const now = DateTime.formatIso(yield* DateTime.now);
        // Persist before commit so a crash cannot leave a committed launch ahead of its sidecar.
        const saved = yield* loadSidecar();
        if (path !== undefined && saved?.storeEpoch !== snapshot.storeEpoch) {
          return yield* new StoreEpochError({
            operation: "advance the watermark",
            cause: "Sidecar epoch changed",
          });
        }
        yield* persistSidecar(
          snapshot,
          now,
          Math.max(snapshot.maxEventSequence, nextEventSeq ?? 0, saved?.highWaterEventSeq ?? 0),
          Math.max(snapshot.highWaterLaunchSeq, saved?.highWaterLaunchSeq ?? 0),
        );
        return snapshot;
      }),
    );
  });

  const rotateEpoch = Effect.fn("StoreEpochService.rotateEpoch")(function* () {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
        UPDATE managed_launch_store_state
        SET store_epoch = ${NodeCrypto.randomUUID()}, launch_seq = launch_seq + 1, rotated_at = ${now}
        WHERE id = 1
      `;
        const snapshot = yield* requireSnapshot();
        yield* persistSidecar(snapshot, now);
        return snapshot;
      }),
    );
  });

  return StoreEpochService.of({
    reconcileOnStartup,
    getSnapshot: requireSnapshot,
    advanceLaunchWatermark,
    rotateEpoch,
  });
});

export const layer = Layer.effect(StoreEpochService, make);
