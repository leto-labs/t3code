// oxlint-disable effecttsgo/node-builtin-import -- Native open flags prevent blocking on a FIFO or following a transcript symlink.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  isMonotonicSubagentTokenUsage,
  type OrchestrationV2SubagentTokenUsage,
} from "@t3tools/contracts/orchestrationV2";

import { isPathStrictlyInside } from "../orchestration-v2/workflowFileRead.ts";
import { CLAUDE_SYNTHETIC_MODEL, parseClaudeAssistant } from "./Drivers/claudeUsage.ts";

type ClaudeAssistant = NonNullable<ReturnType<typeof parseClaudeAssistant>>;

interface UsageCopy {
  uncachedInputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | undefined;
  cacheCreationTokens: number | undefined;
}

const EMPTY_USAGE: UsageCopy = {
  uncachedInputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: undefined,
  cacheCreationTokens: undefined,
};
const MAX_USAGE_KEYS = 4096;
const MAX_USAGE_KEY_LENGTH = 1024;

export function claudeExecutedModel(value: unknown): string | undefined {
  const model = typeof value === "string" ? value.trim() : "";
  return model === "" || model === CLAUDE_SYNTHETIC_MODEL ? undefined : model;
}

function isSafeTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function safeTokenUsage(
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number | undefined,
  cacheCreationTokens: number | undefined,
): OrchestrationV2SubagentTokenUsage | undefined {
  if (
    !isSafeTokenCount(inputTokens) ||
    !isSafeTokenCount(outputTokens) ||
    (cachedInputTokens !== undefined && !isSafeTokenCount(cachedInputTokens)) ||
    (cacheCreationTokens !== undefined && !isSafeTokenCount(cacheCreationTokens))
  ) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    includedInParentTurnUsage: true,
  };
}

function addObserved(first: number | undefined, second: number | undefined) {
  return second === undefined ? first : (first ?? 0) + second;
}

export function addTokenUsage(
  base: OrchestrationV2SubagentTokenUsage | undefined,
  wake: OrchestrationV2SubagentTokenUsage | undefined,
) {
  if (base === undefined || wake === undefined) return base ?? wake;
  return safeTokenUsage(
    base.inputTokens + wake.inputTokens,
    base.outputTokens + wake.outputTokens,
    addObserved(base.cachedInputTokens, wake.cachedInputTokens),
    addObserved(base.cacheCreationTokens, wake.cacheCreationTokens),
  );
}

export const isMonotonicTokenUsage = isMonotonicSubagentTokenUsage;

function maxObserved(previous: number | undefined, incoming: number | undefined) {
  if (previous === undefined) return incoming;
  return incoming === undefined ? previous : Math.max(previous, incoming);
}

function mergeCopies(first: UsageCopy, second: UsageCopy): UsageCopy {
  return {
    uncachedInputTokens: Math.max(first.uncachedInputTokens, second.uncachedInputTokens),
    outputTokens: Math.max(first.outputTokens, second.outputTokens),
    cachedInputTokens: maxObserved(first.cachedInputTokens, second.cachedInputTokens),
    cacheCreationTokens: maxObserved(first.cacheCreationTokens, second.cacheCreationTokens),
  };
}

function readUsageCopy(usage: Record<string, unknown>): UsageCopy | undefined {
  const uncachedInputTokens = usage["input_tokens"] ?? 0;
  const outputTokens = usage["output_tokens"] ?? 0;
  const cachedInputTokens = usage["cache_read_input_tokens"] ?? undefined;
  const cacheCreationTokens = usage["cache_creation_input_tokens"] ?? undefined;
  if (
    !isSafeTokenCount(uncachedInputTokens) ||
    !isSafeTokenCount(outputTokens) ||
    (cachedInputTokens !== undefined && !isSafeTokenCount(cachedInputTokens)) ||
    (cacheCreationTokens !== undefined && !isSafeTokenCount(cacheCreationTokens))
  ) {
    return undefined;
  }
  return { uncachedInputTokens, outputTokens, cachedInputTokens, cacheCreationTokens };
}

