// @effect-diagnostics nodeBuiltinImport:off -- Spies on node:fs/promises.open to test mid-open cancellation.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ClaudeSubagentUsage, readClaudeSubagentUsage } from "./claudeSubagentUsage.ts";
import { parseClaudeAssistant } from "./Drivers/claudeUsage.ts";

vi.mock("node:fs/promises", { spy: true });

it("deduplicates executor and advisor copies independently and retains observed zero cache usage", () => {
  const usage = new ClaudeSubagentUsage();
  const record = (input: {
    readonly uuid: string;
    readonly message: { readonly id?: string; readonly usage: object };
  }) => {
    const assistant = parseClaudeAssistant(
      { type: "assistant", message: { model: "executor", ...input.message } },
      input.uuid,
    );
    if (assistant === undefined) throw new Error("Missing assistant usage");
    return usage.record(assistant);
  };
  const copy = (uuid: string, input: number, output: number, advisorOutput: number) =>
    record({
      uuid,
      message: {
        id: "api-message",
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: 0,
          iterations: [
            { type: "message", input_tokens: 100 },
            {
              type: "advisor_message",
              model: "advisor",
              input_tokens: 3,
              output_tokens: advisorOutput,
            },
          ],
        },
      },
    });
  expect(copy("frame-a", 5, 2, 8)).toBe(true);
  expect(copy("frame-b", 4, 7, 6)).toBe(true);
  expect(copy("frame-c", 4, 6, 6)).toBe(false);
  expect(record({ uuid: "fallback", message: { usage: { output_tokens: 2 } } })).toBe(true);
  expect(record({ uuid: "fallback", message: { usage: { output_tokens: 1 } } })).toBe(false);
  expect(usage.executedModel).toBe("executor");
  expect(usage.tokenUsage).toEqual({
    inputTokens: 8,
    cachedInputTokens: 0,
    outputTokens: 17,
    includedInParentTurnUsage: true,
  });
});

it("promotes an unkeyed live copy and folds late unkeyed copies into the known request", () => {
  const usage = new ClaudeSubagentUsage();
  for (const [requestId, input, output] of [
    [undefined, 5, 2],
    ["req-1", 4, 7],
    [undefined, 4, 6],
    ["req-1", 5, 8],
    ["req-2", 3, 5],
  ] as const) {
    const assistant = parseClaudeAssistant({
      type: "assistant",
      requestId,
      message: {
        id: "shared",
        model: " executor ",
        usage: { input_tokens: input, output_tokens: output },
      },
    });
    if (assistant === undefined) throw new Error("Missing assistant usage");
    usage.record(assistant);
  }
  expect(usage.executedModel).toBe("executor");
  expect(usage.tokenUsage).toEqual({
    inputTokens: 8,
    outputTokens: 13,
    includedInParentTurnUsage: true,
  });
});

it.each([
  [{ input_tokens: Number.MAX_SAFE_INTEGER + 1 }],
  [{ output_tokens: Number.MAX_SAFE_INTEGER + 1 }],
  [{ cache_read_input_tokens: Number.MAX_SAFE_INTEGER + 1 }],
  [{ cache_creation_input_tokens: Number.MAX_SAFE_INTEGER + 1 }],
  [{ input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 1 }],
  [{ output_tokens: Number.MAX_SAFE_INTEGER }, { output_tokens: 1 }],
])("drops unsafe usage totals for %j", (...copies) => {
  const usage = new ClaudeSubagentUsage();
  for (const [index, copy] of copies.entries()) {
    const assistant = parseClaudeAssistant({
      type: "assistant",
      message: { id: `message-${index}`, model: "executor", usage: copy },
    });
    if (assistant === undefined) throw new Error("Missing assistant usage");
    usage.record(assistant);
  }
  expect(usage.tokenUsage).toBeUndefined();
});

