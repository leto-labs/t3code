import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { makeForkMigrationLoader, runMigrations } from "../Migrations.ts";
import { FORK_MIGRATION_TABLE } from "../migrationLedgers.ts";

const run = Migrator.make({});

it.effect("adds a nullable delegation seal and a partial index exactly once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 135 });
    yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(3) });
    yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(4) });
    yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(4) });

    const table = yield* sql<{ name: string; type: string; notnull: number }>`
      PRAGMA table_info(orchestration_v2_projection_threads)
    `;
    const column = table.filter(({ name }) => name === "delegation_sealed_at");
    assert.deepEqual(
      column.map(({ type, notnull }) => [type, notnull]),
      [["TEXT", 0]],
    );
    const indexes = yield* sql<{ name: string; partial: number }>`
      PRAGMA index_list(orchestration_v2_projection_threads)
    `;
    const index = "idx_orchestration_v2_projection_threads_delegation_sealed_at";
    assert.equal(indexes.find(({ name }) => name === index)?.partial, 1);
    const plan = yield* sql<{ detail: string }>`
      EXPLAIN QUERY PLAN SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE delegation_sealed_at = ${"2026-01-01T00:00:00.000Z"}
    `;
    assert.isTrue(plan.some(({ detail }) => detail.includes(`SEARCH`) && detail.includes(index)));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
