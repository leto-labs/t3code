import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import { msg } from "gt-i18n";

import { translatableError } from "../errors/translatable.ts";
import { type LiveVoiceActivity, liveVoiceActivity } from "./activity.ts";
import { type LiveVoiceMedia, MicrophoneMute, type VoiceCall } from "./call.ts";
import type { LiveVoiceLatestWords } from "./captions.ts";
import type { LiveVoiceWords } from "./registry.ts";
import { StreamingVoicePhrases } from "./streamingPhrases.ts";
import {
  createStreamingVoiceSession,
  type StreamingVoiceAudio,
  type StreamingVoiceAudioEvents,
  type StreamingVoiceSnapshot,
} from "./streamingSession.ts";

const requestsAtWork = (
  { requests }: StreamingVoiceSnapshot,
  atWork: ReadonlyArray<MessageId>,
): StreamingVoiceSnapshot["requests"] =>
  requests.filter(({ messageId }) => atWork.includes(messageId));

const activityOf = (
  call: StreamingVoiceSnapshot,
  atWork: ReadonlyArray<MessageId> = [],
): LiveVoiceActivity =>
  liveVoiceActivity({
    isHeard: call.replyId !== null && call.isSounding && !call.isTalkedOver,
    isUserTalking: call.isTalkedOver || call.partialTranscript.trim() !== "",
    // The thread can also work on something else, which nobody on the call waits for.
    isAsked: call.isAsked || requestsAtWork(call, atWork).length > 0,
  });

type SessionOptions = Parameters<typeof createStreamingVoiceSession>[0];

/** The microphone and speaker of one call. */
export interface StreamingVoiceDevices<Stream> {
  readonly speechLanguage?: string;
  readonly microphone: Promise<LiveVoiceMedia<Stream>>;
  readonly createAudio: (
    stream: Stream,
    events: StreamingVoiceAudioEvents,
    onFailed: () => void,
  ) => StreamingVoiceAudio | Promise<StreamingVoiceAudio>;
  /** The call is connected, which is worth a sound if it can be heard. */
  readonly onConnected: (isAudible: () => boolean) => void;
  /** For what shows the call outside the app. */
  readonly onReconnecting?: (isReconnecting: boolean) => void;
  /** Releases the speaker. The microphone can still be waiting for permission. */
  readonly close: () => void;
}

export interface StreamingVoiceCallDependencies<Stream> {
  /** Runs inside the click on Call, since browsers let only that start audio. */
  readonly openDevices: () => StreamingVoiceDevices<Stream>;
  /** Runs while the microphone is asked for. */
  readonly prepare: () => Promise<void>;
  /** The dropped call to go on with. The server begins a new one when it no longer has that. */
  readonly rejoinOf: () => string | undefined;
  readonly target: Pick<SessionOptions["start"], "attemptId" | "threadId">;
  /** The latest ones, since the composer can change while the call connects. */
  readonly runConfig: () => LiveVoiceHandoffConfig | undefined;
  readonly areRepliesMuted: SessionOptions["areRepliesMuted"];
  readonly getUrl: SessionOptions["getUrl"];
  readonly createSocket: SessionOptions["createSocket"];
  /** The call is on another thread, or something was said. */
  readonly onChange: () => void;
  readonly onModelPick?: SessionOptions["onModelPick"];
  readonly onMeasure?: SessionOptions["onMeasure"];
  readonly onTurnError: (message: string) => void;
  readonly onSettingsLost: NonNullable<SessionOptions["onSettingsLost"]>;
  /** The connected call lost its connection and tries to come back, or is back with this id. */
  readonly onReconnecting: (callId: string | null) => void;
  /** The connected call is over. */
  readonly onEnded: (last: StreamingVoiceSnapshot) => void;
}

/** What to tell the user of a call that ended or never connected, or null when nothing went wrong. */
export function streamingVoiceError({ closeReason, error }: StreamingVoiceSnapshot): Error | null {
  if (error === null)
    return closeReason === "on-another-device"
      ? translatableError(msg("This thread is on a call on another device. End that one first."))
      : null;
  if (error.source === "server") return new Error(error.message);
  return error.reason === "audio"
    ? translatableError(msg("The microphone or speaker stopped working."))
    : translatableError(msg("T3 could not be reached for the call. Try again."));
}

