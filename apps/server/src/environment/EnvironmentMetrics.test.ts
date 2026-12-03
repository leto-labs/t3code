import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentMetrics from "./EnvironmentMetrics.ts";

describe("parseMemAvailableGiB", () => {
  it("extracts MemAvailable in GiB from /proc/meminfo", () => {
    const sample = [
      "MemTotal:       65536000 kB",
      "MemFree:         2097152 kB",
      "MemAvailable:   33554432 kB",
      "Buffers:          524288 kB",
    ].join("\n");
    assert.strictEqual(EnvironmentMetrics.parseMemAvailableGiB(sample), 32);
    assert.isNull(EnvironmentMetrics.parseMemAvailableGiB("MemFree: 1024 kB\n"));
  });
});

it.effect("EnvironmentMetrics.sample returns host metrics and counts active runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const metrics = yield* EnvironmentMetrics.EnvironmentMetrics;

    const baseline = yield* metrics.sample;
    assert.isAtLeast(baseline.freeDiskGiB, 0);
    assert.isAtLeast(baseline.availRamGiB, 0);
    assert.isAtLeast(baseline.load1m, 0);
    assert.isAtLeast(baseline.cpus, 1);
    assert.strictEqual(baseline.activeRuns, 0);

    const now = "2026-12-03T10:00:00.000Z";
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, status, provider, provider_instance_id, requested_at, payload_json)
      VALUES
        ('run:active-1', 'thread:1', 1, 'running', 'codex', 'codex', ${now}, '{}'),
        ('run:active-2', 'thread:2', 1, 'waiting', 'codex', 'codex', ${now}, '{}'),
        ('run:queued-1', 'thread:3', 1, 'queued', 'codex', 'codex', ${now}, '{}'),
        ('run:done-1', 'thread:4', 1, 'completed', 'codex', 'codex', ${now}, '{}')
    `;

    const after = yield* metrics.sample;
    assert.strictEqual(after.activeRuns, 2);
  }).pipe(
    Effect.provide(
      EnvironmentMetrics.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-env-metrics-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
