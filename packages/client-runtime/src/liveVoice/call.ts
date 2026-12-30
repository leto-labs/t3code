export interface LiveVoiceTrack {
  enabled: boolean;
  readonly muted?: boolean;
  readonly readyState?: string;
  readonly stop: () => void;
}

export interface LiveVoiceMedia<Stream> {
  readonly tracks: ReadonlyArray<LiveVoiceTrack>;
  readonly stream: Stream;
}

export interface LiveVoicePeer<Stream> {
  readonly addMedia: (stream: Stream) => void;
  readonly createOffer: () => Promise<{ readonly sdp?: string | null | undefined }>;
  readonly setLocalDescription: (offer: {
    readonly sdp?: string | null | undefined;
  }) => Promise<void>;
  /** Resolves once the local description includes gathered ICE candidates. */
  readonly waitForIceGathering: () => Promise<void>;
  readonly localDescriptionSdp: () => string | undefined;
  readonly setRemoteDescription: (answer: {
    readonly type: "answer";
    readonly sdp: string;
  }) => Promise<void>;
  /** Queued until the provider's data channel opens. */
  readonly sendRealtimeEvent: (message: string) => void;
  readonly setPlaybackMuted: (muted: boolean) => void;
  readonly hold: () => void;
  readonly resume: () => void;
  /**
   * For a peer that has the microphone itself, where the tracks only stand for it. Told at once, it
   * keeps back by itself what it still holds of a muted moment.
   */
  readonly setMicrophoneMuted?: (muted: boolean) => void;
  readonly close: () => void;
  readonly readPlaybackLevel?: () => Promise<number | null>;
}

/** One call as the registry drives it, whichever engine runs it. */
export interface VoiceCall<Stream> {
  /** It is over on this device, though `start` can still wait for the server. */
  readonly ended: boolean;
  readonly mediaStream: Stream | undefined;
  /** Resolves with the server's call id once the call is connected. */
  readonly start: () => Promise<string>;
  readonly hold: () => void;
  readonly resume: () => void;
  /** The other side hears silence until this is undone, whatever Hold does meanwhile. */
  readonly setMicrophoneMuted: (muted: boolean) => void;
  /** Ends the call here and on the server. `dropped` says that nobody ended it. */
  readonly stop: (dropped?: boolean) => Promise<void>;
  /** Releases everything on this device. */
  readonly close: () => void;
  // Only Codex Live has these. A streaming session silences and reads its replies itself.
  readonly microphoneReady?: boolean;
  readonly readPlaybackLevel?: (() => Promise<number | null>) | undefined;
  readonly sendRealtimeEvent?: (message: string) => void;
  readonly setPlaybackMuted?: (muted: boolean) => void;
}

export interface LiveVoiceCallDependencies<Stream> {
  readonly acquireMedia: (signal: AbortSignal) => Promise<LiveVoiceMedia<Stream>>;
  /** Runs while the microphone and ICE are set up, to hide the provider's startup. */
  readonly prepare: (signal: AbortSignal) => Promise<void>;
  readonly createPeer: () => LiveVoicePeer<Stream>;
  readonly start: (
    offerSdp: string,
  ) => Promise<{ readonly callId: string; readonly answerSdp: string }>;
  readonly stop: (dropped: boolean) => Promise<void>;
}

/** What the browser still holds of a muted moment is gone by then. */
const UNMUTE_DELAY_MS = 100;

/** Turns the browser's microphone off at once, and on again only for what is said from then on. */
export class MicrophoneMute {
  isMuted = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly apply: () => void;

  constructor(apply: () => void) {
    this.apply = apply;
  }

  set(muted: boolean): void {
    this.cancel();
    const change = () => {
      this.isMuted = muted;
      this.apply();
    };
    if (muted) change();
    // oxlint-disable-next-line effecttsgo/global-timers -- Calls run outside an Effect runtime.
    else this.timer = setTimeout(change, UNMUTE_DELAY_MS);
  }

  cancel(): void {
    clearTimeout(this.timer);
  }
}

/** One WebRTC negotiation and teardown; the registry decides when to run it. */
export class LiveVoiceCall<Stream> implements VoiceCall<Stream> {
  private media: LiveVoiceMedia<Stream> | null = null;
  private peer: LiveVoicePeer<Stream> | null = null;
  private starting: Promise<string> | null = null;
  private stopping: Promise<void> | null = null;
  private serverRequest: Promise<unknown> | null = null;
  private readonly lifecycle = new AbortController();
  private held = false;
  private readonly mute = new MicrophoneMute(() => this.applyMicrophone());
  private microphoneMuted = false;
  private readonly dependencies: LiveVoiceCallDependencies<Stream>;