/** One call on the streaming engine: its devices, and the session that they serve. */
export class StreamingVoiceCall<Stream> implements VoiceCall<Stream> {
  private devices: StreamingVoiceDevices<Stream> | null = null;
  private media: LiveVoiceMedia<Stream> | null = null;
  private session: ReturnType<typeof createStreamingVoiceSession> | null = null;
  private sessionOver: Promise<void> | null = null;
  private starting: Promise<string> | null = null;
  private stopping: Promise<void> | null = null;
  private held = false;
  private readonly mute = new MicrophoneMute(() => this.applyMicrophone());
  private microphoneMuted = false;
  private said: LiveVoiceWords | undefined;
  private phrases = new StreamingVoicePhrases();
  private readonly dependencies: StreamingVoiceCallDependencies<Stream>;

  constructor(dependencies: StreamingVoiceCallDependencies<Stream>) {
    this.dependencies = dependencies;
  }

  get ended(): boolean {
    return this.stopping !== null;
  }

  get mediaStream(): Stream | undefined {
    return this.media?.stream;
  }

  /** Where the server last said the call is. */
  get threadId() {
    return this.session?.getSnapshot().threadId;
  }

  /** Stays the same object until something is said. */
  get words(): LiveVoiceWords | undefined {
    return this.said;
  }

  activity(atWork: ReadonlyArray<MessageId>): LiveVoiceActivity {
    const now = this.session?.getSnapshot();
    return now === undefined ? "listening" : activityOf(now, atWork);
  }

  /** Since when the oldest request is out that the thread works on, or else the latest one. */
  workingSince(atWork: ReadonlyArray<MessageId>): number | undefined {
    const now = this.session?.getSnapshot();
    return now && (requestsAtWork(now, atWork)[0] ?? now.requests.at(-1))?.at;
  }

  get latestWords(): LiveVoiceLatestWords {
    const now = this.session?.getSnapshot();
    return {
      saying: now?.partialTranscript.trim() ?? "",
      said: now?.finalTranscript.trim() ?? "",
      reply: this.session?.heardReply() ?? "",
      replyId: now?.replyId ?? undefined,
      read: this.session?.readReply() ?? "",
      isTalkedOver: now?.isTalkedOver === true,
    };
  }

  start(): Promise<string> {
    this.starting ??= this.connect();
    return this.starting;
  }