function copyCovers(disk: UsageCopy, live: UsageCopy): boolean {
  return (
    disk.uncachedInputTokens >= live.uncachedInputTokens &&
    disk.outputTokens >= live.outputTokens &&
    (disk.cachedInputTokens ?? 0) >= (live.cachedInputTokens ?? 0) &&
    (disk.cacheCreationTokens ?? 0) >= (live.cacheCreationTokens ?? 0)
  );
}

type UnkeyedCopyMatch = { readonly key: string; readonly copy: UsageCopy } | "ambiguous";

interface CoveredCopiesSnapshot {
  readonly copies: ReadonlyMap<string, UsageCopy>;
  readonly byUnkeyed: ReadonlyMap<string, UnkeyedCopyMatch>;
}

export class ClaudeSubagentUsage {
  private readonly copies = new Map<string, UsageCopy>();
  private readonly latestKeyByUnkeyed = new Map<string, string>();
  private readonly unkeyedKeyByResolvedKey = new Map<string, string>();
  private readonly byUnkeyed = new Map<string, UnkeyedCopyMatch>();
  private readonly source: "live" | "transcript";
  private total: UsageCopy | undefined;
  private invalidUsage = false;
  private sawNullKey = false;
  keyBudgetExceeded = false;
  executedModel: string | undefined;

  constructor(source: "live" | "transcript" = "live") {
    this.source = source;
  }

  get hasRecords(): boolean {
    return this.copies.size > 0 || this.sawNullKey;
  }

  coveredCopiesSnapshot(): CoveredCopiesSnapshot {
    return {
      copies: new Map(this.copies),
      byUnkeyed: new Map(this.byUnkeyed),
    };
  }

  isCoveredBy(snapshot: CoveredCopiesSnapshot): boolean {
    if (this.sawNullKey) return false;
    const matchedDiskKeys = new Set<string>();
    for (const [key, liveCopy] of this.copies) {
      const unkeyed = this.unkeyedKeyByResolvedKey.get(key);
      let matchedKey: string | undefined;
      let diskCopy = snapshot.copies.get(key);
      if (diskCopy !== undefined) {
        matchedKey = key;
      } else if (unkeyed === undefined) {
        const match = snapshot.byUnkeyed.get(key);
        if (match !== undefined && match !== "ambiguous") {
          matchedKey = match.key;
          diskCopy = match.copy;
        }
      } else {
        diskCopy = snapshot.copies.get(unkeyed);
        if (diskCopy !== undefined) matchedKey = unkeyed;
      }
      if (
        matchedKey === undefined ||
        diskCopy === undefined ||
        matchedDiskKeys.has(matchedKey) ||
        !copyCovers(diskCopy, liveCopy)
      ) {
        return false;
      }
      matchedDiskKeys.add(matchedKey);
    }
    return true;
  }

