// oxlint-disable-next-line effecttsgo/node-builtin-import -- Concurrent ancestor-swap test mutates the filesystem inside a Promise hook.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { cleanUpDeclaredOnSettlePaths, isSafeWorktreeRelativePath } from "./SettlePathCleanup.ts";

describe("isSafeWorktreeRelativePath", () => {
  it("accepts clean relative paths and rejects escapes, absolute paths, and .git", () => {
    assert.isTrue(isSafeWorktreeRelativePath("target"));
    assert.isTrue(isSafeWorktreeRelativePath("apps/web/.next"));
    assert.isTrue(isSafeWorktreeRelativePath("crates/core/target"));
    assert.isFalse(isSafeWorktreeRelativePath(""));
    assert.isFalse(isSafeWorktreeRelativePath("   "));
    assert.isFalse(isSafeWorktreeRelativePath("."));
    assert.isFalse(isSafeWorktreeRelativePath(".."));
    assert.isFalse(isSafeWorktreeRelativePath("../outside"));
    assert.isFalse(isSafeWorktreeRelativePath("a/../b"));
    assert.isFalse(isSafeWorktreeRelativePath("/etc/passwd"));
    assert.isFalse(isSafeWorktreeRelativePath("\\windows\\system32"));
    assert.isFalse(isSafeWorktreeRelativePath("C:\\target"));
    assert.isFalse(isSafeWorktreeRelativePath(".git"));
    assert.isFalse(isSafeWorktreeRelativePath(".GIT/objects"));
    assert.isFalse(isSafeWorktreeRelativePath("sub/.git"));
    assert.isFalse(isSafeWorktreeRelativePath("target\0evil"));
  });
});

