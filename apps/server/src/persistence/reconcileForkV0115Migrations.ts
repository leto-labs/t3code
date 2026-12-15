import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILD_FORK_MIGRATION_HEAD, forkMigrationManifest } from "./migrationBuild.ts";
import {
  FORK_MIGRATION_TABLE,
  type MigrationRow,
  UPSTREAM_MIGRATION_TABLE,
  readMigrationLedgers,
} from "./migrationLedgers.ts";

interface MigrationTransfer extends MigrationRow {
  readonly oldId: number;
}

type ForkMigrationPlan =
  | {
      readonly upstream: ReadonlyArray<MigrationRow>;
      readonly fork: ReadonlyArray<MigrationRow>;
      readonly transfer: ReadonlyArray<MigrationTransfer>;
    }
  | { readonly kind: "incompatible" | "newer"; readonly message: string };

const LEGACY_FORK_START = 134;
const COMBINED_FORK_START = 136;
const forkNames = new Set<string>(forkMigrationManifest.map(([, name]) => name));

export function planForkMigrationHistory(
  upstream: ReadonlyArray<MigrationRow>,
  fork: ReadonlyArray<MigrationRow>,
): ForkMigrationPlan {
  const tail = upstream.filter(({ id }) => id >= LEGACY_FORK_START).toSorted((a, b) => a.id - b.id);
  const legacy = tail.some(
    ({ id, name }) => id === LEGACY_FORK_START && name === "MessageAndRunOrigins",
  );
  if (tail.some(({ name }) => forkNames.has(name))) {
    const history = legacy ? "v0.1.15 fork" : "combined v0.1.16 fork";
    if (fork.length > 0) {
      return {
        kind: "incompatible",
        message: `Conflicting ${history} migration history and recorded fork_sql_migrations entries.`,
      };
    }

    const firstId = legacy ? LEGACY_FORK_START : COMBINED_FORK_START;
    const moved = tail.filter(({ id }) => id >= firstId);
    const hasPrerequisites = legacy
      ? upstream.some(({ id }) => id === LEGACY_FORK_START - 1)
      : tail[0]?.id === 134 &&
        tail[0].name === "RefreshLinkLabelSearchText" &&
        tail[1]?.id === 135 &&
        tail[1].name === "ScheduledTaskGateScript";
    if (
      !hasPrerequisites ||
      moved.length === 0 ||
      moved.some(
        ({ id, name }, index) =>
          id !== firstId + index || name !== forkMigrationManifest[index]?.[1],
      )
    ) {
      return {
        kind: "incompatible",
        message: `Unexpected ${history} migration history. Expected a contiguous fork prefix at upstream migration ${firstId}.`,
      };
    }

    const transfer = moved.map(({ id, name }) => ({ oldId: id, id: id - firstId + 1, name }));
    return {
      upstream: upstream.filter(({ id }) => id < firstId),
      fork: transfer.map(({ id, name }) => ({ id, name })),
      transfer,
    };
  }

  const newer = fork.filter(({ id }) => id > BUILD_FORK_MIGRATION_HEAD);
  if (newer.length > 0) {
    return {
      kind: "newer",
      message: `This database requires newer fork schema migrations: ${newer.map(({ id, name }) => `fork:${id}_${name}`).join(", ")}. This build supports fork migrations through ${BUILD_FORK_MIGRATION_HEAD}.`,
    };
  }
  const ordered = fork.toSorted((a, b) => a.id - b.id);
  for (const [index, { id, name }] of ordered.entries()) {
    const expected = forkMigrationManifest[index];
    if (id !== expected?.[0] || name !== expected[1]) {
      return {
        kind: "incompatible",
        message: `Unexpected fork migration history: expected fork:${expected === undefined ? "end of ledger" : expected.join("_")}, found fork:${id}_${name}.`,
      };
    }
  }
  if (fork.length > 0 && !upstream.some(({ id }) => id === LEGACY_FORK_START - 1)) {
    return {
      kind: "incompatible",
      message: "Recorded fork migrations require upstream migration 133.",
    };
  }
  return { upstream, fork, transfer: [] };
}

export const reconcileForkV0115Migrations = Effect.fn("reconcileForkV0115Migrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { upstream, fork } = yield* readMigrationLedgers();
      const plan = planForkMigrationHistory(upstream, fork);
      if ("kind" in plan) {
        return yield* new Migrator.MigrationError({ kind: "BadState", message: plan.message });
      }
      if (plan.transfer.length === 0) return [];

      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(FORK_MIGRATION_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      for (const { oldId, id, name } of plan.transfer) {
        yield* sql`
          INSERT INTO ${sql(FORK_MIGRATION_TABLE)} (migration_id, created_at, name)
          SELECT ${id}, created_at, name FROM ${sql(UPSTREAM_MIGRATION_TABLE)}
          WHERE migration_id = ${oldId} AND name = ${name}
        `;
        yield* sql`
          DELETE FROM ${sql(UPSTREAM_MIGRATION_TABLE)} WHERE migration_id = ${oldId} AND name = ${name}
        `;
      }
      return plan.transfer;
    }),
  );
});
