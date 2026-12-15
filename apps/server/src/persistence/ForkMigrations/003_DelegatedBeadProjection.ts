import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_nodes ADD COLUMN bead_id TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_nodes ADD COLUMN dispatch_request_id TEXT`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_v2_projection_nodes_bead_id
      ON orchestration_v2_projection_nodes (bead_id, completed_at, started_at)
      WHERE bead_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_v2_projection_nodes_dispatch_request_id
      ON orchestration_v2_projection_nodes (dispatch_request_id)
      WHERE dispatch_request_id IS NOT NULL
  `;
});
