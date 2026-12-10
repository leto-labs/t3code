import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("135_TurnItemsUpdatedAtIndex", (it) => {
  it.effect("indexes turn items by (updated_at, turn_item_id) for watermark seeks", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });

      const [indexRow] = yield* sql<{ readonly name: string; readonly sql: string | null }>`
        SELECT name, sql FROM sqlite_schema
        WHERE type = 'index' AND name = 'orchestration_v2_projection_turn_items_updated_at_idx'
      `;
      assert.strictEqual(indexRow?.name, "orchestration_v2_projection_turn_items_updated_at_idx");
      assert.isTrue(indexRow?.sql?.includes("(updated_at, turn_item_id)") === true);

      const watermarkPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT turn_item_id, updated_at, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE (updated_at, turn_item_id) > ('2026-01-01T00:00:00.000Z', '')
        ORDER BY updated_at ASC, turn_item_id ASC
        LIMIT 100
      `;
      assert.isTrue(
        watermarkPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_updated_at_idx"),
        ),
      );
      assert.isFalse(
        watermarkPlan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY")),
      );

      const threadPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT turn_item_id, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = 'thread:example'
        ORDER BY ordinal ASC, turn_item_id ASC
      `;
      assert.isTrue(
        threadPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_thread_ordinal_idx"),
        ),
      );
    }),
  );
});
