// oxlint-disable effecttsgo/node-builtin-import -- Manipulate real sidecar files independently of the service.
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { layerIdentity } from "../environment/ServerEnvironment.ts";
import { ServerConfig } from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as StoreEpoch from "./StoreEpoch.ts";

function testStore<A, E, R>(
  test: (path: string) => Effect.Effect<A, E, R>,
  configureSidecar = true,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "managed-launch-"))),
        (path) => Effect.promise(() => NodeFSP.rm(path, { force: true, recursive: true })),
      );
      const path = NodePath.join(directory, "epoch.json");
      const config = Layer.effect(
        ServerConfig,
        Effect.map(ServerConfig, (config) => ({
          ...config,
          managedLaunchStoreEpochFile: configureSidecar ? path : undefined,
        })),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(directory, directory)),
        Layer.provide(NodeServices.layer),
      );
      const dependencies = Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), config);
      return yield* Effect.gen(function* () {
        yield* runMigrations();
        return yield* test(path);
      }).pipe(
        Effect.provide(
          StoreEpoch.layer.pipe(
            Layer.provide(layerIdentity),
            Layer.provideMerge(dependencies),
            Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }),
  );
}

const readSidecar = (path: string) =>
  Effect.promise(async () => JSON.parse(await NodeFSP.readFile(path, "utf8")) as unknown);

it.effect("seeds SQLite and leaves the sidecar disabled when no path is configured", () =>
  testStore(
    (path) =>
      Effect.gen(function* () {
        const store = yield* StoreEpoch.StoreEpochService;
        const initial = yield* store.reconcileOnStartup();
        assert.match(initial.storeEpoch, /^[a-f0-9-]{36}$/);
        assert.deepEqual(yield* store.getSnapshot(), initial);
        assert.deepEqual(yield* store.reconcileOnStartup(), initial);
        const file = yield* Effect.promise(() =>
          NodeFSP.readFile(path).catch((error: NodeJS.ErrnoException) => error.code),
        );
        assert.equal(file, "ENOENT");
      }),
    false,
  ),
);

it.effect("retains the epoch on restart when SQLite matches or has advanced", () =>
  testStore((path) =>
    Effect.gen(function* () {
      const store = yield* StoreEpoch.StoreEpochService;
      const sql = yield* SqlClient.SqlClient;
      const initial = yield* store.reconcileOnStartup();
      assert.deepEqual(yield* store.reconcileOnStartup(), initial);
      yield* sql`UPDATE managed_launch_store_state SET launch_seq = 7 WHERE id = 1`;
      const restarted = yield* store.reconcileOnStartup();
      assert.equal(restarted.storeEpoch, initial.storeEpoch);
      assert.equal(restarted.highWaterLaunchSeq, 7);
      assert.deepInclude(yield* readSidecar(path), {
        storeEpoch: initial.storeEpoch,
        highWaterLaunchSeq: 7,
      });
    }),
  ),
);

it.effect("replaces missing, corrupt and mismatched sidecars on an existing store", () =>
  testStore((path) =>
    Effect.gen(function* () {
      const store = yield* StoreEpoch.StoreEpochService;
      let previous = yield* store.reconcileOnStartup();
      for (const replace of [
        () => NodeFSP.rm(path),
        () => NodeFSP.writeFile(path, "{"),
        () =>
          NodeFSP.writeFile(
            path,
            JSON.stringify({
              storeEpoch: "00000000-0000-4000-8000-000000000001",
              highWaterEventSeq: 0,
              highWaterLaunchSeq: 0,
              updatedAt: previous.rotatedAt,
            }),
          ),
      ]) {
        yield* Effect.promise(replace);
        const restarted = yield* store.reconcileOnStartup();
        assert.notEqual(restarted.storeEpoch, previous.storeEpoch);
        assert.deepInclude(yield* readSidecar(path), { storeEpoch: restarted.storeEpoch });
        previous = restarted;
      }
    }),
  ),
);

it.effect(
  "detects an event rollback even after a later watermark call omits the event sequence",
  () =>
    testStore((path) =>
      Effect.gen(function* () {
        const store = yield* StoreEpoch.StoreEpochService;
        const sql = yield* SqlClient.SqlClient;
        const initial = yield* store.reconcileOnStartup();
        yield* sql`
      INSERT INTO orchestration_events (
        sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json
      ) VALUES (9, 'example-event', 'thread', 'example-thread', 1, 'example-event',
        ${initial.rotatedAt}, 'system', '{}', '{}')
    `;
        yield* store.advanceLaunchWatermark(1, 9);
        yield* sql`DELETE FROM orchestration_events WHERE sequence = 9`;
        yield* store.advanceLaunchWatermark(2);
        assert.deepInclude(yield* readSidecar(path), {
          highWaterEventSeq: 9,
          highWaterLaunchSeq: 2,
        });
        const restarted = yield* store.reconcileOnStartup();
        assert.notEqual(restarted.storeEpoch, initial.storeEpoch);
        assert.equal(restarted.maxEventSequence, 0);
      }),
    ),
);