  private async connect(): Promise<string> {
    try {
      this.throwIfEnded();
      const { dependencies } = this;
      const devices = (this.devices = dependencies.openDevices());
      const [{ stream }] = await Promise.all([
        devices.microphone.then((media) => {
          if (this.stopping !== null) for (const track of media.tracks) track.stop();
          this.throwIfEnded();
          this.media = media;
          this.applyMicrophone();
          return media;
        }),
        dependencies.prepare(),
      ]);
      return await this.open(devices, stream);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private throwIfEnded(): void {
    if (this.stopping !== null) throw new Error("Live voice was ended.");
  }

  private open(devices: StreamingVoiceDevices<Stream>, stream: Stream): Promise<string> {
    this.throwIfEnded();
    const { dependencies } = this;
    const runConfig = dependencies.runConfig();
    if (runConfig === undefined) throw new Error("The call has no run settings.");
    const rejoinOf = dependencies.rejoinOf();
    const { speechLanguage } = devices;
    const session = createStreamingVoiceSession({
      start: {
        ...dependencies.target,
        ...(speechLanguage && speechLanguage !== "auto" ? { speechLanguage } : {}),
        ...(rejoinOf === undefined ? {} : { rejoinOf }),
      },
      getRunConfig: () => dependencies.runConfig() ?? runConfig,
      onSettingsLost: dependencies.onSettingsLost,
      areRepliesMuted: dependencies.areRepliesMuted,
      getUrl: dependencies.getUrl,
      createSocket: dependencies.createSocket,
      ...(dependencies.onModelPick ? { onModelPick: dependencies.onModelPick } : {}),
      ...(dependencies.onMeasure ? { onMeasure: dependencies.onMeasure } : {}),
      createAudio: (events, onFailed) => devices.createAudio(stream, events, onFailed),
    });
    this.session = session;
    const connected = Promise.withResolvers<string>();
    const over = Promise.withResolvers<void>();
    this.sessionOver = over.promise;
    let isConnected = false;
    let before = session.getSnapshot();
    session.subscribe(() => {
      const previous = before;
      const now = (before = session.getSnapshot());
      if (now.status === "active" && now.callId !== null) {
        if (!isConnected) {
          isConnected = true;
          devices.onConnected(() => !this.held && session.getSnapshot().status === "active");
          connected.resolve(now.callId);
        } else if (previous.status === "connecting") {
          // What the server says again has the same rows as before.
          this.phrases = new StreamingVoicePhrases();
          this.said = undefined;
          devices.onReconnecting?.(false);
          dependencies.onReconnecting(now.callId);
        }
        this.follow(now.callId, previous, now);
      } else if (now.status === "connecting" && isConnected && now.callId !== null) {
        this.follow(now.callId, previous, now);
        if (previous.status === "connecting") return;
        devices.onReconnecting?.(true);
        dependencies.onReconnecting(null);
      } else if (now.status === "ended" || now.status === "failed" || now.status === "dropped") {
        over.resolve();
        if (isConnected) dependencies.onEnded(now);
        else connected.reject(streamingVoiceError(now) ?? new Error("Live voice was ended."));
      }
    });
    session.setMicrophoneMuted(this.microphoneMuted);
    void session.start();
    if (this.held) session.hold();
    return connected.promise;
  }

  private follow(
    callId: string,
    before: StreamingVoiceSnapshot,
    now: StreamingVoiceSnapshot,
  ): void {
    if (now.turnError !== null && now.turnError !== before.turnError)
      this.dependencies.onTurnError(now.turnError);
    if (this.phrases.follow(before, now) || now.threadId !== before.threadId)
      this.said = {
        callId,
        phrases: this.phrases.current,
        unsaved: (rows) => this.phrases.unsaved(rows),
      };
    else if (
      activityOf(now) === activityOf(before) &&
      now.isTalkedOver === before.isTalkedOver &&
      now.requests === before.requests
    )
      return;
    this.dependencies.onChange();
  }

  private applyMicrophone(): void {
    for (const track of this.media?.tracks ?? []) track.enabled = !this.held && !this.mute.isMuted;
  }

  setMicrophoneMuted(muted: boolean): void {
    this.microphoneMuted = muted;
    this.mute.set(muted);
    this.session?.setMicrophoneMuted(muted);
  }

  hold(): void {
    this.held = true;
    this.applyMicrophone();
    this.session?.hold();
  }

  resume(): void {
    if (!this.held) return;
    this.held = false;
    this.applyMicrophone();
    this.session?.resume();
  }

  /** Whether the settings were sent. They count only while the call is on the thread. */
  configure(threadId: ThreadId, runConfig: LiveVoiceHandoffConfig): boolean {
    return this.session?.configure(threadId, runConfig) === true;
  }

  setLink(isConnected: boolean): void {
    this.session?.setLink(isConnected);
  }

  syncMuted(): void {
    this.session?.syncMuted();
  }

  /** Releases the devices at once, then waits for the server to confirm. Safe to call repeatedly. */
  stop(): Promise<void> {
    if (this.stopping === null) {
      const { promise, resolve } = Promise.withResolvers<void>();
      // Ending the session tells its listener, which can call back in here.
      this.stopping = promise;
      this.mute.cancel();
      this.session?.stop();
      for (const track of this.media?.tracks ?? []) track.stop();
      this.media = null;
      this.devices?.close();
      resolve(this.sessionOver ?? undefined);
    }
    return this.stopping;
  }

  close(): void {
    void this.stop();
  }
}
