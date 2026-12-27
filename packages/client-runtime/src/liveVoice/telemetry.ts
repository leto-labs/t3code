import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceHandoffTiming,
  LiveVoiceReportTimingInput,
} from "@t3tools/contracts/liveVoice";

type ClientTiming = Omit<LiveVoiceReportTimingInput, "attemptId">;

const SAMPLE_WINDOW_MS = 5_000;
const SPEECH_WINDOW_MS = 10_000;
const QUIET_MS = 200;
const SPEECH_LEVEL = 0.09;
const PLAYBACK_LEVEL = 0.012;
const MAX_HANDOFFS = 128;
const MAX_PAINTS = 16;

interface HandoffTiming {
  readonly noticedAt: number;
  microphoneReady: boolean;
  done?: true;
  stagePaint?: string;
  stageReported?: true;
}

/** Each thread's Stage counts its own revisions, and a call can move between threads. */
const paintKey = (threadId: ThreadId, revision: number) => `${threadId}:${revision}`;

export class LiveVoiceClientTelemetry {
  private readonly handoffs = new Map<string, HandoffTiming>();
  private readonly paints = new Map<string, number>();
  private speechStoppedAt: number | undefined;
  private quietSince: number | undefined;
  private speaking = false;
  private stopPlaybackWatch: (() => void) | undefined;

  private readonly report: (input: ClientTiming) => void;
  private readonly now: () => number;
  private readonly serverNow: (() => number) | undefined;

  constructor(
    report: (input: ClientTiming) => void,
    now: () => number = () => performance.now(),
    serverNow?: () => number,
  ) {
    this.report = report;
    this.now = now;
    this.serverNow = serverNow;
  }

  speech(event: "started" | "stopped"): void {
    // The provider reports a stop late, so a quiet that the microphone already showed is closer.
    this.speechStoppedAt =
      event === "stopped" ? (this.speechStoppedAt ?? this.quietSince ?? this.now()) : undefined;
    this.speaking = false;
    this.quietSince = undefined;
    if (event === "started") this.stopPlaybackWatch?.();
  }

  microphoneLevel(level: number): void {
    const now = this.now();
    if (level >= SPEECH_LEVEL) {
      this.speaking = true;
      this.speechStoppedAt = undefined;
      this.quietSince = undefined;
      return;
    }
    if (!this.speaking) return;
    this.quietSince ??= now;
    if (now - this.quietSince >= QUIET_MS) {
      this.speechStoppedAt = this.quietSince;
      this.speaking = false;
    }
  }

  microphoneUnavailable(): void {
    this.speechStoppedAt = undefined;
    this.quietSince = undefined;
    this.speaking = false;
    this.stopPlaybackWatch?.();
    for (const handoff of this.handoffs.values()) {
      if (!handoff.done) handoff.microphoneReady = false;
    }
  }

  observe(
    timing: LiveVoiceHandoffTiming,
    done: boolean,
    microphoneReady: boolean,
    readPlaybackLevel: (() => Promise<number | null>) | undefined,
  ): void {
    const { handoffId, stageRevision, stageThreadId, speechAcknowledged } = timing;
    const now = this.now();
    let handoff = this.handoffs.get(handoffId);
    if (!handoff) {
      // A reconnect snapshot can contain results that were spoken long ago.
      if (done) return;
      handoff = { noticedAt: now, microphoneReady };
      if (this.handoffs.size === MAX_HANDOFFS)
        this.handoffs.delete(this.handoffs.keys().next().value!);
      this.handoffs.set(handoffId, handoff);
      if (!timing.replayed) {
        const stoppedAt = this.speechStoppedAt;
        this.speechStoppedAt = undefined;
        if (stoppedAt !== undefined && now - stoppedAt <= SPEECH_WINDOW_MS) {
          const untilNotice = now - stoppedAt;
          const untilReceipt =
            timing.receivedAtMs === undefined || this.serverNow === undefined
              ? untilNotice
              : untilNotice - (this.serverNow() - timing.receivedAtMs);
          if (untilReceipt >= 0)
            this.report({
              handoffId,
              speechEndToHandoffMs: Math.round(Math.min(untilNotice, untilReceipt)),
            });
        }
      }
    }
    if (stageRevision !== undefined && stageThreadId !== undefined) {
      handoff.stagePaint = paintKey(stageThreadId, stageRevision);
      this.reportStagePaint(handoffId, handoff);
    }
    if (handoff.done) return;
    handoff.microphoneReady &&= microphoneReady;
    if (!done) return;
    handoff.done = true;
    this.report({ handoffId, micReadyWhileWorking: handoff.microphoneReady });
    if (speechAcknowledged && readPlaybackLevel) {
      // Overlapping acknowledgements cannot be distinguished from remote audio energy.
      const overlapping = this.stopPlaybackWatch !== undefined;
      this.stopPlaybackWatch?.();
      if (!overlapping) this.watchPlayback(handoffId, now, readPlaybackLevel);
    }
  }

  painted(threadId: ThreadId, revision: number): void {
    const paint = paintKey(threadId, revision);
    if (this.paints.has(paint)) return;
    if (this.paints.size === MAX_PAINTS) this.paints.delete(this.paints.keys().next().value!);
    this.paints.set(paint, this.now());
    for (const [handoffId, handoff] of this.handoffs) {
      if (handoff.stagePaint === paint) this.reportStagePaint(handoffId, handoff);
    }
  }

  close(): void {
    this.stopPlaybackWatch?.();
    this.handoffs.clear();
    this.paints.clear();
  }

  private reportStagePaint(handoffId: string, handoff: HandoffTiming): void {
    if (handoff.stageReported || handoff.stagePaint === undefined) return;
    const paintedAt = this.paints.get(handoff.stagePaint);
    if (paintedAt === undefined || paintedAt < handoff.noticedAt) return;
    handoff.stageReported = true;
    this.report({ handoffId, stagePaintMs: Math.round(paintedAt - handoff.noticedAt) });
  }

  private watchPlayback(
    handoffId: string,
    acknowledgedAt: number,
    readLevel: () => Promise<number | null>,
  ): void {
    let active = true;
    let reading = false;
    let silent = false;
    const stop = () => {
      active = false;
      clearInterval(timer);
      this.stopPlaybackWatch = undefined;
    };
    const sample = () => {
      if (this.now() - acknowledgedAt >= SAMPLE_WINDOW_MS) return stop();
      if (reading) return;
      reading = true;
      void readLevel()
        .then((level) => {
          if (!active) return;
          if (level === null) return stop();
          if (level < PLAYBACK_LEVEL) {
            silent = true;
            return;
          }
          // Audio already active on the first sample has no observable onset in this window.
          if (silent)
            this.report({
              handoffId,
              firstAudioPlaybackMs: Math.round(this.now() - acknowledgedAt),
            });
          stop();
        })
        .catch(stop)
        .finally(() => {
          reading = false;
        });
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- the client call owns this watch outside Effect and stops it on close
    const timer = setInterval(sample, 80);
    this.stopPlaybackWatch = stop;
    sample();
  }
}
