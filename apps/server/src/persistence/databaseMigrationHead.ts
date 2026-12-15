// oxlint-disable effecttsgo/node-builtin-import -- read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import { BUILD_DATABASE_MIGRATION, migrationCompatibility } from "./migrationBuild.ts";
import {
  FORK_MIGRATION_TABLE,
  type MigrationLedgers,
  migrationHead,
  UPSTREAM_MIGRATION_TABLE,
} from "./migrationLedgers.ts";

/** Reads both migration ledgers in one read-only snapshot. An unreadable database returns null. */
export function recordedMigrations(databasePath: string): MigrationLedgers | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    try {
      return NodeFS.statSync(databasePath, { throwIfNoEntry: false }) === undefined
        ? { upstream: [], fork: [], hasManagedLaunchTables: false }
        : null;
    } catch {
      return null;
    }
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
  return recorded === null
    ? undefined
    : Math.max(
        BUILD_DATABASE_MIGRATION,
        migrationCompatibility(migrationHead(recorded.upstream), migrationHead(recorded.fork)),
      );
}