  constructor(dependencies: LiveVoiceCallDependencies<Stream>) {
    this.dependencies = dependencies;
  }

  get ended() {
    return this.lifecycle.signal.aborted;
  }

  get mediaStream(): Stream | undefined {
    return this.media?.stream;
  }

  get microphoneReady(): boolean {
    return (
      this.media?.tracks.some(
        (track) =>
          track.enabled &&
          track.muted !== true &&
          (track.readyState === undefined || track.readyState === "live"),
      ) === true
    );
  }

  get readPlaybackLevel(): (() => Promise<number | null>) | undefined {
    return this.peer?.readPlaybackLevel;
  }

  /** Resolves with the server's call id once the answer is applied. */
  start(): Promise<string> {
    this.starting ??= this.negotiate();
    return this.starting;
  }

  private async negotiate(): Promise<string> {
    const { signal } = this.lifecycle;
    signal.throwIfAborted();
    try {
      const prepared = (this.serverRequest = this.dependencies.prepare(signal));
      const [media] = await Promise.all([
        this.dependencies.acquireMedia(signal).then((media) => {
          if (signal.aborted) {
            for (const track of media.tracks) track.stop();
            signal.throwIfAborted();
          }
          this.media = media;
          this.applyMicrophone();
          return media;
        }),
        prepared,
      ]);
      signal.throwIfAborted();
      const peer = this.dependencies.createPeer();
      this.peer = peer;
      peer.addMedia(media.stream);
      if (this.held) peer.hold();
      if (this.microphoneMuted) peer.setMicrophoneMuted?.(true);
      const offer = await peer.createOffer();
      signal.throwIfAborted();
      await peer.setLocalDescription(offer);
      signal.throwIfAborted();
      await peer.waitForIceGathering();
      // A remote answerer needs the gathered candidates, which only the local description has.
      const sdp = peer.localDescriptionSdp() ?? offer.sdp;
      if (!sdp) throw new Error("The browser did not produce a WebRTC offer.");
      // The provider's SDP parser fails with "EOF" without the final line terminator.
      const offerSdp = sdp.endsWith("\r\n") ? sdp : `${sdp}\r\n`;
      signal.throwIfAborted();
      const { callId, answerSdp } = await (this.serverRequest = this.dependencies.start(offerSdp));
      signal.throwIfAborted();
      await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      signal.throwIfAborted();
      return callId;
    } catch (error) {
      await this.stop(true);
      throw error;
    }
  }

  private applyMicrophone(): void {
    for (const track of this.media?.tracks ?? []) track.enabled = !this.held && !this.mute.isMuted;
  }

  setMicrophoneMuted(muted: boolean): void {
    this.microphoneMuted = muted;
    this.mute.set(muted);
    this.peer?.setMicrophoneMuted?.(muted);
  }

  hold(): void {
    this.held = true;
    this.applyMicrophone();
    this.peer?.hold();
  }

  resume(): void {
    if (!this.held) return;
    this.held = false;
    this.applyMicrophone();
    this.peer?.resume();
  }

  sendRealtimeEvent(message: string): void {
    this.peer?.sendRealtimeEvent(message);
  }

  setPlaybackMuted(muted: boolean): void {
    this.peer?.setPlaybackMuted(muted);
  }

  /**
   * Ends the call locally and makes a best-effort stop request. Safe to call repeatedly.
   * `dropped` says that the call failed.
   */
  stop(dropped = false): Promise<void> {
    this.stopping ??= (async () => {
      this.close();
      if (this.serverRequest === null) return;
      // The scoped stop must follow the RPC that creates its preparation or call.
      await this.serverRequest.catch(() => undefined);
      await this.dependencies.stop(dropped).catch(() => undefined);
    })();
    return this.stopping;
  }

  /** Releases media and the peer. */
  close(): void {
    this.lifecycle.abort(new Error("Live voice was ended."));
    this.mute.cancel();
    this.peer?.close();
    for (const track of this.media?.tracks ?? []) track.stop();
    this.peer = null;
    this.media = null;
  }
}