  record(assistant: ClaudeAssistant): boolean {
    const model = claudeExecutedModel(assistant.model);
    if (model === undefined) return false;
    let changed = this.executedModel !== model;
    this.executedModel = model;
    if (this.invalidUsage) return changed;
    for (const copy of assistant.records) {
      if (claudeExecutedModel(copy.model) === undefined) continue;
      const incoming = readUsageCopy(copy.usage);
      if (incoming === undefined) {
        this.invalidUsage = true;
        return changed;
      }
      const { dedupeKey, unkeyedDedupeKey } = copy;
      if (dedupeKey !== null && dedupeKey.length > MAX_USAGE_KEY_LENGTH) {
        this.keyBudgetExceeded = true;
        continue;
      }
      const resolvedKey =
        this.source === "live" && dedupeKey !== null && unkeyedDedupeKey === undefined
          ? (this.latestKeyByUnkeyed.get(dedupeKey) ?? dedupeKey)
          : dedupeKey;
      const held = resolvedKey === null ? undefined : this.copies.get(resolvedKey);
      const unkeyed =
        this.source === "live" && unkeyedDedupeKey !== undefined
          ? this.copies.get(unkeyedDedupeKey)
          : undefined;
      if (unkeyedDedupeKey !== undefined && unkeyed !== undefined) {
        this.copies.delete(unkeyedDedupeKey);
        this.unkeyedKeyByResolvedKey.delete(unkeyedDedupeKey);
      }
      const previous = held ?? EMPTY_USAGE;
      const promoted = unkeyed ?? EMPTY_USAGE;
      const next = mergeCopies(mergeCopies(previous, promoted), incoming);
      if (resolvedKey === null) {
        this.sawNullKey = true;
      } else {
        if (held === undefined && this.copies.size >= MAX_USAGE_KEYS) {
          this.keyBudgetExceeded = true;
          continue;
        }
        this.copies.set(resolvedKey, next);
        if (unkeyedDedupeKey !== undefined) {
          if (this.source === "live") {
            this.latestKeyByUnkeyed.set(unkeyedDedupeKey, resolvedKey);
          }
          const existing = this.byUnkeyed.get(unkeyedDedupeKey);
          if (
            existing === undefined ||
            (existing !== "ambiguous" && existing.key === resolvedKey)
          ) {
            this.byUnkeyed.set(unkeyedDedupeKey, { key: resolvedKey, copy: next });
          } else {
            this.byUnkeyed.set(unkeyedDedupeKey, "ambiguous");
          }
          this.unkeyedKeyByResolvedKey.set(resolvedKey, unkeyedDedupeKey);
        }
      }
      const total = (this.total ??= { ...EMPTY_USAGE });
      const uncachedDelta =
        next.uncachedInputTokens - previous.uncachedInputTokens - promoted.uncachedInputTokens;
      const outputDelta = next.outputTokens - previous.outputTokens - promoted.outputTokens;
      const cachedDelta =
        next.cachedInputTokens === undefined
          ? undefined
          : next.cachedInputTokens -
            (previous.cachedInputTokens ?? 0) -
            (promoted.cachedInputTokens ?? 0);
      const creationDelta =
        next.cacheCreationTokens === undefined
          ? undefined
          : next.cacheCreationTokens -
            (previous.cacheCreationTokens ?? 0) -
            (promoted.cacheCreationTokens ?? 0);
      const cached = addObserved(total.cachedInputTokens, cachedDelta);
      const creation = addObserved(total.cacheCreationTokens, creationDelta);
      changed ||=
        held === undefined ||
        uncachedDelta !== 0 ||
        outputDelta !== 0 ||
        cached !== total.cachedInputTokens ||
        creation !== total.cacheCreationTokens;
      total.uncachedInputTokens += uncachedDelta;
      total.outputTokens += outputDelta;
      total.cachedInputTokens = cached;
      total.cacheCreationTokens = creation;
      if (this.tokenUsage === undefined) {
        this.invalidUsage = true;
        return changed;
      }
    }
    return changed;
  }

  get tokenUsage(): OrchestrationV2SubagentTokenUsage | undefined {
    if (this.total === undefined || this.invalidUsage) return undefined;
    const { uncachedInputTokens, cachedInputTokens, cacheCreationTokens, outputTokens } =
      this.total;
    return safeTokenUsage(
      uncachedInputTokens + (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0),
      outputTokens,
      cachedInputTokens,
      cacheCreationTokens,
    );
  }
}

const MAX_TRANSCRIPT_LINE_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES_PER_SCAN = 16 * 1024 * 1024;
const MAX_FULL_RESCAN_BYTES = 1 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_USAGE_CACHE_ENTRIES = 128;
const MAX_CACHE_FINGERPRINT_BYTES = 64;
const TRANSCRIPT_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

interface TranscriptUsageCacheEntry {
  stat: NodeFS.Stats;
  offset: number;
  headBytes: Buffer;
  midOffset: number;
  midBytes: Buffer;
  tailBytes: Buffer;
  skippingOversizedLine: boolean;
  sawOversizedLine: boolean;
  sawMalformedLine: boolean;
  readonly usage: ClaudeSubagentUsage;
}

const usageCache = new Map<string, TranscriptUsageCacheEntry>();
const pendingReads = new Map<string, ReturnType<typeof scanTranscriptUsage>>();

async function readSlice(
  handle: NodeFSP.FileHandle,
  start: number,
  length: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    signal?.throwIfAborted();
    const result = await handle.read(buffer, read, length - read, start + read);
    signal?.throwIfAborted();
    if (result.bytesRead === 0) return buffer.subarray(0, read);
    read += result.bytesRead;
  }
  return buffer;
}

