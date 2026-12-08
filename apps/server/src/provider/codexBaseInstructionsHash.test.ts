import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { readCodexBaseInstructionsHash } from "./codexBaseInstructionsHash.ts";

const sessionMeta = (text: string) =>
  JSON.stringify({ type: "session_meta", payload: { base_instructions: { text } } });

describe("readCodexBaseInstructionsHash", () => {
  it.effect.each([
    {
      name: "normalizes whitespace and stops at session_meta after a leading event",
      contents: `{"type":"event_msg"}\n${sessionMeta(" \tKeep\u0085instructions\r\n consistent. ")}\n{bad json`,
      expected: "3c8589a2db0ffee7a9fef66324d398bfab74cfd8568055dbbaa08578d5316a0d",
    },
    { name: "returns undefined for a missing file", contents: undefined, expected: undefined },
    {
      name: "returns undefined for empty base instructions",
      contents: sessionMeta(" \n\t "),
      expected: undefined,
    },
    {
      name: "returns undefined for malformed JSON before session_meta",
      contents: `{bad json\n${sessionMeta("Instructions")}`,
      expected: undefined,
    },
    {
      name: "ignores session_meta beyond the 512 KiB read limit",
      contents: `${JSON.stringify({ type: "event_msg", payload: "x".repeat(512 * 1024) })}\n${sessionMeta("Instructions")}`,
      expected: undefined,
    },
  ])("$name", ({ contents, expected }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const rollout = path.join(directory, "rollout.jsonl");
      if (contents !== undefined) yield* fs.writeFileString(rollout, contents);

      assert.strictEqual(yield* readCodexBaseInstructionsHash(rollout), expected);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "times out stalled opens, coalesces duplicate paths, and caps concurrent native reads",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* realFs.makeTempDirectoryScoped();
        const rollout1 = path.join(directory, "stalled-1.jsonl");
        const rollout2 = path.join(directory, "stalled-2.jsonl");
        const rollout3 = path.join(directory, "stalled-3.jsonl");
        yield* realFs.writeFileString(rollout1, sessionMeta("One"));
        yield* realFs.writeFileString(rollout2, sessionMeta("Two"));
        yield* realFs.writeFileString(rollout3, sessionMeta("Three"));

        const releaseOpens = yield* Deferred.make<void>();
        const open1Started = yield* Deferred.make<void>();
        const open2Started = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(releaseOpens, undefined).pipe(Effect.asVoid),
        );
        const noopFs = FileSystem.makeNoop({});
        const openCounts = new Map<string, number>();
        const stalledFs = FileSystem.makeNoop({
          stat: (target) => realFs.stat(target),
          open: (target) =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                openCounts.set(target, (openCounts.get(target) ?? 0) + 1);
                if (target === rollout1) yield* Deferred.succeed(open1Started, undefined);
                if (target === rollout2) yield* Deferred.succeed(open2Started, undefined);
                yield* Deferred.await(releaseOpens);
                return yield* noopFs.open(target);
              }),
            ),
        });

        let timedOut1 = false;
        let timedOut1Dup = false;
        const read1 = yield* readCodexBaseInstructionsHash(rollout1, {
          onTimeout: () => {
            timedOut1 = true;
          },
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, stalledFs),
          Effect.forkChild({ startImmediately: true }),
        );
        const read1Dup = yield* readCodexBaseInstructionsHash(rollout1, {
          onTimeout: () => {
            timedOut1Dup = true;
          },
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, stalledFs),
          Effect.forkChild({ startImmediately: true }),
        );
        const read2 = yield* readCodexBaseInstructionsHash(rollout2).pipe(
          Effect.provideService(FileSystem.FileSystem, stalledFs),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(open1Started);
        yield* Deferred.await(open2Started);
        // Third distinct path is rejected immediately while two native reads are still pinned.
        assert.isUndefined(
          yield* readCodexBaseInstructionsHash(rollout3).pipe(
            Effect.provideService(FileSystem.FileSystem, stalledFs),
          ),
        );
        assert.strictEqual(openCounts.get(rollout1), 1);
        assert.strictEqual(openCounts.get(rollout2), 1);
        assert.strictEqual(openCounts.get(rollout3) ?? 0, 0);

        assert.isUndefined(read1.pollUnsafe());
        yield* TestClock.adjust("500 millis");
        assert.isUndefined(yield* Fiber.join(read1));
        assert.isUndefined(yield* Fiber.join(read1Dup));
        assert.isUndefined(yield* Fiber.join(read2));
        assert.isTrue(timedOut1);
        assert.isTrue(timedOut1Dup);

        // Timed-out native operations keep their slots until the underlying callback finishes.
        assert.isUndefined(
          yield* readCodexBaseInstructionsHash(rollout3).pipe(
            Effect.provideService(FileSystem.FileSystem, stalledFs),
          ),
        );
        assert.strictEqual(openCounts.get(rollout3) ?? 0, 0);

        // Once the stalled opens unwind, native read slots are reclaimed for healthy rollouts.
        yield* Deferred.succeed(releaseOpens, undefined);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isDefined(yield* readCodexBaseInstructionsHash(rollout3));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("holds the native read slot when an interruptible stat stalls past the timeout", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* realFs.makeTempDirectoryScoped();
      const rollout1 = path.join(directory, "stalled-stat-1.jsonl");
      const rollout2 = path.join(directory, "stalled-stat-2.jsonl");
      const rollout3 = path.join(directory, "stalled-stat-3.jsonl");
      yield* realFs.writeFileString(rollout3, sessionMeta("Three"));

      const releaseStats = yield* Deferred.make<void>();
      const stat1Started = yield* Deferred.make<void>();
      const stat2Started = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(releaseStats, undefined).pipe(Effect.asVoid),
      );
      const noopFs = FileSystem.makeNoop({});
      let stat3Calls = 0;
      const stalledStatFs = FileSystem.makeNoop({
        stat: (target) =>
          Effect.gen(function* () {
            if (target === rollout1) yield* Deferred.succeed(stat1Started, undefined);
            if (target === rollout2) yield* Deferred.succeed(stat2Started, undefined);
            if (target === rollout3) stat3Calls += 1;
            yield* Deferred.await(releaseStats);
            return yield* noopFs.stat(target);
          }),
      });

      const read1 = yield* readCodexBaseInstructionsHash(rollout1).pipe(
        Effect.provideService(FileSystem.FileSystem, stalledStatFs),
        Effect.forkChild({ startImmediately: true }),
      );
      const read2 = yield* readCodexBaseInstructionsHash(rollout2).pipe(
        Effect.provideService(FileSystem.FileSystem, stalledStatFs),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(stat1Started);
      yield* Deferred.await(stat2Started);

      yield* TestClock.adjust("500 millis");
      assert.isUndefined(yield* Fiber.join(read1));
      assert.isUndefined(yield* Fiber.join(read2));

      // Even after caller timeouts, the two stalled stat callbacks still occupy both slots.
      assert.isUndefined(
        yield* readCodexBaseInstructionsHash(rollout3).pipe(
          Effect.provideService(FileSystem.FileSystem, stalledStatFs),
        ),
      );
      assert.strictEqual(stat3Calls, 0);

      yield* Deferred.succeed(releaseStats, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isDefined(yield* readCodexBaseInstructionsHash(rollout3));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("skips FIFOs without opening or timing out", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped();
      const fifoPath = path.join(directory, "rollout.fifo");
      assert.strictEqual(yield* spawner.exitCode(ChildProcess.make("mkfifo", [fifoPath])), 0);
      let timedOut = false;

      assert.isUndefined(
        yield* readCodexBaseInstructionsHash(fifoPath, {
          onTimeout: () => {
            timedOut = true;
          },
        }),
      );
      assert.isFalse(timedOut);
      assert.strictEqual((yield* fs.stat(fifoPath)).type, "FIFO");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
