// oxlint-disable effecttsgo/node-builtin-import -- Exercise real Git repositories and Unix permission bits.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { expect } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  createDetachedReviewWorktree,
  isSafeApprovedGitSourceUrl,
  makeTreeWritable,
  removeDetachedReviewWorktree,
  removeDetachedReviewWorktreeByPath,
  resolvePinnedReviewObjects,
  ReviewObjectResolver,
} from "./ReviewWorktree.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const unavailableSha = "0".repeat(40);
const windows = HostProcess.Platform.defaultValue() === "win32";

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args]);
  return stdout.trim();
}

const testDirectory = Effect.acquireRelease(
  Effect.promise(async () =>
    NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "review-worktree-"))),
  ),
  (directory) =>
    makeTreeWritable(directory).pipe(
      Effect.orDie,
      Effect.andThen(Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true }))),
    ),
);

async function commit(cwd: string, message: string) {
  await git(
    cwd,
    "-c",
    "user.name=Review",
    "-c",
    "user.email=review@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    message,
  );
  return git(cwd, "rev-parse", "HEAD");
}

async function createRepo(directory: string, name: string) {
  const cwd = NodePath.join(directory, name);
  await NodeFSP.mkdir(cwd);
  await git(cwd, "init", "--object-format=sha1");
  await NodeFSP.mkdir(NodePath.join(cwd, "docs"));
  await NodeFSP.writeFile(NodePath.join(cwd, "docs", "README.md"), `${name}\n`);
  await git(cwd, "add", ".");
  return { cwd, sha: await commit(cwd, name) };
}

