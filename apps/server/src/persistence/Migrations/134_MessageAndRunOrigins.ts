import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN origin TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN client_tag TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN trigger_origin TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN client_tag TEXT`;

  yield* sql`
    UPDATE orchestration_v2_projection_messages AS m
    SET origin = CASE
      WHEN role <> 'user' OR origin IS NOT NULL THEN origin
      WHEN json_extract(payload_json, '$.origin') IS NOT NULL
        THEN json_extract(payload_json, '$.origin')
      WHEN json_extract(payload_json, '$.scheduledTaskId') IS NOT NULL THEN 'scheduled_task'
      WHEN json_extract(payload_json, '$.workflowScript') = 1 THEN 'workflow'
      WHEN json_extract(payload_json, '$.idleCompaction') IS NOT NULL THEN 'recovery'
      WHEN json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL THEN 'wake'
      WHEN message_id LIKE 'async-answer:%' THEN CASE
        WHEN json_extract(payload_json, '$.createdBy') = 'agent'
          OR json_extract(payload_json, '$.creationSource') = 'mcp' THEN 'mcp_async_answer'
        WHEN json_extract(payload_json, '$.createdBy') = 'user'
          AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
          THEN 'human_async_answer'
        ELSE NULL
      END
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs r
        WHERE r.run_id = m.run_id AND json_valid(r.payload_json)
          AND json_extract(r.payload_json, '$.delegatedTaskId') IS NOT NULL
      ) THEN 'delegated_task'
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs r
        WHERE r.run_id = m.run_id AND json_valid(r.payload_json)
          AND COALESCE(
            json_extract(r.payload_json, '$.restartContinuationOfRunId'),
            json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
            json_extract(r.payload_json, '$.safeguardsContinuationOfRunId')
          ) IS NOT NULL
      ) THEN 'recovery'
      WHEN json_extract(payload_json, '$.creationSource') = 'mcp' THEN CASE
        WHEN thread_id LIKE 'mcp:launch:%' AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id = m.run_id AND r.ordinal = 1
        ) THEN 'mcp_launch'
        ELSE 'mcp_send'
      END
      WHEN json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.creationSource') = 'web' THEN 'human_web'
      WHEN json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.creationSource') = 'mobile' THEN 'human_mobile'
      WHEN json_extract(payload_json, '$.createdBy') = 'system' THEN 'system'
      ELSE NULL
    END,
    client_tag = COALESCE(client_tag, json_extract(payload_json, '$.clientTag'))
    WHERE role = 'user' AND origin IS NULL AND json_valid(payload_json)
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_runs AS r
    SET trigger_origin = COALESCE(
      trigger_origin,
      json_extract(payload_json, '$.triggerOrigin'),
      (SELECT m.origin FROM orchestration_v2_projection_messages m
        WHERE m.message_id = json_extract(r.payload_json, '$.userMessageId')),
      CASE
        WHEN COALESCE(
          json_extract(payload_json, '$.restartContinuationOfRunId'),
          json_extract(payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(payload_json, '$.safeguardsContinuationOfRunId')
        ) IS NOT NULL THEN 'recovery'
        WHEN json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL THEN 'delegated_task'
        WHEN json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL THEN 'wake'
        ELSE NULL
      END
    ),
    client_tag = COALESCE(
      client_tag,
      json_extract(payload_json, '$.clientTag'),
      (SELECT m.client_tag FROM orchestration_v2_projection_messages m
        WHERE m.message_id = json_extract(r.payload_json, '$.userMessageId'))
    )
    WHERE trigger_origin IS NULL AND json_valid(payload_json)
  `;

  yield* sql`CREATE INDEX idx_orchestration_v2_projection_messages_origin
    ON orchestration_v2_projection_messages (origin) WHERE origin IS NOT NULL`;
  yield* sql`CREATE INDEX idx_orchestration_v2_projection_messages_thread_origin
    ON orchestration_v2_projection_messages (thread_id, origin) WHERE origin IS NOT NULL`;
  yield* sql`CREATE INDEX idx_orchestration_v2_projection_messages_client_tag
    ON orchestration_v2_projection_messages (client_tag) WHERE client_tag IS NOT NULL`;
  yield* sql`CREATE INDEX idx_orchestration_v2_projection_runs_trigger_origin
    ON orchestration_v2_projection_runs (trigger_origin)`;
  yield* sql`CREATE INDEX idx_orchestration_v2_projection_runs_client_tag
    ON orchestration_v2_projection_runs (client_tag) WHERE client_tag IS NOT NULL`;
});
