import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { forkMigrationManifest } from "./migrationBuild.ts";
import { FORK_MIGRATION_TABLE, readMigrationLedgers } from "./migrationLedgers.ts";
import {
  BUILD_MIGRATION_HEAD,
  hasPendingMigrations,
  makeForkMigrationLoader,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const upstreamMigrations = migrationManifest.map(([id, name]) => ["upstream", id, name] as const);
const forkMigrations = forkMigrationManifest.map(([id, name]) => ["fork", id, name] as const);
const database = NodeSqliteClient.layer({ filename: ":memory:" });
const run = Migrator.make({});

const seedCombinedLedger = Effect.fnUntraced(function* (upstreamHead: 133 | 135, forkHead: number) {
  yield* runMigrations({ toMigrationInclusive: upstreamHead });
  yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(forkHead) });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO effect_sql_migrations (migration_id, created_at, name)
    SELECT migration_id + ${upstreamHead}, '2026-12-01 00:00:0' || migration_id, name
    FROM fork_sql_migrations
  `;
  yield* sql`DROP TABLE fork_sql_migrations`;
});

const assertCurrent = Effect.fnUntraced(function* () {
  const { upstream, fork } = yield* readMigrationLedgers();
  assert.deepStrictEqual(
    upstream.map(({ id, name }) => [id, name] as const),
    migrationManifest,
  );
  assert.deepStrictEqual(
    fork.map(({ id, name }) => [id, name] as const),
    [...forkMigrationManifest],
  );
  assert.isFalse(yield* hasPendingMigrations());
  const warnings: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  assert.deepStrictEqual(
    yield* runMigrations().pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    ),
    [],
  );
  assert.deepStrictEqual(warnings, []);
});

const assertTransferTimestamps = Effect.fnUntraced(function* (forkHead: number) {
  const sql = yield* SqlClient.SqlClient;
  assert.deepStrictEqual(
    yield* sql`
      SELECT migration_id, created_at FROM fork_sql_migrations
      WHERE migration_id <= ${forkHead} ORDER BY migration_id
    `,
    forkMigrations.slice(0, forkHead).map(([, migration_id]) => ({
      migration_id,
      created_at: `2026-12-01 00:00:0${migration_id}`,
    })),
  );
});

describe("fork migration ledger", () => {
  it.effect("runs both ledgers on a fresh database", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* runMigrations(), [...upstreamMigrations, ...forkMigrations]);
      yield* assertCurrent();
    }).pipe(Effect.provide(database)),
  );

  it.effect("adds fork migrations to a stock v0.1.17 database", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
      yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(0) });
      assert.deepStrictEqual((yield* readMigrationLedgers()).fork, []);
      assert.deepStrictEqual(yield* runMigrations(), forkMigrations);
      yield* assertCurrent();
    }).pipe(Effect.provide(database)),
  );

  it.effect.each(
    [1, 2, 3, 4, 5].flatMap((forkHead) =>
      [false, true].map((hasGateScript) => ({ forkHead, hasGateScript })),
    ),
  )(
    "upgrades legacy fork prefix $forkHead with gate_script present: $hasGateScript",
    ({ forkHead, hasGateScript }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedCombinedLedger(133, forkHead);
        if (hasGateScript) yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_script TEXT`;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json,
          origin, client_tag
        ) VALUES (
          'fork-message', 'fork-thread', 'user', 0, '2026-12-01', '2026-12-01',
          ${JSON.stringify({ text: String.raw`See [v1\.2 \#3](https://example.test/release)` })},
          'mcp_send', 'fork-tag'
        )
      `;
        if (forkHead >= 3) {
          yield* sql`
          INSERT INTO orchestration_v2_projection_nodes
            (node_id, thread_id, root_node_id, kind, status, payload_json, bead_id, dispatch_request_id)
          VALUES ('fork-node', 'fork-thread', 'fork-node', 'delegated_task', 'completed', '{}',
            'fork-bead', 'fork-dispatch')
        `;
        }
        if (forkHead >= 4) {
          yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json, delegation_sealed_at
          ) VALUES (
            'fork-thread', 'fork-project', 'Legacy thread', 'codex', 'full-access', 'default',
            '2026-12-01', '2026-12-01', '{}', '2026-12-02'
          )
        `;
        }
        if (forkHead === 5) {
          yield* sql`
          INSERT INTO managed_launch_store_state (id, store_epoch, launch_seq, rotated_at)
          VALUES (1, 'legacy-epoch', 3, '2026-12-01')
        `;
        }

        assert.isTrue(yield* hasPendingMigrations());
        const steps: string[] = [];
        const logger = Logger.map(Logger.formatStructured, ({ message, annotations }) => {
          if (String(message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
            steps.push(String(annotations.migration));
          }
        });
        const expected = [...upstreamMigrations.slice(133), ...forkMigrations.slice(forkHead)];
        assert.deepStrictEqual(
          yield* runMigrations().pipe(
            Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          ),
          expected,
        );
        assert.deepStrictEqual(
          steps,
          expected.map(([ledger, id, name]) => `${ledger}:${id}_${name}`),
        );
        assert.deepStrictEqual(
          yield* sql`SELECT search_text, origin, client_tag FROM orchestration_v2_projection_messages`,
          [{ search_text: "See v1.2 #3", origin: "mcp_send", client_tag: "fork-tag" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM pragma_table_info('scheduled_tasks') WHERE name = 'gate_script'`,
          [{ name: "gate_script" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT bead_id, dispatch_request_id FROM orchestration_v2_projection_nodes`,
          forkHead >= 3 ? [{ bead_id: "fork-bead", dispatch_request_id: "fork-dispatch" }] : [],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT delegation_sealed_at FROM orchestration_v2_projection_threads`,
          forkHead >= 4 ? [{ delegation_sealed_at: "2026-12-02" }] : [],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT store_epoch, launch_seq FROM managed_launch_store_state`,
          forkHead === 5 ? [{ store_epoch: "legacy-epoch", launch_seq: 3 }] : [],
        );
        yield* assertTransferTimestamps(forkHead);
        yield* assertCurrent();
      }).pipe(Effect.provide(database)),
  );

  it.effect.each([2, 5])("transfers a combined v0.1.16 prefix of %s without replay", (forkHead) =>
    Effect.gen(function* () {
      yield* seedCombinedLedger(135, forkHead);
      if (forkHead === 2) {
        yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(0) });
      }
      assert.isTrue(yield* hasPendingMigrations());
      const messages: string[] = [];
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ message, logLevel }) => {
        messages.push(String(message));
        if (logLevel === "Warn") warnings.push(message);
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        ),
        [...upstreamMigrations.slice(135), ...forkMigrations.slice(forkHead)],
      );
      assert.include(messages, DATABASE_MIGRATIONS_STARTED_MESSAGE);
      assert.include(messages, DATABASE_MIGRATIONS_FINISHED_MESSAGE);
      assert.deepStrictEqual(warnings, []);
      yield* assertTransferTimestamps(forkHead);
      yield* assertCurrent();
    }).pipe(Effect.provide(database)),
  );

  it.effect("resumes upstream and fork work after a failure following transfer", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedCombinedLedger(133, 3);
      yield* sql`
        CREATE TRIGGER interrupt_upstream BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.migration_id = 134 BEGIN SELECT RAISE(FAIL, 'interrupted'); END
      `;
      const error = yield* Effect.flip(runMigrations());
      assert.match(
        error.message,
        /upstream:134_RefreshLinkLabelSearchText|Migration "134_RefreshLinkLabelSearchText" failed/,
      );
      const { upstream, fork } = yield* readMigrationLedgers();
      assert.strictEqual(upstream.at(-1)?.id, 133);
      assert.deepStrictEqual(
        fork.map(({ id, name }) => [id, name] as const),
        forkMigrationManifest.slice(0, 3),
      );
      yield* assertTransferTimestamps(3);
      assert.isTrue(yield* hasPendingMigrations());

      yield* sql`DROP TRIGGER interrupt_upstream`;
      assert.deepStrictEqual(yield* runMigrations(), [
        ...upstreamMigrations.slice(133),
        ...forkMigrations.slice(3),
      ]);
      yield* assertCurrent();
    }).pipe(Effect.provide(database)),
  );

  it.effect("rolls back the entire transfer on a ledger write failure", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedCombinedLedger(133, 3);
      const before = yield* readMigrationLedgers();
      yield* sql`
        CREATE TRIGGER interrupt_transfer BEFORE DELETE ON effect_sql_migrations
        WHEN OLD.migration_id = 135 BEGIN SELECT RAISE(FAIL, 'interrupted'); END
      `;
      const result = yield* Effect.result(runMigrations());
      assert.strictEqual(result._tag, "Failure");
      assert.deepStrictEqual(yield* readMigrationLedgers(), before);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_schema WHERE name = 'fork_sql_migrations'`,
        [],
      );
    }).pipe(Effect.provide(database)),
  );

  it.effect("rejects conflicting old and split fork records", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedCombinedLedger(133, 2);
      yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(0) });
      yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (1, 'MessageAndRunOrigins')`;
      const before = yield* readMigrationLedgers();
      assert.match(
        (yield* Effect.flip(runMigrations())).message,
        /Conflicting v0.1.15 fork migration history/,
      );
      assert.deepStrictEqual(yield* readMigrationLedgers(), before);
    }).pipe(Effect.provide(database)),
  );

  it.effect.each([
    { id: 135, name: "Unexpected" },
    { id: 136, name: "DelegatedBeadProjection" },
    { id: 138, name: "ManagedLaunch" },
    { id: 140, name: "Unexpected" },
  ])("rejects unexpected migration $id ($name) after the legacy fork marker", ({ id, name }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedCombinedLedger(133, 1);
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      const before = yield* readMigrationLedgers();
      const error = yield* Effect.flip(hasPendingMigrations());
      assert.instanceOf(error, Migrator.MigrationError);
      assert.match(error.message, /Unexpected v0.1.15 fork migration history/);
      assert.strictEqual((yield* Effect.flip(runMigrations())).message, error.message);
      assert.deepStrictEqual(yield* readMigrationLedgers(), before);
    }).pipe(Effect.provide(database)),
  );
});
