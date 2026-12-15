import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";

// Claude Code uses this model for local placeholders that never reached the API.
export const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

/**
 * Claude Code repeats a message's `dedupeKey` for each assistant content block.
 * Subagent blocks can progress from stream-start to final usage, so callers
 * must count each key once using the maximum of each token channel.
 */
export function parseClaudeLine(line: string): readonly UsageRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  return parseClaudeRecord(parsed);
}

function cacheCreation1h(usage: Record<string, unknown>): { cacheCreation1hTokens?: number } {
  const split = usage["cache_creation"];
  if (typeof split !== "object" || split === null) return {};
  const tokens = tokenCount((split as Record<string, unknown>)["ephemeral_1h_input_tokens"]);
  return tokens > 0 ? { cacheCreation1hTokens: tokens } : {};
}

const isOutputTokenDetails = Schema.is(Schema.Struct({ thinking_tokens: Schema.Number }));

function tokenTotals(usage: Record<string, unknown>) {
  const outputTokens = tokenCount(usage["output_tokens"]);
  const details = usage["output_tokens_details"];
  const thinking =
    details !== undefined && isOutputTokenDetails(details)
      ? tokenCount(details.thinking_tokens)
      : 0;
  return {
    uncachedInputTokens: tokenCount(usage["input_tokens"]),
    cachedInputTokens: tokenCount(usage["cache_read_input_tokens"]),
    cacheCreationTokens: tokenCount(usage["cache_creation_input_tokens"]),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, thinking),
  };
}

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

function claudeUsageModel(value: unknown): string | undefined {
  const model = typeof value === "string" ? value : "";
  return model === "" || model === CLAUDE_SYNTHETIC_MODEL ? undefined : model;
}

export function parseClaudeAssistant(parsed: unknown, fallbackMessageId?: string) {
  const record = asRecord(parsed);
  if (record?.["type"] !== "assistant") return undefined;
  const message = asRecord(record["message"]);
  const model = claudeUsageModel(message?.["model"]);
  if (model === undefined || message === undefined) return undefined;

  const records: Array<{
    model: string;
    usage: Record<string, unknown>;
    dedupeKey: string | null;
    unkeyedDedupeKey?: string;
  }> = [];
  const usage = asRecord(message["usage"]);
  const speed = usage?.["speed"] === "fast" ? "fast" : "standard";
  if (usage === undefined) return { model, records, speed } as const;
  const messageId = typeof message["id"] === "string" ? message["id"] : fallbackMessageId;
  const requestId = typeof record["requestId"] === "string" ? record["requestId"] : undefined;
  const dedupeKey =
    messageId === undefined && requestId === undefined
      ? null
      : `${messageId ?? ""}:${requestId ?? ""}`;
  const unkeyedDedupeKey = messageId !== undefined && requestId ? `${messageId}:` : undefined;
  records.push({
    model,
    usage,
    dedupeKey,
    ...(unkeyedDedupeKey === undefined ? {} : { unkeyedDedupeKey }),
  });
  // Top-level `usage` is the executor's alone. Advisor calls run on another model at its own rates
  // and appear only in `iterations`, so each one is its own record under that model.
  const iterations: readonly unknown[] = Array.isArray(usage["iterations"])
    ? usage["iterations"]
    : [];
  for (const [index, iteration] of iterations.entries()) {
    const advisor = asRecord(iteration);
    if (advisor?.["type"] !== "advisor_message") continue;
    const advisorModel = claudeUsageModel(advisor["model"]);
    if (advisorModel === undefined) continue;
    records.push({
      model: advisorModel,
      usage: advisor,
      dedupeKey: dedupeKey === null ? null : `${dedupeKey}:advisor:${index}`,
      ...(unkeyedDedupeKey === undefined
        ? {}
        : { unkeyedDedupeKey: `${unkeyedDedupeKey}:advisor:${index}` }),
    });
  }
  return { model, records, speed } as const;
}

function parseClaudeRecord(parsed: unknown): readonly UsageRecord[] {
  const record = asRecord(parsed);
  if (record?.["type"] !== "assistant") return [];
  const timestampMs = parseTimestampMs(record["timestamp"]);
  if (timestampMs === null) return [];
  const assistant = parseClaudeAssistant(record);
  if (assistant === undefined) return [];
  const cost = record["costUSD"];
  return assistant.records.map(({ model, usage, dedupeKey }, index) => ({
    provider: "claude",
    timestampMs,
    model,
    sessionId: typeof record["sessionId"] === "string" ? record["sessionId"] : "",
    totals: tokenTotals(usage),
    ...cacheCreation1h(usage),
    reportedCostUsd: index === 0 && typeof cost === "number" && Number.isFinite(cost) ? cost : null,
    speed: assistant.speed,
    dedupeKey,
  }));
}

export const claudeUsageFormat: TranscriptUsageFormat<void> = {
  selectFields: {
    type: true,
    timestamp: true,
    requestId: true,
    sessionId: true,
    costUSD: true,
    message: { id: true, model: true, usage: true },
  },
  usageMarkers: ['"usage"'],
  parseLine: (line) => parseClaudeLine(line),
  parseProjected: (projected) => parseClaudeRecord(projected),
};

export const claudeUsageReader: ProviderUsageReader<ClaudeSettings, Path.Path> = {
  kind: "transcripts",
  provider: "claude",
  format: claudeUsageFormat,
  directories: Effect.fn("claudeUsageReader.directories")(function* ({ config, environment }) {
    if (config === undefined) return [];
    const path = yield* Path.Path;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const configured = config.homePath.trim();
    const home = configured
      ? expandHomePath(configured, homeDirectory)
      : environment.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDirectory, ".claude");
    return [{ dir: path.resolve(home, "projects") }];
  }),
};