it.layer(NodeServices.layer)("SettlePathCleanup", (it) => {
  it.effect(
    "removes declared t3.json onSettle paths in a linked worktree and leaves other files intact",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-cleanup-" });
          const repoRoot = path.join(root, "repo");
          const worktree = path.join(root, "worktree");
          yield* fs.makeDirectory(repoRoot, { recursive: true });
          yield* fs.makeDirectory(path.join(worktree, "target", "debug"), { recursive: true });
          yield* fs.makeDirectory(path.join(worktree, "src"), { recursive: true });
          yield* fs.writeFileString(
            path.join(worktree, ".git"),
            "gitdir: ../repo/.git/worktrees/1\n",
          );
          yield* fs.writeFileString(path.join(worktree, "target", "debug", "app"), "binary");
          yield* fs.writeFileString(path.join(worktree, "src", "main.rs"), "fn main() {}");
          yield* fs.writeFileString(
            path.join(worktree, "t3.json"),
            JSON.stringify({ onSettle: { removePaths: ["target", "missing-dir"] } }),
          );

          const removed = yield* cleanUpDeclaredOnSettlePaths({
            threadId: ThreadId.make("thread:settle-target"),
            worktreePath: worktree,
            projectWorkspaceRoot: repoRoot,
          });

          assert.deepStrictEqual(removed, ["target"]);
          assert.isFalse(yield* fs.exists(path.join(worktree, "target")));
          assert.isTrue(yield* fs.exists(path.join(worktree, "src", "main.rs")));
        }),
      ),
  );

  it.effect("falls back to project root t3.json when absent in a sparse worktree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-fallback-" });
        const repoRoot = path.join(root, "repo");
        const worktree = path.join(root, "worktree");
        yield* fs.makeDirectory(repoRoot, { recursive: true });
        yield* fs.makeDirectory(path.join(worktree, "target"), { recursive: true });
        yield* fs.writeFileString(
          path.join(worktree, ".git"),
          "gitdir: ../repo/.git/worktrees/2\n",
        );
        yield* fs.writeFileString(path.join(worktree, "target", "artifact"), "data");
        yield* fs.writeFileString(
          path.join(repoRoot, "t3.json"),
          JSON.stringify({ onSettle: { removePaths: ["target"] } }),
        );

        const removed = yield* cleanUpDeclaredOnSettlePaths({
          threadId: ThreadId.make("thread:settle-sparse"),
          worktreePath: worktree,
          projectWorkspaceRoot: repoRoot,
        });

        assert.deepStrictEqual(removed, ["target"]);
        assert.isFalse(yield* fs.exists(path.join(worktree, "target")));
      }),
    ),
  );

  it.effect(
    "refuses symlinks, intermediate symlinked parents, .git directories, escapes, and symlinked root aliases",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-safety-" });
          const repoRoot = path.join(root, "repo");
          const repoAlias = path.join(root, "repo-alias");
          const outside = path.join(root, "outside");
          const worktree = path.join(root, "worktree");
          const mainCheckout = path.join(root, "main-checkout");
          yield* fs.makeDirectory(path.join(repoRoot, "target"), { recursive: true });
          yield* fs.symlink(repoRoot, repoAlias);
          yield* fs.makeDirectory(path.join(mainCheckout, ".git"), { recursive: true });
          yield* fs.makeDirectory(path.join(mainCheckout, "target"), { recursive: true });
          yield* fs.writeFileString(
            path.join(mainCheckout, "t3.json"),
            JSON.stringify({ onSettle: { removePaths: ["target"] } }),
          );
          yield* fs.makeDirectory(outside, { recursive: true });
          yield* fs.writeFileString(path.join(outside, "keep.txt"), "precious");
          yield* fs.makeDirectory(path.join(worktree, "nested"), { recursive: true });
          yield* fs.writeFileString(
            path.join(worktree, ".git"),
            "gitdir: ../repo/.git/worktrees/3\n",
          );
          yield* fs.symlink(outside, path.join(worktree, "symlink-target"));
          yield* fs.symlink(outside, path.join(worktree, "nested", "linked-parent"));
          yield* fs.writeFileString(
            path.join(worktree, "t3.json"),
            JSON.stringify({
              onSettle: {
                removePaths: [
                  "../outside",
                  "/tmp",
                  ".git",
                  "symlink-target",
                  "nested/linked-parent/keep.txt",
                ],
              },
            }),
          );
          yield* fs.writeFileString(
            path.join(repoRoot, "t3.json"),
            JSON.stringify({ onSettle: { removePaths: ["target"] } }),
          );

          const removedFromWorktree = yield* cleanUpDeclaredOnSettlePaths({
            threadId: ThreadId.make("thread:settle-safety"),
            worktreePath: worktree,
            projectWorkspaceRoot: repoRoot,
          });
          assert.deepStrictEqual(removedFromWorktree, []);
          assert.isTrue(yield* fs.exists(path.join(outside, "keep.txt")));
          assert.isTrue(yield* fs.exists(path.join(worktree, ".git")));

          // Never cleans the project's main checkout, even via a symlink alias.
          const removedFromAlias = yield* cleanUpDeclaredOnSettlePaths({
            threadId: ThreadId.make("thread:settle-alias"),
            worktreePath: repoAlias,
            projectWorkspaceRoot: repoRoot,
          });
          assert.deepStrictEqual(removedFromAlias, []);
          assert.isTrue(yield* fs.exists(path.join(repoRoot, "target")));

          // Never cleans a checkout that has a `.git` directory instead of a linked worktree `.git` file.
          const removedFromMainCheckout = yield* cleanUpDeclaredOnSettlePaths({
            threadId: ThreadId.make("thread:settle-main-gitdir"),
            worktreePath: mainCheckout,
            projectWorkspaceRoot: repoRoot,
          });
          assert.deepStrictEqual(removedFromMainCheckout, []);
          assert.isTrue(yield* fs.exists(path.join(mainCheckout, "target")));
        }),
      ),
  );

  it.effect(
    "does not follow nested symlinks or concurrent ancestor replacement outside the worktree",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settle-race-" });
          const repoRoot = path.join(root, "repo");
          const outside = path.join(root, "outside");
          const worktree = path.join(root, "worktree");
          const movedNested = path.join(root, "moved-nested");
          yield* fs.makeDirectory(repoRoot, { recursive: true });
          yield* fs.makeDirectory(path.join(outside, "sub"), { recursive: true });
          yield* fs.writeFileString(path.join(outside, "sub", "keep.txt"), "precious");
          yield* fs.makeDirectory(path.join(worktree, "nested", "sub"), { recursive: true });
          yield* fs.writeFileString(
            path.join(worktree, ".git"),
            "gitdir: ../repo/.git/worktrees/4\n",
          );
          yield* fs.writeFileString(path.join(worktree, "nested", "sub", "artifact"), "ok");
          yield* fs.symlink(outside, path.join(worktree, "nested", "sub", "ext-link"));
          yield* fs.writeFileString(
            path.join(worktree, "t3.json"),
            JSON.stringify({ onSettle: { removePaths: ["nested/sub"] } }),
          );

          yield* cleanUpDeclaredOnSettlePaths({
            threadId: ThreadId.make("thread:settle-race"),
            worktreePath: worktree,
            projectWorkspaceRoot: repoRoot,
            onBeforeLeafRemove: async () => {
              await NodeFSP.rename(path.join(worktree, "nested"), movedNested);
              await NodeFSP.symlink(outside, path.join(worktree, "nested"));
            },
          });

          // Regardless of whether fd-anchored removal removed the originally opened directory or
          // non-fd fallback aborted on identity mismatch, the outside directory is untouched.
          assert.isTrue(yield* fs.exists(path.join(outside, "sub", "keep.txt")));
        }),
      ),
  );
});
