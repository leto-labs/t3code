import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { makeForkMigrationLoader, runMigrations } from "../Migrations.ts";
import { FORK_MIGRATION_TABLE } from "../migrationLedgers.ts";

const run = Migrator.make({});

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("001_MessageAndRunOrigins", (it) => {
  it.effect("indexes and backfills recorded origins without guessing ambiguous async answers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      const web = { createdBy: "user", creationSource: "web" };
      const mcp = { createdBy: "agent", creationSource: "mcp" };
      const cases = [
        {
          id: "stored",
          message: { ...web, origin: "system", clientTag: "message-tag" },
          run: { triggerOrigin: "wake", clientTag: "run-tag" },
          origin: "system",
          triggerOrigin: "wake",
          clientTag: "run-tag",
        },
        {
          id: "schedule",
          message: { ...web, scheduledTaskId: "task", clientTag: "schedule-tag" },
          origin: "scheduled_task",
          clientTag: "schedule-tag",
        },
        { id: "web", message: web, origin: "human_web" },
        { id: "mobile", message: { ...web, creationSource: "mobile" }, origin: "human_mobile" },
        { id: "send", message: mcp, origin: "mcp_send" },
        { id: "launch", threadId: "mcp:launch:example", message: mcp, origin: "mcp_launch" },
        {
          id: "delegate",
          message: mcp,
          run: { delegatedTaskId: "task" },
          origin: "delegated_task",
        },
        {
          id: "recover",
          message: mcp,
          run: { safeguardsContinuationOfRunId: "previous" },
          origin: "recovery",
        },
        { id: "compact", message: { idleCompaction: {} }, origin: "recovery" },
        { id: "wake", message: { delegatedCompletion: {} }, origin: "wake" },
        { id: "workflow", message: { ...mcp, workflowScript: true }, origin: "workflow" },
        { id: "async-answer:mcp", message: mcp, origin: "mcp_async_answer" },
        {
          id: "async-answer:mobile",
          message: { ...web, creationSource: "mobile" },
          origin: "human_async_answer",
        },
        { id: "async-answer:legacy", message: { ...web, creationSource: "server" }, origin: null },
        { id: "assistant", role: "assistant", message: mcp, origin: null },
        { id: "invalid", message: null, origin: null },
        {
          id: "run-fallback",
          message: {},
          run: { delegatedCompletion: {} },
          origin: null,
          triggerOrigin: "wake",
        },
      ] as const;
      for (const fixture of cases) {
        const runId = `run:${fixture.id}`;
        const threadId = "threadId" in fixture ? fixture.threadId : `thread:${fixture.id}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${runId}, ${threadId}, 1, 'codex', 'completed', '2026-01-01',
            ${JSON.stringify({
              userMessageId: fixture.id,
              ...("run" in fixture ? fixture.run : {}),
            })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${fixture.id}, ${threadId}, ${runId}, ${"role" in fixture ? fixture.role : "user"},
            0, '2026-01-01', '2026-01-01',
            ${fixture.message === null ? "invalid JSON" : JSON.stringify(fixture.message)})
        `;
      }

      yield* run({ table: FORK_MIGRATION_TABLE, loader: makeForkMigrationLoader(1) });

      for (const fixture of cases) {
        const [row] = yield* sql`
          SELECT m.origin, m.client_tag AS message_tag, r.trigger_origin, r.client_tag AS run_tag
          FROM orchestration_v2_projection_messages m
          JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id
          WHERE m.message_id = ${fixture.id}
        `;
        assert.deepStrictEqual(
          row,
          {
            origin: fixture.origin,
            message_tag:
              fixture.message !== null && "clientTag" in fixture.message
                ? fixture.message.clientTag
                : null,
            trigger_origin: "triggerOrigin" in fixture ? fixture.triggerOrigin : fixture.origin,
            run_tag: "clientTag" in fixture ? fixture.clientTag : null,
          },
          fixture.id,
        );
      }
      const originIndexes = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_schema WHERE name IN (
          'idx_orchestration_v2_projection_messages_origin',
          'idx_orchestration_v2_projection_messages_thread_origin'
        )
      `;
      assert.lengthOf(originIndexes, 2);
      for (const index of originIndexes) {
        assert.match(index.sql, /WHERE origin IS NOT NULL$/);
      }
      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE name LIKE 'idx_orchestration_v2_projection_%'
          AND (name LIKE '%origin' OR name LIKE '%client_tag')
        ORDER BY name
      `;
      assert.deepStrictEqual(
        indexes.map(({ name }) => name),
        [
          "idx_orchestration_v2_projection_messages_client_tag",
          "idx_orchestration_v2_projection_messages_origin",
          "idx_orchestration_v2_projection_messages_thread_origin",
          "idx_orchestration_v2_projection_runs_client_tag",
          "idx_orchestration_v2_projection_runs_trigger_origin",
        ],
      );
    }),
  );
});
