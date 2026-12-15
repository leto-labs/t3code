import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { makeForkMigrationLoader, runMigrations } from "../Migrations.ts";
import { FORK_MIGRATION_TABLE } from "../migrationLedgers.ts";

const run = Migrator.make({});

it.effect("adds partial delegation indexes and preserves thread/run lookups", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 135 });
    yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(2) });
    yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(3) });

    const table = yield* sql<{ name: string; type: string; notnull: number }>`
      PRAGMA table_info(orchestration_v2_projection_nodes)
    `;
    assert.deepEqual(
      table
        .filter(({ name }) => name === "bead_id" || name === "dispatch_request_id")
        .map(({ name, type, notnull }) => [name, type, notnull]),
      [
        ["bead_id", "TEXT", 0],
        ["dispatch_request_id", "TEXT", 0],
      ],
    );
    const indexes = yield* sql<{ name: string; partial: number }>`
      PRAGMA index_list(orchestration_v2_projection_nodes)
    `;
    for (const suffix of ["bead_id", "dispatch_request_id"]) {
      assert.equal(
        indexes.find(({ name }) => name === `idx_orchestration_v2_projection_nodes_${suffix}`)
          ?.partial,
        1,
      );
    }
    const beadPlan = yield* sql<{ detail: string }>`
      EXPLAIN QUERY PLAN SELECT payload_json FROM orchestration_v2_projection_nodes
      WHERE bead_id = ${"bead-123"} ORDER BY completed_at, started_at
    `;
    assert.match(
      beadPlan.map(({ detail }) => detail).join("\n"),
      /SEARCH .* USING INDEX idx_orchestration_v2_projection_nodes_bead_id/,
    );
    assert.isFalse(beadPlan.some(({ detail }) => detail.includes("TEMP B-TREE")));
    const threadPlan = yield* sql<{ detail: string }>`
      EXPLAIN QUERY PLAN SELECT payload_json FROM orchestration_v2_projection_nodes
      WHERE thread_id = ${"thread:example"} AND run_id = ${"run:example"}
    `;
    assert.match(
      threadPlan.map(({ detail }) => detail).join("\n"),
      /SEARCH .* USING INDEX orchestration_v2_projection_nodes_thread_run_idx/,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
