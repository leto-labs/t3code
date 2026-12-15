import * as NodeOS from "node:os";
import type { EnvironmentHostMetrics } from "@t3tools/contracts/environment";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type { HostResourceSample } from "../resourceTelemetry/HostResources.ts";

const gibibytes = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;

export const makeHostMetrics = Effect.gen(function* () {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const activeRuns = Option.match(sql, {
    onNone: () => Effect.succeed(0),
    onSome: (client) =>
      client<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE status IN ('preparing', 'starting', 'running', 'waiting')
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.orElseSucceed(() => 0),
      ),
  });
  return Effect.fn("Environment.hostMetrics")(function* ({
    worktreeFreeBytes,
    hostAvailableMemoryBytes,
  }: HostResourceSample) {
    return {
      freeDiskGiB: gibibytes(worktreeFreeBytes ?? 0),
      availRamGiB: gibibytes(hostAvailableMemoryBytes),
      load1m: Math.round(Math.max(0, NodeOS.loadavg()[0] ?? 0) * 100) / 100,
      cpus: Math.max(1, NodeOS.availableParallelism()),
      activeRuns: yield* activeRuns,
    } satisfies EnvironmentHostMetrics;
  });
});
