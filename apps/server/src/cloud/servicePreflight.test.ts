import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { databaseMigrationHead, recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest } from "../persistence/Migrations.ts";
import { BUILD_FORK_MIGRATION_HEAD, forkMigrationManifest } from "../persistence/migrationBuild.ts";

import { runServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain("curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=9.8.7 sh");
  expect(reason).toContain("~/.local/bin/t3 service install");
  expect(reason).toContain("t3 --version");
  expect(reason).toContain("which -a t3");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

it.layer(NodeServices.layer)("service preflight database", (it) => {
  const fixtures: ReadonlyArray<{
    label: string;
    upstreamHead: number;
    combinedBase?: number;
    combined?: ReadonlyArray<readonly [number, string]>;
    split?: ReadonlyArray<readonly [number, string]>;
    reason?: string;
  }> = [
    ...forkMigrationManifest.map(([through]) => ({
      label: `legacy fork prefix ${through}`,
      upstreamHead: 133,
      combined: forkMigrationManifest.slice(0, through),
    })),
    { label: "stock 164", upstreamHead: BUILD_MIGRATION_HEAD, split: [] },
    { label: "split fork on 135", upstreamHead: 135, split: forkMigrationManifest },
    { label: "combined canary", upstreamHead: 135, combined: forkMigrationManifest },
    { label: "split after transfer", upstreamHead: 133, split: forkMigrationManifest },
    {
      label: "legacy fork name mismatch",
      upstreamHead: 133,
      combined: [
        [1, "MessageAndRunOrigins"],
        [2, "UnexpectedMigration"],
      ],
      reason: "Unexpected v0.1.15 fork migration history",
    },
    {
      label: "combined fork gap",
      upstreamHead: 135,
      combined: forkMigrationManifest.filter(([id]) => id !== 2),
      reason: "Unexpected combined v0.1.16 fork migration history",
    },
    {
      label: "combined fork missing upstream prerequisite",
      upstreamHead: 134,
      combinedBase: 135,
      combined: forkMigrationManifest,
      reason: "Unexpected combined v0.1.16 fork migration history",
    },
    {
      label: "conflicting split and combined fork histories",
      upstreamHead: 135,
      combined: forkMigrationManifest,
      split: forkMigrationManifest.slice(0, 1),
      reason: "Conflicting combined v0.1.16 fork migration history",
    },
    {
      label: "wrong fork migration name at the prefix head",
      upstreamHead: 135,
      split: [[1, "WrongMigration"]],
      reason: "found fork:1_WrongMigration",
    },
    {
      label: "split fork gap",
      upstreamHead: 135,
      split: forkMigrationManifest.slice(1),
      reason: "expected fork:1_MessageAndRunOrigins",
    },
    {
      label: "future fork migration",
      upstreamHead: 135,
      split: [...forkMigrationManifest, [BUILD_FORK_MIGRATION_HEAD + 1, "FromNewerFork"]],
      reason: `newer fork schema migrations: fork:${BUILD_FORK_MIGRATION_HEAD + 1}_FromNewerFork`,
    },
  ];

  it.effect.each(fixtures)("checks $label without writing to either ledger", (fixture) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      using db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.slice(0, fixture.upstreamHead))
        insert.run(id, name);
      for (const [id, name] of fixture.combined ?? []) {
        insert.run((fixture.combinedBase ?? fixture.upstreamHead) + id, name);
      }
      if (fixture.split) {
        db.exec("CREATE TABLE fork_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
        const insertFork = db.prepare("INSERT INTO fork_sql_migrations VALUES (?, ?)");
        for (const [id, name] of fixture.split) insertFork.run(id, name);
      }
      const before = yield* fs.readFile(databasePath);
      const result = runServicePreflight({
        databasePath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      });
      if (fixture.reason) {
        expect(result).toMatchObject({
          status: "blocked",
          reason: expect.stringContaining(fixture.reason),
        });
      } else {
        expect(result.status).toBe("ready");
      }
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);
      expect(yield* fs.readFile(databasePath)).toEqual(before);
    }),
  );

  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = (target = databasePath) =>
        runServicePreflight({ databasePath: target, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      db.exec("DELETE FROM effect_sql_migrations WHERE migration_id = 20");
      expect(preflight().status).toBe("ready");
      insert.run(20, "AuthAccessManagement");
      db.exec("CREATE TABLE managed_launch_store_state (id INTEGER)");
      expect(preflight()).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining("managed-launch tables without fork migration 5"),
      });
      db.exec("DROP TABLE managed_launch_store_state");

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertPreview = previewDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id < 53)) {
        insertPreview.run(id, name);
      }
      insertPreview.run(53, "PullRequestFilesViewed");
      insertPreview.run(54, "OrchestrationV2");
      insertPreview.run(55, "RemoveRedundantProjectionIndexes");
      previewDb.close();
      expect(preflight(preview).status).toBe("ready");

      const newerId = BUILD_MIGRATION_HEAD + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // The first V2 start would import the incompatible state.sqlite above.
      expect(preflight(path.join(path.dirname(databasePath), "statev2.sqlite"))).toEqual(result);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(preflight(unreadable).status).toBe("blocked");
      // A missing database is a fresh install.
      const missing = path.join(path.dirname(databasePath), "missing.sqlite");
      expect(databaseMigrationHead(missing)).toBe(BUILD_MIGRATION_HEAD);
      expect(recordedMigrations(missing)).toMatchObject({ upstream: [], fork: [] });
      expect(yield* fs.exists(missing)).toBe(false);
    }),
  );
});