function recordUsageLine(usage: ClaudeSubagentUsage, line: Buffer): boolean {
  const text = line.toString("utf8").trim();
  if (text === "") return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const assistant = parseClaudeAssistant(parsed);
  if (assistant !== undefined) usage.record(assistant);
  return true;
}

function buildScanResult(cache: TranscriptUsageCacheEntry) {
  const coveredCopies = cache.usage.coveredCopiesSnapshot();
  return {
    executedModel: cache.usage.executedModel,
    tokenUsage: cache.usage.tokenUsage,
    complete:
      cache.offset === cache.stat.size &&
      !cache.skippingOversizedLine &&
      !cache.sawOversizedLine &&
      !cache.sawMalformedLine &&
      !cache.usage.keyBudgetExceeded,
    covers: (other: ClaudeSubagentUsage) => other.isCoveredBy(coveredCopies),
  };
}

async function scanTranscriptUsage(transcriptPath: string, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    const stat = await NodeFSP.lstat(transcriptPath);
    signal?.throwIfAborted();
    if (!stat.isFile()) return undefined;
    const cached = usageCache.get(transcriptPath);
    const freshCache = (nextStat: NodeFS.Stats): TranscriptUsageCacheEntry => ({
      stat: nextStat,
      offset: 0,
      headBytes: Buffer.alloc(0),
      midOffset: 0,
      midBytes: Buffer.alloc(0),
      tailBytes: Buffer.alloc(0),
      skippingOversizedLine: false,
      sawOversizedLine: false,
      sawMalformedLine: false,
      usage: new ClaudeSubagentUsage("transcript"),
    });
    const sameInodeAndNotShrunk =
      cached !== undefined &&
      stat.dev === cached.stat.dev &&
      stat.ino === cached.stat.ino &&
      stat.size >= cached.stat.size &&
      (stat.size > cached.stat.size || stat.mtimeMs === cached.stat.mtimeMs);
    if (
      sameInodeAndNotShrunk &&
      stat.size === cached.stat.size &&
      stat.mtimeMs === cached.stat.mtimeMs &&
      cached.offset === stat.size
    ) {
      usageCache.delete(transcriptPath);
      usageCache.set(transcriptPath, cached);
      return buildScanResult(cached);
    }

    let cache = sameInodeAndNotShrunk ? cached : freshCache(stat);
    const handle = await NodeFSP.open(transcriptPath, TRANSCRIPT_OPEN_FLAGS);
    try {
      signal?.throwIfAborted();
      const openedStat = await handle.stat();
      signal?.throwIfAborted();
      if (!openedStat.isFile() || openedStat.dev !== stat.dev || openedStat.ino !== stat.ino) {
        return undefined;
      }
      if (openedStat.size < cache.offset) {
        cache = freshCache(openedStat);
      } else if (
        cache === cached &&
        cache.offset > 0 &&
        (openedStat.size !== cache.stat.size || openedStat.mtimeMs !== cache.stat.mtimeMs)
      ) {
        if (cache.offset <= MAX_FULL_RESCAN_BYTES) {
          cache = freshCache(openedStat);
        } else {
          const head = await readSlice(handle, 0, cache.headBytes.length, signal);
          const mid = await readSlice(handle, cache.midOffset, cache.midBytes.length, signal);
          const tail = await readSlice(
            handle,
            cache.offset - cache.tailBytes.length,
            cache.tailBytes.length,
            signal,
          );
          if (
            !head.equals(cache.headBytes) ||
            !mid.equals(cache.midBytes) ||
            !tail.equals(cache.tailBytes)
          ) {
            cache = freshCache(openedStat);
          }
        }
      }
      cache.stat = openedStat;
      let position = cache.offset;
      const end = Math.min(openedStat.size, position + MAX_READ_BYTES_PER_SCAN);
      if (position < end) {
        const chunkBuffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, end - position));
        let parts: Buffer[] = [];
        let lineBytes = 0;
        while (position < end) {
          signal?.throwIfAborted();
          const { bytesRead } = await handle.read(
            chunkBuffer,
            0,
            Math.min(chunkBuffer.length, end - position),
            position,
          );
          signal?.throwIfAborted();
          if (bytesRead === 0) break;
          const bytes = chunkBuffer.subarray(0, bytesRead);
          let start = 0;
          while (start < bytes.length) {
            const newline = bytes.indexOf(0x0a, start);
            const part = bytes.subarray(start, newline === -1 ? bytes.length : newline);
            if (!cache.skippingOversizedLine) {
              lineBytes += part.length;
              if (lineBytes > MAX_TRANSCRIPT_LINE_BYTES) {
                parts = [];
                lineBytes = 0;
                cache.skippingOversizedLine = true;
                cache.sawOversizedLine = true;
              } else if (newline === -1) {
                parts.push(Buffer.from(part));
              } else {
                const line = parts.length === 0 ? part : Buffer.concat([...parts, part], lineBytes);
                if (!recordUsageLine(cache.usage, line)) {
                  cache.sawMalformedLine = true;
                }
              }
            }
            if (newline === -1) {
              if (cache.skippingOversizedLine) cache.offset = position + bytes.length;
              break;
            }
            parts = [];
            lineBytes = 0;
            cache.skippingOversizedLine = false;
            start = newline + 1;
            cache.offset = position + start;
          }
          position += bytes.length;
        }
        // A valid final JSON record can be complete before Claude appends its newline.
        if (
          position === openedStat.size &&
          parts.length > 0 &&
          recordUsageLine(cache.usage, Buffer.concat(parts, lineBytes))
        ) {
          cache.offset = position;
        }
      }
      if (cache.offset > 0) {
        const fingerprintLength = Math.min(MAX_CACHE_FINGERPRINT_BYTES, cache.offset);
        cache.headBytes = await readSlice(handle, 0, fingerprintLength, signal);
        cache.midOffset = Math.max(0, Math.floor((cache.offset - fingerprintLength) / 2));
        cache.midBytes = await readSlice(handle, cache.midOffset, fingerprintLength, signal);
        cache.tailBytes = await readSlice(
          handle,
          cache.offset - fingerprintLength,
          fingerprintLength,
          signal,
        );
      }
    } finally {
      await handle.close();
    }

    usageCache.delete(transcriptPath);
    usageCache.set(transcriptPath, cache);
    if (usageCache.size > MAX_USAGE_CACHE_ENTRIES) {
      usageCache.delete(usageCache.keys().next().value!);
    }

    return buildScanResult(cache);
  } catch (error) {
    usageCache.delete(transcriptPath);
    throw error;
  }
}

