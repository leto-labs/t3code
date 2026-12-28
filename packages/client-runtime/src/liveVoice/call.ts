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
  /**
   * Asks the provider to stop the reply it is saying. Whether it does is unknown, so this is only
   * tried, never queued and never relied on: the muted speaker is what the user hears.
   */
  readonly cancelReply: () => void;
  readonly setPlaybackMuted: (muted: boolean) => void;
  readonly hold: () => void;
  readonly resume: () => void;
  readonly close: () => void;
  readonly readPlaybackLevel?: () => Promise<number | null>;
}

export interface LiveVoiceCallDependencies<Stream> {
  readonly acquireMedia: () => Promise<LiveVoiceMedia<Stream>>;
  /** Runs while the microphone and ICE are set up, to hide the provider's startup. */
  readonly prepare: () => Promise<void>;
  readonly createPeer: () => LiveVoicePeer<Stream>;
  readonly start: (
    offerSdp: string,
  ) => Promise<{ readonly callId: string; readonly answerSdp: string }>;
  readonly stop: (dropped: boolean) => Promise<void>;
}

/** One WebRTC negotiation and teardown; the registry decides when to run it. */
export class LiveVoiceCall<Stream> {
  private media: LiveVoiceMedia<Stream> | null = null;
  private peer: LiveVoicePeer<Stream> | null = null;
  private starting: Promise<string> | null = null;
  private stopping: Promise<void> | null = null;
  private serverRequest: Promise<unknown> | null = null;
  private closed = false;
  private held = false;
  private readonly dependencies: LiveVoiceCallDependencies<Stream>;

  constructor(dependencies: LiveVoiceCallDependencies<Stream>) {
    this.dependencies = dependencies;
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
    if (this.closed) throw new Error("Live voice was ended.");
    try {
      const prepared = (this.serverRequest = this.dependencies.prepare());
      const [media] = await Promise.all([
        this.dependencies.acquireMedia().then((media) => {
          if (this.closed) {
            for (const track of media.tracks) track.stop();
            throw new Error("Live voice was ended.");
          }
          this.media = media;
          this.applyMicrophone();
          return media;
        }),
        prepared,
      ]);
      if (this.closed) throw new Error("Live voice was ended.");
      const peer = this.dependencies.createPeer();
      this.peer = peer;
      peer.addMedia(media.stream);
      if (this.held) peer.hold();
      const offer = await peer.createOffer();
      if (this.closed) throw new Error("Live voice was ended.");
      await peer.setLocalDescription(offer);
      if (this.closed) throw new Error("Live voice was ended.");
      await peer.waitForIceGathering();
      // A remote answerer needs the gathered candidates, which only the local description has.
      const sdp = peer.localDescriptionSdp() ?? offer.sdp;
      if (!sdp) throw new Error("The browser did not produce a WebRTC offer.");
      // The provider's SDP parser fails with "EOF" without the final line terminator.
      const offerSdp = sdp.endsWith("\r\n") ? sdp : `${sdp}\r\n`;
      if (this.closed) throw new Error("Live voice was ended.");
      const { callId, answerSdp } = await (this.serverRequest = this.dependencies.start(offerSdp));
      if (this.closed) throw new Error("Live voice was ended.");
      await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      if (this.closed) throw new Error("Live voice was ended.");
      return callId;
    } catch (error) {
      await this.stop(true);
      throw error;
    }
  }

  private applyMicrophone(): void {
    for (const track of this.media?.tracks ?? []) track.enabled = !this.held;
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

  cancelReply(): void {
    this.peer?.cancelReply();
  }

  setPlaybackMuted(muted: boolean): void {
    this.peer?.setPlaybackMuted(muted);
  }

  /**
   * Ends the call locally and on the server. Safe to call repeatedly. `dropped` says that it
   * failed, rather than that the user ended it.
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

  /** Releases media and the peer; the server already ended the call. */
  close(): void {
    this.closed = true;
    this.peer?.close();
    for (const track of this.media?.tracks ?? []) track.stop();
    this.peer = null;
    this.media = null;
  }
}
