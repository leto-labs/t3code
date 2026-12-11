import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE managed_launch_store_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      store_epoch TEXT NOT NULL,
      launch_seq INTEGER NOT NULL DEFAULT 0,
      rotated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE managed_launch_requests (
      dispatch_request_id TEXT PRIMARY KEY NOT NULL,
      launch_path TEXT NOT NULL,
      project_id TEXT NOT NULL,
      bead_id TEXT NOT NULL,
      state TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      thread_id TEXT,
      node_id TEXT,
      refusal_code TEXT,
      store_epoch TEXT NOT NULL,
      launch_seq INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX idx_managed_launch_requests_bead_state ON managed_launch_requests (bead_id, state)
  `;
  yield* sql`
    CREATE INDEX idx_managed_launch_requests_thread ON managed_launch_requests (thread_id)
      WHERE thread_id IS NOT NULL
  `;
  yield* sql`
    ALTER TABLE orchestration_v2_projection_threads ADD COLUMN managed_launch_json TEXT
  `;
  yield* sql`
    CREATE INDEX idx_orchestration_v2_projection_threads_managed_launch
      ON orchestration_v2_projection_threads (managed_launch_json)
      WHERE managed_launch_json IS NOT NULL
  `;
});