it.effect("detects a pre-thread tombstone rollback without an event sequence change", () =>
  testStore((path) =>
    Effect.gen(function* () {
      const store = yield* StoreEpoch.StoreEpochService;
      const sql = yield* SqlClient.SqlClient;
      const initial = yield* store.reconcileOnStartup();
      yield* store.advanceLaunchWatermark(9);
      yield* sql`UPDATE managed_launch_store_state SET launch_seq = 0 WHERE id = 1`;
      const restarted = yield* store.reconcileOnStartup();
      assert.notEqual(restarted.storeEpoch, initial.storeEpoch);
      assert.equal(restarted.maxEventSequence, initial.maxEventSequence);
      assert.deepInclude(yield* readSidecar(path), {
        storeEpoch: restarted.storeEpoch,
        highWaterLaunchSeq: 0,
      });
    }),
  ),
);

it.effect("initializes a fresh database beside an existing sidecar and rotates explicitly", () =>
  testStore((path) =>
    Effect.gen(function* () {
      const store = yield* StoreEpoch.StoreEpochService;
      const sql = yield* SqlClient.SqlClient;
      const initial = yield* store.reconcileOnStartup();
      yield* sql`DELETE FROM managed_launch_store_state`;
      const fresh = yield* store.reconcileOnStartup();
      assert.notEqual(fresh.storeEpoch, initial.storeEpoch);
      yield* sql`
      INSERT INTO managed_launch_requests (
        dispatch_request_id, launch_path, project_id, bead_id, state, request_digest,
        payload_json, store_epoch, launch_seq, created_at, updated_at
      ) VALUES ('dispatch:example', 'daemon', 'example-project', 'bead-1', 'refused',
        'example-digest', '{}', ${fresh.storeEpoch}, 1, ${fresh.rotatedAt}, ${fresh.rotatedAt})
    `;
      yield* Effect.all([store.advanceLaunchWatermark(1), store.advanceLaunchWatermark(0)], {
        concurrency: "unbounded",
      });
      const rotated = yield* store.rotateEpoch();
      assert.equal(rotated.highWaterLaunchSeq, 2);
      assert.notEqual(rotated.storeEpoch, fresh.storeEpoch);
      assert.deepEqual(yield* sql`SELECT store_epoch AS epoch FROM managed_launch_requests`, [
        { epoch: fresh.storeEpoch },
      ]);
      assert.deepInclude(yield* readSidecar(path), {
        storeEpoch: rotated.storeEpoch,
        highWaterLaunchSeq: 2,
      });
      assert.deepEqual(yield* store.reconcileOnStartup(), rotated);
    }),
  ),
);

it.effect(
  "rejects a foreign sidecar on startup and during epoch rotation without changing it",
  () =>
    testStore((path) =>
      Effect.gen(function* () {
        const store = yield* StoreEpoch.StoreEpochService;
        const initial = yield* store.reconcileOnStartup();
        const { environmentIdPath } = yield* ServerConfig;
        const identity = yield* Effect.promise(() => NodeFSP.readFile(environmentIdPath, "utf8"));
        assert.deepInclude(yield* readSidecar(path), { environmentId: identity.trim() });
        const foreign = JSON.stringify({
          environmentId: "foreign-environment",
          storeEpoch: initial.storeEpoch,
          highWaterEventSeq: 0,
          highWaterLaunchSeq: 0,
          updatedAt: initial.rotatedAt,
        });
        yield* Effect.promise(() => NodeFSP.writeFile(path, foreign));
        assert.equal((yield* Effect.flip(store.reconcileOnStartup()))._tag, "StoreEpochError");
        assert.equal((yield* Effect.flip(store.rotateEpoch()))._tag, "StoreEpochError");
        assert.equal((yield* Effect.flip(store.advanceLaunchWatermark(1)))._tag, "StoreEpochError");
        assert.equal(yield* Effect.promise(() => NodeFSP.readFile(path, "utf8")), foreign);
        assert.deepEqual(yield* store.getSnapshot(), initial);
      }),
    ),
);
