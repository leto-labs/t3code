// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { type EnvironmentHostMetrics } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";

const GIB_BYTES = 1024 ** 3;
const GIB_KIB = 1024 ** 2;

const roundTo = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/** Parses Linux `/proc/meminfo` for `MemAvailable` in GiB, returning null if absent. */
export function parseMemAvailableGiB(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  if (match === null) return null;
  const kib = Number(match[1]);
  if (!Number.isFinite(kib) || kib < 0) return null;
  return roundTo(kib / GIB_KIB, 1);
}

const sampleFreeDiskGiB = Effect.fn("EnvironmentMetrics.sampleFreeDiskGiB")(function* (
  paths: ReadonlyArray<string>,
) {
  for (const candidate of paths) {
    const stats = yield* Effect.tryPromise({
      try: () => NodeFSP.statfs(candidate),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (stats !== null) {
      const bytes = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(bytes) && bytes >= 0) {
        return roundTo(bytes / GIB_BYTES, 1);
      }
    }
  }
  return 0;
});

export class EnvironmentMetrics extends Context.Service<
  EnvironmentMetrics,
  {
    readonly sample: Effect.Effect<EnvironmentHostMetrics>;
  }
>()("t3/environment/EnvironmentMetrics") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);

  const sampleAvailableRamGiB = Effect.gen(function* () {
    if (hostPlatform === "linux") {
      const raw = yield* fileSystem
        .readFileString("/proc/meminfo")
        .pipe(Effect.orElseSucceed(() => null));
      if (raw !== null) {
        const parsed = parseMemAvailableGiB(raw);
        if (parsed !== null) return parsed;
      }
    }
    return roundTo(NodeOS.freemem() / GIB_BYTES, 1);
  });

  const sampleActiveRuns = Option.match(sqlOption, {
    onNone: () => Effect.succeed(0),
    onSome: (sql) =>
      sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE status IN ('preparing', 'starting', 'running', 'waiting')
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => Math.max(0, Math.trunc(Number(rows[0]?.count ?? 0)))),
        Effect.orElseSucceed(() => 0),
      ),
  });

  const resolveDiskPaths = Effect.gen(function* () {
    const candidates: string[] = [];
    if (Option.isSome(settingsOption)) {
      const settings = yield* settingsOption.value.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      if (settings !== null) {
        const worktreesDir = resolveWorktreesDirectory(
          settings.worktreesDirectory,
          config.worktreesDir,
          path,
          NodeOS.homedir(),
        );
        if (worktreesDir !== null && worktreesDir !== config.stateDir) {
          candidates.push(worktreesDir);
        }
      }
    }
    candidates.push(config.worktreesDir, config.stateDir);
    return candidates;
  });

  const sample: EnvironmentMetrics["Service"]["sample"] = Effect.gen(function* () {
    const diskPaths = yield* resolveDiskPaths;
    const [freeDiskGiB, availRamGiB, activeRuns] = yield* Effect.all(
      [sampleFreeDiskGiB(diskPaths), sampleAvailableRamGiB, sampleActiveRuns],
      { concurrency: "unbounded" },
    );
    const load1m = roundTo(Math.max(0, NodeOS.loadavg()[0] ?? 0), 2);
    const cpus = Math.max(1, Math.trunc(NodeOS.availableParallelism()));
    return {
      freeDiskGiB,
      availRamGiB,
      load1m,
      cpus,
      activeRuns,
    } satisfies EnvironmentHostMetrics;
  }).pipe(Effect.withSpan("EnvironmentMetrics.sample"));

  return EnvironmentMetrics.of({ sample });
});

export const layer = Layer.effect(EnvironmentMetrics, make);
