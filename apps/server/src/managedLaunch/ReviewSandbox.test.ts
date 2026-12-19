// oxlint-disable effecttsgo/node-builtin-import -- Verify the real Linux mount and network namespaces with a local fixture.
import { describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import {
  probeDocsOpenspecSandbox,
  ReviewSandboxProbe,
  runSandboxedOpenspecValidate,
  validateOpenspecArgs,
} from "./ReviewSandbox.ts";

const probeArgs = [
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--tmpfs",
  "/tmp",
  "--unshare-net",
  "--new-session",
  "--die-with-parent",
  "--",
  "/bin/true",
];
const linuxSandboxAvailable =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeChildProcess.spawnSync("bwrap", probeArgs, { timeout: 5_000 }).status === 0;

afterEach(() => vi.unstubAllEnvs());

describe("validateOpenspecArgs", () => {
  it.each([
    { args: [] },
    { args: ["--specs", "--strict", "--json"] },
    { args: ["--changes", "--all", "--no-interactive"] },
    { args: ["--change", "add-review", "--type", "change", "review_v1.0"] },
  ])("accepts allowlisted arguments $args", ({ args }) => {
    expect(validateOpenspecArgs(args)).toEqual({ ok: true, args });
  });

  it.each(
    [
      ["--unknown"],
      ["--"],
      ["--change"],
      ["--change", "--all"],
      ["--type=change"],
      ["--type", "../change"],
      ["--change", "name..name"],
      ["one", "two"],
      ["."],
      [".."],
      ["/absolute"],
      ["folder/item"],
      ["folder\\item"],
      ["two words"],
      ["item;echo"],
      ["name\0"],
      ["name\n"],
      ["a".repeat(129)],
    ].map((args) => ({ args })),
  )("rejects unsafe arguments $args", ({ args }) => {
    expect(validateOpenspecArgs(args)).toMatchObject({ ok: false });
  });

  it.effect("rejects bad arguments before attempting to open a worktree", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        runSandboxedOpenspecValidate({
          worktreePath: "/missing-review-worktree",
          args: ["--unknown"],
        }),
      );
      expect(error.message).toBe("Unsupported OpenSpec option or item name.");
    }),
  );
});

it.effect("honors deterministic sandbox probe overrides", () =>
  Effect.gen(function* () {
    vi.stubEnv("PATH", "");
    for (const available of [true, false]) {
      const result = yield* probeDocsOpenspecSandbox().pipe(
        Effect.provideService(ReviewSandboxProbe, () => Effect.succeed(available)),
      );
      expect(result).toBe(available);
    }
  }),
);

it.effect("fails the live probe when tools cannot be located", () =>
  Effect.gen(function* () {
    vi.stubEnv("PATH", "");
    expect(yield* probeDocsOpenspecSandbox()).toBe(false);
  }),
);

describe.skipIf(!linuxSandboxAvailable)("live OpenSpec sandbox", () => {
  let worktreePath: string;

  beforeEach(async () => {
    worktreePath = await NodeFSP.realpath(await NodeFSP.mkdtemp("/tmp/review-sandbox-"));
    vi.stubEnv("PATH", [worktreePath, process.env.PATH].join(NodePath.delimiter));
  });

  afterEach(async () => {
    await NodeFSP.rm(worktreePath, { recursive: true, force: true });
  });

  const writeOpenspec = (script: string) =>
    Effect.promise(() =>
      NodeFSP.writeFile(
        NodePath.join(worktreePath, "openspec"),
        `#!${process.execPath}\n${script}\n`,
        { mode: 0o755 },
      ),
    );

  it.effect("passes the live probe when both executables work", () =>
    Effect.gen(function* () {
      yield* writeOpenspec('process.exit(process.argv[2] === "--version" ? 0 : 1);');
      expect(yield* probeDocsOpenspecSandbox()).toBe(true);
    }),
  );

  it.effect(
    "cannot write to the checkout or reach a host listener and sees only the allowed environment",
    () =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeNet.Server>((resolve, reject) => {
                const server = NodeNet.createServer((socket) => socket.end());
                server.once("error", reject);
                server.listen(0, "127.0.0.1", () => resolve(server));
              }),
          ),
          (server) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve, reject) =>
                  server.close((error) => (error ? reject(error) : resolve())),
                ),
            ),
        );
        const address = server.address();
        if (address === null || typeof address === "string")
          throw new Error("Missing test listener port");
        vi.stubEnv("PWD", "/host");
        for (const name of [
          "T3_AUTH_TOKEN",
          "T3CODE_SECRET",
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "AWS_SECRET_ACCESS_KEY",
          "ANTHROPIC_API_KEY",
          "OPENAI_API_KEY",
          "BWS_ACCESS_TOKEN",
          "OTHER_SECRET",
        ]) {
          vi.stubEnv(name, "test-secret");
        }
        const writableFile = NodePath.join(worktreePath, "writable.txt");
        yield* Effect.promise(() => NodeFSP.writeFile(writableFile, "original"));
        yield* writeOpenspec(`
const fs = require("node:fs");
const net = require("node:net");
let writeError;
try {
  fs.writeFileSync("writable.txt", "modified");
} catch (error) {
  writeError = error.code;
}
const finish = (connected) => console.log(JSON.stringify({
  argv: process.argv.slice(2), writeError, connected,
  envKeys: Object.keys(process.env).sort(), pwd: process.env.PWD,
}));
const socket = net.connect(${address.port}, "127.0.0.1");
socket.once("connect", () => { socket.destroy(); finish(true); });
socket.once("error", () => finish(false));
`);
        const result = yield* runSandboxedOpenspecValidate({
          worktreePath,
          args: ["--specs", "--strict"],
        });
        expect(result).toMatchObject({ exitCode: 0, stderr: "", truncated: false });
        expect(JSON.parse(result.stdout)).toEqual({
          argv: ["validate", "--specs", "--strict"],
          writeError: "EROFS",
          connected: false,
          envKeys: ["HOME", "LANG", "LC_ALL", "NO_COLOR", "PATH", "PWD", "TMPDIR"],
          pwd: worktreePath,
        });
        expect(yield* Effect.promise(() => NodeFSP.readFile(writableFile, "utf8"))).toBe(
          "original",
        );
      }),
  );

  it.effect("truncates each stream independently and preserves the command exit code", () =>
    Effect.gen(function* () {
      yield* writeOpenspec(`
process.stdout.write("é".repeat(40000));
process.stderr.write("x".repeat(70000));
process.exitCode = 3;
`);
      const result = yield* runSandboxedOpenspecValidate({ worktreePath, args: [] });
      expect(result).toMatchObject({ exitCode: 3, truncated: true });
      for (const output of [result.stdout, result.stderr]) {
        expect(NodeBuffer.Buffer.byteLength(output)).toBeLessThanOrEqual(64 * 1024);
        expect(output).toMatch(/\[truncated\]$/);
      }
    }),
  );

  it.effect("terminates validation when its timeout expires", () =>
    Effect.gen(function* () {
      yield* writeOpenspec("setInterval(() => {}, 1_000);");
      const result = yield* runSandboxedOpenspecValidate({
        worktreePath,
        args: [],
        timeoutMs: 200,
      });
      expect(result.exitCode).toBe(124);
    }),
  );
});