describe("review worktrees", () => {
  it.effect("verifies local commits and reports only unavailable or invalid pins once", () =>
    Effect.gen(function* () {
      const directory = yield* testDirectory;
      const { cwd, sha } = yield* Effect.promise(() => createRepo(directory, "receiver"));
      const nonCommitShas = yield* Effect.promise(async () => {
        await git(
          cwd,
          "-c",
          "user.name=Review",
          "-c",
          "user.email=review@example.test",
          "-c",
          "tag.gpgSign=false",
          "tag",
          "-m",
          "review",
          "review",
        );
        return Promise.all([
          git(cwd, "rev-parse", "HEAD^{tree}"),
          git(cwd, "rev-parse", "refs/tags/review"),
        ]);
      });
      expect(yield* resolvePinnedReviewObjects({ cwd, requiredShas: [sha, sha] })).toEqual({
        ok: true,
      });
      expect(
        yield* resolvePinnedReviewObjects({
          cwd,
          requiredShas: [sha, ...nonCommitShas, unavailableSha, unavailableSha],
        }),
      ).toEqual({ ok: false, missingShas: [...nonCommitShas, unavailableSha] });
      expect(
        yield* resolvePinnedReviewObjects({ cwd, requiredShas: [sha, "HEAD", "HEAD"] }),
      ).toEqual({
        ok: false,
        missingShas: ["HEAD"],
      });
    }),
  );

  it.effect("can override object resolution for a validated request", () =>
    Effect.gen(function* () {
      const result = yield* resolvePinnedReviewObjects({
        cwd: "/unused-review-repo",
        requiredShas: [unavailableSha, unavailableSha],
      }).pipe(
        Effect.provideService(ReviewObjectResolver, ({ requiredShas }) =>
          Effect.succeed({ ok: false, missingShas: requiredShas }),
        ),
      );
      expect(result).toEqual({ ok: false, missingShas: [unavailableSha] });
    }),
  );

  it.effect("fetches pins only through own approved source IDs", () =>
    Effect.gen(function* () {
      const directory = yield* testDirectory;
      const [receiver, sender] = yield* Effect.promise(() =>
        Promise.all([createRepo(directory, "receiver"), createRepo(directory, "sender")]),
      );
      const approvedGitSources: Record<string, string> = Object.assign(
        Object.create({ inherited: sender.cwd }) as Record<string, string>,
        { sender: sender.cwd, unsafe: "ext::false", option: "--upload-pack=false" },
      );
      const input = {
        cwd: receiver.cwd,
        requiredShas: [receiver.sha, sender.sha],
        approvedGitSources,
      };
      expect(
        yield* resolvePinnedReviewObjects({
          ...input,
          fetchSourceIds: [sender.cwd, "inherited", "unsafe", "option"],
        }),
      ).toEqual({ ok: false, missingShas: [sender.sha] });
      expect(yield* resolvePinnedReviewObjects({ ...input, fetchSourceIds: ["sender"] })).toEqual({
        ok: true,
      });
      expect(yield* Effect.promise(() => git(receiver.cwd, "cat-file", "-t", sender.sha))).toBe(
        "commit",
      );
    }),
  );

  it.effect("resolves pins spread across approved sources that each hold only some", () =>
    Effect.gen(function* () {
      const directory = yield* testDirectory;
      const [receiver, sourceA, sourceB] = yield* Effect.promise(() =>
        Promise.all([
          createRepo(directory, "receiver"),
          createRepo(directory, "source-a"),
          createRepo(directory, "source-b"),
        ]),
      );
      expect(
        yield* resolvePinnedReviewObjects({
          cwd: receiver.cwd,
          requiredShas: [sourceA.sha, sourceB.sha],
          approvedGitSources: { "source-a": sourceA.cwd, "source-b": sourceB.cwd },
          fetchSourceIds: ["source-a", "source-b"],
        }),
      ).toEqual({ ok: true });
      for (const sha of [sourceA.sha, sourceB.sha]) {
        expect(yield* Effect.promise(() => git(receiver.cwd, "cat-file", "-t", sha))).toBe(
          "commit",
        );
      }
    }),
  );

  it.each([
    "",
    " leading",
    "trailing ",
    "embedded space",
    "line\nfeed",
    "nul\0byte",
    "ctrl\u0085",
    "-option",
    "eXt::false",
  ])("rejects unsafe approved Git sources (%j)", (url) => {
    expect(isSafeApprovedGitSourceUrl(url)).toBe(false);
  });

  it("accepts HTTPS, SSH and local Git sources", () => {
    expect(isSafeApprovedGitSourceUrl("https://example.test/team/repo.git")).toBe(true);
    expect(isSafeApprovedGitSourceUrl("git@example.test:team/repo.git")).toBe(true);
    expect(isSafeApprovedGitSourceUrl("/srv/repos/repo.git")).toBe(true);
  });

  it.effect.skipIf(windows)(
    "checks out the detached pin read-only without executing hooks or filters",
    () =>
      Effect.gen(function* () {
        const directory = yield* testDirectory;
        const { cwd, sha } = yield* Effect.promise(() => createRepo(directory, "source"));
        const external = NodePath.join(directory, "external.txt");
        const { commitSha, branches } = yield* Effect.promise(async () => {
          await NodeFSP.writeFile(external, "keep outside permissions\n");
          await NodeFSP.chmod(external, 0o640);
          await NodeFSP.symlink(external, NodePath.join(cwd, "linked.txt"));
          await NodeFSP.writeFile(NodePath.join(cwd, ".gitattributes"), "*.md filter=review\n");
          await NodeFSP.writeFile(
            NodePath.join(cwd, ".gitmodules"),
            '[submodule "nested"]\n\tpath = deps/nested\n\turl = ../unavailable\n',
          );
          await git(cwd, "add", ".");
          await git(cwd, "update-index", "--add", "--cacheinfo", `160000,${sha},deps/nested`);
          const commitSha = await commit(cwd, "review");
          await git(cwd, "config", "filter.review.smudge", "printf filtered");
          await git(cwd, "config", "filter.review.required", "true");
          await git(cwd, "config", "submodule.recurse", "true");
          await NodeFSP.writeFile(
            NodePath.join(cwd, ".git", "hooks", "post-checkout"),
            "#!/bin/sh\ntouch post-checkout-ran\n",
            { mode: 0o755 },
          );
          return { commitSha, branches: await git(cwd, "branch", "--list") };
        });

        const worktreesRoot = NodePath.join(directory, "worktrees");
        const { worktreePath } = yield* createDetachedReviewWorktree({
          repoRoot: cwd,
          commitSha,
          worktreesRoot,
          projectSlug: "../project",
          reviewId: "../../request",
        });
        yield* Effect.promise(async () => {
          expect(NodePath.relative(worktreesRoot, worktreePath).split(NodePath.sep)).toHaveLength(
            2,
          );
          expect(await git(worktreePath, "rev-parse", "HEAD")).toBe(commitSha);
          const branch = await git(
            worktreePath,
            "symbolic-ref",
            "--quiet",
            "--short",
            "HEAD",
          ).catch(() => null);
          expect(branch).toBeNull();
          expect(await git(cwd, "branch", "--list")).toBe(branches);
          for (const absent of ["post-checkout-ran", "deps/nested/.git"]) {
            await expect(NodeFSP.stat(NodePath.join(worktreePath, absent))).rejects.toHaveProperty(
              "code",
              "ENOENT",
            );
          }

          const readme = NodePath.join(worktreePath, "docs", "README.md");
          expect(await NodeFSP.readFile(readme, "utf8")).toBe("source\n");
          for (const target of [
            worktreePath,
            NodePath.dirname(readme),
            readme,
            NodePath.join(worktreePath, ".git"),
          ]) {
            expect((await NodeFSP.stat(target)).mode & 0o222).toBe(0);
          }
          if (process.getuid?.() !== 0) {
            await expect(NodeFSP.writeFile(readme, "no")).rejects.toHaveProperty("code", "EACCES");
          }
          expect((await NodeFSP.stat(external)).mode & 0o777).toBe(0o640);
        });

        yield* removeDetachedReviewWorktree({ repoRoot: cwd, worktreePath });
        yield* Effect.promise(async () => {
          await expect(NodeFSP.stat(worktreePath)).rejects.toHaveProperty("code", "ENOENT");
          expect(await git(cwd, "worktree", "list", "--porcelain")).not.toContain(worktreePath);
          expect((await NodeFSP.stat(external)).mode & 0o777).toBe(0o640);
        });
      }),
  );

  it.effect("leaves an explicitly writable checkout writable and removes its build output", () =>
    Effect.gen(function* () {
      const directory = yield* testDirectory;
      const { cwd, sha } = yield* Effect.promise(() => createRepo(directory, "receiver"));
      const { worktreePath } = yield* createDetachedReviewWorktree({
        repoRoot: cwd,
        commitSha: sha,
        worktreesRoot: NodePath.join(directory, "worktrees"),
        projectSlug: "receiver",
        reviewId: "writable",
        readOnly: false,
      });
      const missingCheckout = NodePath.join(directory, "unrelated");
      yield* Effect.promise(async () => {
        await git(cwd, "worktree", "add", "--detach", missingCheckout, sha);
        await NodeFSP.rename(missingCheckout, NodePath.join(directory, "unrelated-offline"));
        expect((await NodeFSP.stat(worktreePath)).mode & 0o200).toBe(0o200);
        const tracked = NodePath.join(worktreePath, "docs", "README.md");
        expect((await NodeFSP.stat(tracked)).mode & 0o200).toBe(0o200);
        await NodeFSP.writeFile(NodePath.join(worktreePath, "build-output"), "build complete\n");
        expect(await git(worktreePath, "rev-parse", "HEAD")).toBe(sha);
        expect(await git(worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* removeDetachedReviewWorktreeByPath(worktreePath, {
            cleanupScope: yield* Effect.scope,
          });
          yield* Effect.promise(async () => {
            await expect(NodeFSP.stat(worktreePath)).rejects.toHaveProperty("code", "ENOENT");
            const registered = await git(cwd, "worktree", "list", "--porcelain");
            expect(registered).not.toContain(worktreePath);
            expect(registered).toContain(missingCheckout);
          });
        }),
      );
      yield* Effect.promise(async () => {
        expect(await NodeFSP.readdir(NodePath.dirname(worktreePath))).toEqual([]);
      });
    }),
  );

  it.effect("cleans up failed creation and keeps any checkout already at that path", () =>
    Effect.gen(function* () {
      const directory = yield* testDirectory;
      const { cwd, sha } = yield* Effect.promise(() => createRepo(directory, "receiver"));
      const worktreesRoot = NodePath.join(directory, "worktrees");
      const input = {
        repoRoot: cwd,
        commitSha: sha,
        worktreesRoot,
        projectSlug: "project",
        reviewId: "request",
      };
      const expectedPath = NodePath.join(worktreesRoot, "project", "review-request");
      const createError = yield* Effect.flip(
        createDetachedReviewWorktree({ ...input, commitSha: unavailableSha }),
      );
      expect(createError.message).toBe("Could not create the review worktree.");
      yield* Effect.promise(async () => {
        await expect(NodeFSP.stat(expectedPath)).rejects.toHaveProperty("code", "ENOENT");
      });

      const { worktreePath } = yield* createDetachedReviewWorktree(input);
      const collisionError = yield* Effect.flip(createDetachedReviewWorktree(input));
      expect(collisionError.message).toBe("Could not reserve a path for the review worktree.");
      expect(yield* Effect.promise(() => git(worktreePath, "rev-parse", "HEAD"))).toBe(sha);
      // Removal by path alone refuses anything but a linked checkout rooted at that path.
      for (const notReview of [cwd, NodePath.join(worktreePath, "docs")]) {
        const refused = yield* Effect.flip(removeDetachedReviewWorktreeByPath(notReview));
        expect(refused.message).toBe("Could not locate the review worktree.");
      }
      yield* removeDetachedReviewWorktreeByPath(worktreePath);
      yield* Effect.promise(async () => {
        await expect(NodeFSP.stat(worktreePath)).rejects.toHaveProperty("code", "ENOENT");
        expect(await git(cwd, "worktree", "list", "--porcelain")).not.toContain(worktreePath);
        expect(await git(cwd, "rev-parse", "HEAD")).toBe(sha);
      });
    }),
  );

  it.effect.skipIf(windows)(
    "removes by path only an unlocked, detached review checkout at its pin",
    () =>
      Effect.gen(function* () {
        const directory = yield* testDirectory;
        const { cwd, sha } = yield* Effect.promise(() => createRepo(directory, "receiver"));
        const { worktreePath } = yield* createDetachedReviewWorktree({
          repoRoot: cwd,
          commitSha: sha,
          worktreesRoot: NodePath.join(directory, "worktrees"),
          projectSlug: "project",
          reviewId: "request",
        });
        const branched = NodePath.join(directory, "review-branched");
        const kept = yield* Effect.promise(async () => {
          await git(cwd, "worktree", "add", "-q", "-b", "review-branched", branched);
          await NodeFSP.writeFile(NodePath.join(branched, "uncommitted.txt"), "keep\n");
          await git(cwd, "worktree", "lock", "--reason", "in use", worktreePath);
          return [worktreePath, branched];
        });
        const registered = () => git(cwd, "worktree", "list", "--porcelain");
        const refusals = [
          removeDetachedReviewWorktreeByPath(worktreePath, { expectedCommitSha: sha }),
          removeDetachedReviewWorktreeByPath(branched),
        ];
        for (const refusal of refusals) {
          expect((yield* Effect.flip(refusal)).message).toBe(
            "Could not verify the review worktree.",
          );
        }
        yield* Effect.promise(() => git(cwd, "worktree", "unlock", worktreePath));
        const wrongPin = yield* Effect.flip(
          removeDetachedReviewWorktreeByPath(worktreePath, { expectedCommitSha: unavailableSha }),
        );
        expect(wrongPin.message).toBe("Could not verify the review worktree.");
        yield* Effect.promise(async () => {
          for (const path of kept) expect(await registered()).toContain(path);
          expect(await git(worktreePath, "rev-parse", "HEAD")).toBe(sha);
          expect((await NodeFSP.stat(worktreePath)).mode & 0o222).toBe(0);
          expect(await NodeFSP.readFile(NodePath.join(branched, "uncommitted.txt"), "utf8")).toBe(
            "keep\n",
          );
        });

        yield* removeDetachedReviewWorktreeByPath(worktreePath, { expectedCommitSha: sha });
        yield* Effect.promise(async () => {
          await expect(NodeFSP.stat(worktreePath)).rejects.toHaveProperty("code", "ENOENT");
          expect(await registered()).not.toContain(worktreePath);
          expect(await registered()).toContain(branched);
        });
      }),
  );

  it.effect.skipIf(windows)("refuses a project directory symlink", () =>
    Effect.gen(function* () {
      const directory = yield* testDirectory;
      const { cwd, sha } = yield* Effect.promise(() => createRepo(directory, "receiver"));
      const worktreesRoot = NodePath.join(directory, "worktrees");
      const outside = NodePath.join(directory, "outside");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(worktreesRoot);
        await NodeFSP.mkdir(outside);
        await NodeFSP.symlink(outside, NodePath.join(worktreesRoot, "project"));
      });
      const error = yield* Effect.flip(
        createDetachedReviewWorktree({
          repoRoot: cwd,
          commitSha: sha,
          worktreesRoot,
          projectSlug: "project",
          reviewId: "request",
        }),
      );
      expect(error.message).toBe("Could not reserve a path for the review worktree.");
      expect(yield* Effect.promise(() => NodeFSP.readdir(outside))).toEqual([]);
    }),
  );

  it.effect.skipIf(windows)(
    "force-removes a read-only worktree through the driver that owns it",
    () =>
      Effect.gen(function* () {
        const directory = yield* testDirectory;
        const [receiver, other] = yield* Effect.promise(() =>
          Promise.all([createRepo(directory, "receiver"), createRepo(directory, "other")]),
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const { worktreePath } = yield* createDetachedReviewWorktree({
          repoRoot: receiver.cwd,
          commitSha: receiver.sha,
          worktreesRoot: NodePath.join(directory, "worktrees"),
          projectSlug: "project",
          reviewId: "request",
        });
        yield* Effect.flip(
          driver.removeWorktree({ cwd: other.cwd, path: worktreePath, force: true }),
        );
        const permissions = yield* Effect.promise(() => NodeFSP.stat(worktreePath));
        expect(permissions.mode & 0o222).toBe(0);
        yield* driver.removeWorktree({ cwd: receiver.cwd, path: worktreePath, force: true });
        yield* Effect.promise(async () => {
          await expect(NodeFSP.stat(worktreePath)).rejects.toHaveProperty("code", "ENOENT");
          expect(await git(receiver.cwd, "worktree", "list", "--porcelain")).not.toContain(
            worktreePath,
          );
        });
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "review-driver-" })),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );
});