it.effect("resumes a capped scan in an oversized line and incrementally reads appended usage", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configDir = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(configDir, "subagents");
    yield* fs.makeDirectory(dir);
    const transcript = path.join(dir, "agent-child.jsonl");
    const line = (id: string, model: string, output: number, padding = "") =>
      JSON.stringify({
        type: "assistant",
        message: { id, model, usage: { output_tokens: output }, padding },
      });
    yield* fs.writeFileString(
      transcript,
      [
        line("first", "child-first", 2),
        line("oversized", "invalid-model", 100, "x".repeat(16 * 1024 * 1024)),
        "{malformed",
        line("latest", "child-latest", 5),
      ].join("\n"),
    );
    const read = Effect.promise((signal) => readClaudeSubagentUsage(transcript, configDir, signal));
    expect(yield* read).toMatchObject({
      executedModel: "child-first",
      tokenUsage: { inputTokens: 0, outputTokens: 2, includedInParentTurnUsage: true },
      complete: false,
    });
    expect(yield* read).toMatchObject({
      executedModel: "child-latest",
      tokenUsage: { inputTokens: 0, outputTokens: 7, includedInParentTurnUsage: true },
      complete: false,
    });
    yield* fs.writeFileString(transcript, "\n" + line("new", "child-latest", 3), { flag: "a" });
    expect(yield* read).toMatchObject({
      executedModel: "child-latest",
      tokenUsage: { inputTokens: 0, outputTokens: 10, includedInParentTurnUsage: true },
      complete: false,
    });
    yield* fs.writeFileString(transcript, line("shorter", "child-latest", 1));
    expect(yield* read).toMatchObject({
      executedModel: "child-latest",
      tokenUsage: { inputTokens: 0, outputTokens: 1, includedInParentTurnUsage: true },
      complete: true,
    });
    // Rewriting an oversized file in place to a larger valid file on the same inode must reset the cache.
    yield* fs.writeFileString(
      transcript,
      [
        line("first", "child-first", 2),
        line("oversized", "invalid-model", 100, "x".repeat(4 * 1024 * 1024 + 64)),
      ].join("\n") + "\n",
    );
    expect(yield* read).toMatchObject({
      executedModel: "child-first",
      tokenUsage: { inputTokens: 0, outputTokens: 2, includedInParentTurnUsage: true },
      complete: false,
    });
    yield* fs.writeFileString(
      transcript,
      [
        line("first", "child-first", 2),
        line("replaced-a", "child-rebuilt", 4, "a".repeat(3 * 1024 * 1024)),
        line("replaced-b", "child-rebuilt", 6, "b".repeat(3 * 1024 * 1024)),
      ].join("\n") + "\n",
    );
    expect(yield* read).toMatchObject({
      executedModel: "child-rebuilt",
      tokenUsage: { inputTokens: 0, outputTokens: 12, includedInParentTurnUsage: true },
      complete: true,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "marks transcripts with malformed lines incomplete and evicts cache on mid-file rewrites and aborts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped();
      const dir = path.join(configDir, "subagents");
      yield* fs.makeDirectory(dir);
      const transcript = path.join(dir, "agent-malformed.jsonl");
      const line = (id: string, output: number, padding = "") =>
        JSON.stringify({
          type: "assistant",
          message: { id, model: "executor", usage: { output_tokens: output }, padding },
        });
      yield* fs.writeFileString(transcript, ["{malformed", line("valid", 5)].join("\n") + "\n");
      const read = (signal?: AbortSignal) =>
        Effect.promise((effectSignal) =>
          readClaudeSubagentUsage(transcript, configDir, signal ?? effectSignal),
        );
      expect(yield* read()).toMatchObject({
        executedModel: "executor",
        tokenUsage: { inputTokens: 0, outputTokens: 5, includedInParentTurnUsage: true },
        complete: false,
      });

      const rewritten = path.join(dir, "agent-rewrite.jsonl");
      const readRewritten = (signal?: AbortSignal) =>
        Effect.promise((effectSignal) =>
          readClaudeSubagentUsage(rewritten, configDir, signal ?? effectSignal),
        );
      const head = line("head", 1, "h".repeat(80));
      const tail = line("tail", 2, "t".repeat(80));
      yield* fs.writeFileString(rewritten, [head, line("mid", 100), tail].join("\n") + "\n");
      expect(yield* readRewritten()).toMatchObject({
        tokenUsage: { inputTokens: 0, outputTokens: 103, includedInParentTurnUsage: true },
        complete: true,
      });
      yield* fs.writeFileString(
        rewritten,
        [head, line("mid", 900), tail, line("extra", 5)].join("\n") + "\n",
      );
      expect(yield* readRewritten(AbortSignal.abort())).toBeUndefined();
      expect(yield* readRewritten()).toMatchObject({
        tokenUsage: { inputTokens: 0, outputTokens: 908, includedInParentTurnUsage: true },
        complete: true,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("returns undefined cleanly when cancelled while opening a transcript", async () => {
  const configDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "claude-usage-open-"));
  try {
    const dir = NodePath.join(configDir, "subagents");
    const transcript = NodePath.join(dir, "agent-open-abort.jsonl");
    await NodeFSP.mkdir(dir);
    await NodeFSP.writeFile(
      transcript,
      JSON.stringify({
        type: "assistant",
        message: { id: "m1", model: "executor", usage: { output_tokens: 5 } },
      }) + "\n",
    );
    const controller = new AbortController();
    const { open: realOpen } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
    let closeCalls = 0;
    const spy = vi.spyOn(NodeFSP, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        closeCalls += 1;
        return realClose();
      });
      controller.abort();
      return handle;
    });
    try {
      const result = await readClaudeSubagentUsage(transcript, configDir, controller.signal);
      expect(controller.signal.aborted).toBe(true);
      expect(closeCalls).toBe(1);
      expect(result).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(await readClaudeSubagentUsage(transcript, configDir)).toMatchObject({
      executedModel: "executor",
      tokenUsage: { inputTokens: 0, outputTokens: 5, includedInParentTurnUsage: true },
      complete: true,
    });
  } finally {
    await NodeFSP.rm(configDir, { recursive: true, force: true });
  }
});

it("requires matching request ids and per-channel token coverage when comparing disk against live", () => {
  const record = (
    target: ClaudeSubagentUsage,
    requestId: string | undefined,
    usage: Record<string, number>,
  ) => {
    const assistant = parseClaudeAssistant({
      type: "assistant",
      ...(requestId === undefined ? {} : { requestId }),
      message: { id: "shared-msg", model: "executor", usage },
    });
    if (assistant === undefined) throw new Error("Missing assistant usage");
    target.record(assistant);
  };

  const diskReq1 = new ClaudeSubagentUsage("transcript");
  record(diskReq1, "req-1", { input_tokens: 10, output_tokens: 10 });
  const liveReq2 = new ClaudeSubagentUsage("live");
  record(liveReq2, "req-2", { input_tokens: 1, output_tokens: 1 });
  expect(liveReq2.isCoveredBy(diskReq1.coveredCopiesSnapshot())).toBe(false);

  const diskMixed = new ClaudeSubagentUsage("transcript");
  record(diskMixed, "req-1", { input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 5 });
  const liveUncached = new ClaudeSubagentUsage("live");
  record(liveUncached, "req-1", { input_tokens: 5, output_tokens: 5 });
  expect(liveUncached.isCoveredBy(diskMixed.coveredCopiesSnapshot())).toBe(false);

  const diskComplete = new ClaudeSubagentUsage("transcript");
  record(diskComplete, "req-1", { input_tokens: 5, cache_read_input_tokens: 3, output_tokens: 5 });
  expect(liveUncached.isCoveredBy(diskComplete.coveredCopiesSnapshot())).toBe(true);

  // Unkeyed live records must not synthesize maxima across multiple disk requests or match ambiguously.
  const diskSplit = new ClaudeSubagentUsage("transcript");
  record(diskSplit, "req-1", { input_tokens: 10, output_tokens: 1 });
  record(diskSplit, "req-2", { input_tokens: 1, output_tokens: 10 });
  const liveUnkeyed = new ClaudeSubagentUsage("live");
  record(liveUnkeyed, undefined, { input_tokens: 10, output_tokens: 10 });
  expect(liveUnkeyed.isCoveredBy(diskSplit.coveredCopiesSnapshot())).toBe(false);

  const diskAmbiguous = new ClaudeSubagentUsage("transcript");
  record(diskAmbiguous, "req-1", { input_tokens: 10, output_tokens: 10 });
  record(diskAmbiguous, "req-2", { input_tokens: 10, output_tokens: 10 });
  expect(liveUnkeyed.isCoveredBy(diskAmbiguous.coveredCopiesSnapshot())).toBe(false);

  // One unkeyed disk record must not satisfy two distinct live requests sharing a message id.
  const diskSingleUnkeyed = new ClaudeSubagentUsage("transcript");
  record(diskSingleUnkeyed, undefined, { input_tokens: 10, output_tokens: 10 });
  const liveTwoRequests = new ClaudeSubagentUsage("live");
  record(liveTwoRequests, "req-1", { input_tokens: 10, output_tokens: 10 });
  record(liveTwoRequests, "req-2", { input_tokens: 10, output_tokens: 10 });
  expect(liveTwoRequests.isCoveredBy(diskSingleUnkeyed.coveredCopiesSnapshot())).toBe(false);
});

it("keeps live request aliases bounded by the retained key budget", () => {
  const usage = new ClaudeSubagentUsage("live");
  const push = (id: string, requestId: string | undefined, output: number) => {
    const assistant = parseClaudeAssistant({
      type: "assistant",
      ...(requestId === undefined ? {} : { requestId }),
      message: { id, model: "executor", usage: { output_tokens: output } },
    });
    if (assistant === undefined) throw new Error("Missing assistant usage");
    usage.record(assistant);
  };
  for (let index = 0; index < 4096; index += 1) {
    push(`msg-${index}`, `req-${index}`, 1);
  }
  // A rejected new request for an already-retained message id must not overwrite its alias.
  push("msg-0", "req-rejected", 99);
  expect(usage.keyBudgetExceeded).toBe(true);
  expect(usage.tokenUsage?.outputTokens).toBe(4096);
  // A late unkeyed frame for msg-0 still resolves to retained req-0 instead of rejected req-rejected.
  push("msg-0", undefined, 5);
  expect(usage.tokenUsage).toEqual({
    inputTokens: 0,
    outputTokens: 4100,
    includedInParentTurnUsage: true,
  });
});

it.effect(
  "rejects transcript symlinks and intermediate directories outside the config directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped();
      const outsideDir = yield* fs.makeTempDirectoryScoped();
      const dir = path.join(configDir, "subagents");
      const transcript = path.join(dir, "agent-child.jsonl");
      const link = path.join(dir, "agent-link.jsonl");
      const relocatedDir = path.join(configDir, "relocated");
      const internalAliasDir = path.join(configDir, "alias-subagents");
      yield* fs.makeDirectory(dir);
      yield* fs.writeFileString(transcript, "{}\n");
      yield* fs.symlink(transcript, link);
      yield* fs.symlink(dir, internalAliasDir);
      yield* fs.writeFileString(path.join(outsideDir, "agent-child.jsonl"), "{}\n");
      yield* fs.symlink(outsideDir, relocatedDir);
      expect(
        yield* Effect.promise((signal) => readClaudeSubagentUsage(link, configDir, signal)),
      ).toBeUndefined();
      expect(
        yield* Effect.promise((signal) =>
          readClaudeSubagentUsage(path.join(relocatedDir, "agent-child.jsonl"), configDir, signal),
        ),
      ).toBeUndefined();
      expect(
        yield* Effect.promise((signal) =>
          readClaudeSubagentUsage(
            path.join(internalAliasDir, "agent-child.jsonl"),
            configDir,
            signal,
          ),
        ),
      ).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("marks a transcript that exceeds the retained request budget incomplete", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configDir = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(configDir, "subagents");
    const transcript = path.join(dir, "agent-child.jsonl");
    yield* fs.makeDirectory(dir);
    yield* fs.writeFileString(
      transcript,
      Array.from({ length: 4097 }, (_, index) =>
        JSON.stringify({
          type: "assistant",
          requestId: `request-${index}`,
          message: { id: "shared", model: "executor", usage: { output_tokens: 1 } },
        }),
      ).join("\n"),
    );
    expect(
      yield* Effect.promise((signal) => readClaudeSubagentUsage(transcript, configDir, signal)),
    ).toMatchObject({
      executedModel: "executor",
      tokenUsage: { inputTokens: 0, outputTokens: 4096, includedInParentTurnUsage: true },
      complete: false,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
