import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceCueTiming,
  LiveVoiceHandoffTiming,
  LiveVoiceReportTimingInput,
} from "@t3tools/contracts/liveVoice";

type ClientTiming = Omit<LiveVoiceReportTimingInput, "attemptId">;

const SAMPLE_WINDOW_MS = 5_000;
const SPEECH_WINDOW_MS = 10_000;
const QUIET_MS = 200;
const SPEECH_LEVEL = 0.09;
/** Anything the speaker plays that someone could hear. */
export const PLAYBACK_LEVEL = 0.012;
const MAX_HANDOFFS = 128;
/** Enough for a burst of changes, of which the app may paint only the last. */
const MAX_PAINTS = 16;
/** Often enough to have the numbers of a call whose client vanishes. */
const MEDIA_REPORT_MS = 60_000;

interface HandoffTiming {
  readonly noticedAt: number;
  microphoneReady: boolean;
  done?: true;
  /** Stage changes nobody has seen painted yet, until the first one is. */
  readonly stagePaints: Set<string>;
  stageReported?: true;
  /** The last move it told of. */
  switchedTo?: ThreadId;
}

/** Each thread's Stage counts its own revisions, and a call can move between threads. */
const paintKey = (threadId: ThreadId, revision: number) => `${threadId}:${revision}`;

export class LiveVoiceClientTelemetry {
  private readonly handoffs = new Map<string, HandoffTiming>();
  private readonly paints = new Map<string, number>();
  /**
   * The last move of the call, until its thread is on screen and the handoff that made it is known.
   * The server tells of a move before it says which handoff made it, so no claim is for a later one.
   */
  private move:
    | { readonly to: ThreadId; readonly at: number; shownAt?: number; handoffId?: string }
    | undefined;
  private readonly mediaEvents = new Map<string, number>();
  /** The step of a presentation whose visual has not been seen painted yet. */
  private cue: (LiveVoiceCueTiming & { readonly noticedAt: number }) | undefined;
  private bargeIns = 0;
  private mediaReportedAt: number | undefined;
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
      handoff = { noticedAt: now, microphoneReady, stagePaints: new Set() };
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
      if (!handoff.stageReported) {
        const { stagePaints } = handoff;
        if (stagePaints.size === MAX_PAINTS) stagePaints.delete(stagePaints.values().next().value!);
        stagePaints.add(paintKey(stageThreadId, stageRevision));
        this.reportStagePaint(handoffId, handoff);
      }
    }
    // Every later update repeats it, which is no second move.
    if (timing.switchedThreadId !== undefined && handoff.switchedTo !== timing.switchedThreadId) {
      handoff.switchedTo = timing.switchedThreadId;
      if (this.move?.to === timing.switchedThreadId) this.move.handoffId = handoffId;
      this.reportSwitch();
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
      if (handoff.stagePaints.has(paint)) this.reportStagePaint(handoffId, handoff);
    }
    this.reportCuePaint();
  }

  /** A presentation changed the Stage, which can have been painted before this is known. */
  cueShown(cue: LiveVoiceCueTiming): void {
    this.cue = { ...cue, noticedAt: this.now() };
    this.reportCuePaint();
  }

  private reportCuePaint(): void {
    const { cue } = this;
    const paintedAt = cue && this.paints.get(paintKey(cue.stageThreadId, cue.stageRevision));
    if (cue === undefined || paintedAt === undefined) return;
    this.cue = undefined;
    const sinceStart =
      this.serverNow === undefined
        ? paintedAt - cue.noticedAt
        : this.serverNow() - cue.startedAtMs - (this.now() - paintedAt);
    this.report({ cueId: cue.cueId, cueStepToPaintMs: Math.max(0, Math.round(sinceStart)) });
  }

  /** Tells the server what it cannot hear of the user. */
  listening(state: "live" | "held" | "interrupted"): void {
    this.report({ listening: state });
  }

  /** The call has moved, and the app begins to show its new thread. */
  switched(to: ThreadId): void {
    this.move = { to, at: this.now() };
  }

  threadShown(threadId: ThreadId): void {
    if (this.move?.to !== threadId || this.move.shownAt !== undefined) return;
    this.move.shownAt = this.now();
    this.reportSwitch();
  }

  bargeIn(): void {
    this.bargeIns += 1;
  }

  /** Counts what arrives on the data channel, by `liveVoiceEventName`. */
  mediaEvent(type: string): void {
    this.mediaEvents.set(type, (this.mediaEvents.get(type) ?? 0) + 1);
    this.mediaReportedAt ??= this.now();
    if (this.now() - this.mediaReportedAt >= MEDIA_REPORT_MS) this.reportMedia();
  }

  private reportMedia(): void {
    this.mediaReportedAt = this.now();
    if (this.mediaEvents.size === 0 && this.bargeIns === 0) return;
    this.report({
      media: { events: Object.fromEntries(this.mediaEvents), bargeIns: this.bargeIns },
    });
  }

  private reportSwitch(): void {
    const { move } = this;
    if (move?.shownAt === undefined || move.handoffId === undefined) return;
    this.move = undefined;
    this.report({
      handoffId: move.handoffId,
      threadSwitchUiReadyMs: Math.round(move.shownAt - move.at),
    });
  }

  close(): void {
    this.reportMedia();
    this.stopPlaybackWatch?.();
    this.handoffs.clear();
    this.paints.clear();
    this.cue = undefined;
  }

  private reportStagePaint(handoffId: string, handoff: HandoffTiming): void {
    if (handoff.stageReported) return;
    let paintedAt: number | undefined;
    for (const paint of handoff.stagePaints) {
      const at = this.paints.get(paint);
      if (at !== undefined && at >= handoff.noticedAt) paintedAt = Math.min(paintedAt ?? at, at);
    }
    if (paintedAt === undefined) return;
    handoff.stageReported = true;
    handoff.stagePaints.clear();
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