async function resolveContainedRegularFile(
  transcriptPath: string,
  configDir: string,
): Promise<string | undefined> {
  const normalizedRoot = NodePath.resolve(configDir);
  const normalizedTarget = NodePath.resolve(transcriptPath);
  if (!isPathStrictlyInside(normalizedRoot, normalizedTarget)) return undefined;
  const root = await NodeFSP.realpath(normalizedRoot);
  const relative = NodePath.relative(normalizedRoot, normalizedTarget);
  const segments = relative.split(NodePath.sep).filter((segment) => segment.length > 0);
  if (segments.length === 0) return undefined;
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = NodePath.join(current, segments[index]!);
    const info = await NodeFSP.lstat(current);
    if (info.isSymbolicLink()) return undefined;
    const isLast = index === segments.length - 1;
    if (isLast ? !info.isFile() : !info.isDirectory()) return undefined;
  }
  const resolved = await NodeFSP.realpath(current);
  return resolved === current && isPathStrictlyInside(root, resolved) ? resolved : undefined;
}

export async function readClaudeSubagentUsage(
  transcriptPath: string,
  configDir: string,
  signal?: AbortSignal,
) {
  try {
    signal?.throwIfAborted();
    const resolved = await resolveContainedRegularFile(transcriptPath, configDir);
    if (resolved === undefined) return undefined;
    signal?.throwIfAborted();

    let pending = pendingReads.get(resolved);
    if (pending === undefined) {
      pending = scanTranscriptUsage(resolved, signal).finally(() => pendingReads.delete(resolved));
      pendingReads.set(resolved, pending);
    }
    return await pending;
  } catch {
    return undefined;
  }
}
