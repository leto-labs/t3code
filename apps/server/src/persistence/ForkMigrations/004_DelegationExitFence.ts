import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_threads ADD COLUMN delegation_sealed_at TEXT`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_v2_projection_threads_delegation_sealed_at
      ON orchestration_v2_projection_threads (delegation_sealed_at)
      WHERE delegation_sealed_at IS NOT NULL
  `;
});
