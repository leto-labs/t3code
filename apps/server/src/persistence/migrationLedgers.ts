import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const UPSTREAM_MIGRATION_TABLE = "effect_sql_migrations";
export const FORK_MIGRATION_TABLE = "fork_sql_migrations";

export interface MigrationRow {
  readonly id: number;
  readonly name: string;
}

export interface MigrationLedgers {
  readonly upstream: ReadonlyArray<MigrationRow>;
  readonly fork: ReadonlyArray<MigrationRow>;
  readonly hasManagedLaunchTables: boolean;
}

export function migrationHead(rows: ReadonlyArray<MigrationRow>): number {
  return rows.reduce((head, { id }) => Math.max(head, id), 0);
}

export const readMigrationLedgers = Effect.fn("readMigrationLedgers")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table'
    AND (name IN (${UPSTREAM_MIGRATION_TABLE}, ${FORK_MIGRATION_TABLE})
      OR name GLOB 'managed_launch_*')
  `;
  const names = new Set(tables.map(({ name }) => name));
  const readLedger = (table: string) =>
    names.has(table)
      ? sql<MigrationRow>`SELECT migration_id AS id, name FROM ${sql(table)} ORDER BY migration_id`
      : Effect.succeed([]);
  return {
    upstream: yield* readLedger(UPSTREAM_MIGRATION_TABLE),
    fork: yield* readLedger(FORK_MIGRATION_TABLE),
    hasManagedLaunchTables: tables.some(({ name }) => name.startsWith("managed_launch_")),
  } satisfies MigrationLedgers;
});
