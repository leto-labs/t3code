// oxlint-disable effecttsgo/node-builtin-import -- read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Migrator from "effect/sql/Migrator";

import { BUILD_DATABASE_MIGRATION } from "./Migrations.ts";
import { migrationCompatibility } from "./migrationBuild.ts";
import {
  FORK_MIGRATION_TABLE,
  type MigrationLedgers,
  migrationHead,
  UPSTREAM_MIGRATION_TABLE,
} from "./migrationLedgers.ts";

// Creating a new database can discard committed pages in a previous database's WAL.
export function missingDatabaseError(databasePath: string) {
  try {
    // SQLite keeps the WAL beside the link target, which realpath can no longer resolve.
    if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return new Migrator.MigrationError({
        kind: "Failed",
        message: `The database link at ${databasePath} points to a missing file. Quit T3 Code and preserve the -wal and -shm files beside the target. Restore the matching database or repair the link before restarting.`,
      });
    }
    const wal = NodeFS.statSync(`${databasePath}-wal`, { throwIfNoEntry: false });
    if (!wal || wal.size === 0) return;
  } catch {
    // If the WAL cannot be inspected, do not assume it is empty.
  }
  return new Migrator.MigrationError({
    // Desktop treats BadState as a version mismatch. Only restoring the file can help here.
    kind: "Failed",
    message: `The database at ${databasePath} is missing. Its write-ahead log may contain committed changes. Quit T3 Code and preserve the -wal and -shm files. Restore the matching database file or a complete backup before restarting.`,
  });
}

/** Reads both migration ledgers in one read-only snapshot. An unreadable database returns null. */
export function recordedMigrations(
  databasePath: string,
): MigrationLedgers | Migrator.MigrationError | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    if (NodeFS.existsSync(databasePath)) return null;
    const error = missingDatabaseError(databasePath);
    if (error) return error;
    return NodePath.basename(databasePath) === "statev2.sqlite"
      ? recordedMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"))
      : { upstream: [], fork: [], hasManagedLaunchTables: false };
  }
  try {
    db.exec("BEGIN");
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table'
         AND (name IN (?, ?) OR name GLOB 'managed_launch_*')`,
      )
      .all(UPSTREAM_MIGRATION_TABLE, FORK_MIGRATION_TABLE);
    const names = new Set(tables.map(({ name }) => String(name)));
    const readLedger = (table: typeof UPSTREAM_MIGRATION_TABLE | typeof FORK_MIGRATION_TABLE) =>
      names.has(table)
        ? db
            .prepare(`SELECT migration_id, name FROM "${table}" ORDER BY migration_id`)
            .all()
            .map(({ migration_id, name }) => ({ id: Number(migration_id), name: String(name) }))
        : [];
    const result = {
      upstream: readLedger(UPSTREAM_MIGRATION_TABLE),
      fork: readLedger(FORK_MIGRATION_TABLE),
      hasManagedLaunchTables: [...names].some((name) => name.startsWith("managed_launch_")),
    };
    db.exec("COMMIT");
    return result;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush.
    }
  }
}

/** Compatibility scalar advertised after startup, including schema recorded by a newer build. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  return recorded === null || "message" in recorded
    ? undefined
    : Math.max(
        BUILD_DATABASE_MIGRATION,
        migrationCompatibility(migrationHead(recorded.upstream), migrationHead(recorded.fork)),
      );
}

/** Bytes in pages SQLite uses, without the freelist. Undefined when the database cannot be read. */
export function databaseLiveBytes(databasePath: string): number | undefined {
  try {
    const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
        )
        .get();
      return row === undefined ? undefined : Number(row.bytes);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
