import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { isLiveVoiceMessageId } from "@t3tools/contracts/liveVoice";
import { isLiveVoiceBackchannel } from "@t3tools/shared/liveVoiceText";

import type { LiveVoicePhrase, LiveVoiceRow } from "./registry.ts";
import type { StreamingVoiceSnapshot } from "./streamingSession.ts";

interface StreamingPhrase extends LiveVoicePhrase {
  readonly id: string;
  /** The reply being heard, whose words can still arrive. */
  readonly growing?: true;
}

/** As many finished phrases wait for their rows as on Codex Live. */
const MOST_WAITING = 4;
/** Enough of a reply's beginning to know it by, before the rest of either copy is there. */
const KNOWN_LETTERS = 24;
/** Something can be typed or said again before a row arrives. */
const LATEST_REQUESTS = 3;
/** The id of what the user is still saying. */
const IN_PROGRESS = "in-progress";

/** The thread has a reply as markdown, and the call as it is spoken. */
const lettersOf = (text: string): string =>
  text
    .replace(/\]\([^)]*\)/gu, "]")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();

/** The latest requests, and the answers to the last one. */
function latestRows(rows: ReadonlyArray<LiveVoiceRow>) {
  const requests: LiveVoiceRow[] = [];
  const answers: LiveVoiceRow[] = [];
  for (let index = rows.length - 1; index >= 0 && requests.length < LATEST_REQUESTS; index -= 1) {
    const row = rows[index]!;
    if (row.item.type === "user_message") requests.push(row);
    else if (row.item.type === "assistant_message" && requests.length === 0) answers.push(row);
  }
  return { requests, answers };
}

const named = (messageId: MessageId | null) => (messageId === null ? {} : { messageId });

/** What is said on a streaming call, for as long as the thread has no rows of it. */
export class StreamingVoicePhrases {
  private phrases: ReadonlyArray<StreamingPhrase> = [];
  /** Phrases that need no row anymore. That stays true however the thread goes on. */
  private readonly settled = new Set<string>();
  /** Phrases that a saved one follows. */
  private readonly overtaken = new Set<string>();
  /** The rows that hold what has been said so far of short replies. */
  private readonly rowIds = new Map<string, string | undefined>();

  get current(): ReadonlyArray<LiveVoicePhrase> {
    return this.phrases;
  }

  /** Returns whether anything changed. */
  follow(before: StreamingVoiceSnapshot, now: StreamingVoiceSnapshot): boolean {
    // The other thread keeps what was said there.
    let phrases = now.threadId === before.threadId ? this.phrases : [];
    const put = (id: string, phrase: StreamingPhrase | undefined) => {
      const added = phrase === undefined ? [] : [phrase];
      phrases = phrases.some((other) => other.id === id)
        ? phrases.flatMap((other) => (other.id === id ? added : [other]))
        : [...phrases, ...added];
    };

    if (now.finals !== before.finals) {
      const { finalMessageId, finalTranscript: text } = now;
      // The thread keeps no "okay" that was said over a reply, so no row would replace it.
      const agrees =
        finalMessageId === null && before.replyId !== null && isLiveVoiceBackchannel(text);
      put(
        IN_PROGRESS,
        agrees || text.trim() === ""
          ? undefined
          : {
              id: `said:${now.finals}`,
              role: "user",
              text,
              ...named(finalMessageId),
              streamed: true,
            },
      );
    } else if (now.partialTranscript !== before.partialTranscript) {
      // OpenAI puts the space between two words at the start of the second one, also of the first.
      const text = now.partialTranscript.trimStart();
      put(IN_PROGRESS, text.trim() === "" ? undefined : { id: IN_PROGRESS, role: "user", text });
    }

    const heard = now.replyId === null ? undefined : `reply:${now.replyId}`;
    if (heard !== undefined && now.replyText !== "" && now.replyThreadId === now.threadId) {
      const known = phrases.find(({ id }) => id === heard);
      if (known?.text !== now.replyText || (known.messageId ?? null) !== now.replyMessageId)
        put(heard, {
          id: heard,
          role: "assistant",
          text: now.replyText,
          ...named(now.replyMessageId),
          streamed: true,
          growing: true,
        });
    }

    phrases = phrases.flatMap((phrase) => {
      if (this.settled.has(phrase.id)) return [];
      if (phrase.growing !== true || phrase.id === heard) return [phrase];
      const { growing: _, ...finished } = phrase;
      return [finished];
    });
    const waiting = phrases.filter(({ growing, streamed }) => streamed && !growing);
    const tooMany = new Set(waiting.slice(0, -MOST_WAITING));
    phrases = phrases.filter((phrase) => !tooMany.has(phrase));
    // Of the phrases that are gone, only the reply being heard can come back.
    for (const known of [this.settled, this.overtaken, this.rowIds])
      for (const id of known.keys())
        if (id !== heard && !phrases.some((phrase) => phrase.id === id)) known.delete(id);

    if (
      phrases.length === this.phrases.length &&
      phrases.every((phrase, index) => phrase === this.phrases[index])
    )
      return false;
    this.phrases = phrases;
    return true;
  }

  /** The phrases to show beside a thread's rows: those that no row holds yet. */
  unsaved(rows: ReadonlyArray<LiveVoiceRow>): ReadonlyArray<LiveVoicePhrase> {
    let latest: ReturnType<typeof latestRows> | undefined;
    const hidden = new Set<string>();
    let laterIsSaved = false;
    for (const { growing, id, messageId, role, streamed, text } of [...this.phrases].reverse()) {
      if (!streamed || this.settled.has(id)) continue;
      if (messageId !== undefined && rows.some(({ item }) => item.messageId === messageId)) {
        this.settled.add(id);
        laterIsSaved = true;
        continue;
      }
      // The thread's agent writes the other rows with a name, at its own pace.
      const isStep =
        messageId !== undefined && role === "assistant" && isLiveVoiceMessageId(messageId);
      if (messageId !== undefined && !isStep) continue;
      // Rows arrive in order, so this phrase gets none anymore, such as a spoken notice, or a step of
      // a presentation that was cut off before anyone heard it.
      if (laterIsSaved) this.overtaken.add(id);
      if (this.overtaken.has(id) && !growing) {
        this.settled.add(id);
        continue;
      }
      if (isStep) continue;
      latest ??= latestRows(rows);
      const letters = lettersOf(text).slice(0, role === "user" ? undefined : KNOWN_LETTERS);
      const holds = ({ item }: LiveVoiceRow) => lettersOf(item.text ?? "").includes(letters);
      const rowId = this.rowIds.get(id);
      const row =
        (role === "user" ? latest.requests : latest.answers).find(holds) ??
        rows.find((other) => rowId !== undefined && other.item.messageId === rowId && holds(other));
      if (row === undefined) continue;
      // The first few letters of a reply can still be those of another one.
      if (growing && letters.length < KNOWN_LETTERS) {
        hidden.add(id);
        this.rowIds.set(id, row.item.messageId);
      } else {
        this.settled.add(id);
        laterIsSaved = true;
      }
    }
    return this.phrases.filter(({ id }) => !this.settled.has(id) && !hidden.has(id));
  }
}
