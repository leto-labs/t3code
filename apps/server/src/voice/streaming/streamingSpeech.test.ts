import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as NodeUtil from "node:util";

import * as ServerSettings from "../../serverSettings.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as ElevenLabsStreamingStt from "./ElevenLabsStreamingStt.ts";
import * as ElevenLabsStreamingTts from "./ElevenLabsStreamingTts.ts";
import { StreamingStt } from "./StreamingStt.ts";
import { StreamingTts } from "./StreamingTts.ts";

const KEY = "xi-secret-key";

/** An open `ws` socket whose other end is the test. */
class FakeSocket extends EventTarget {
  readonly readyState = 1;
  readonly closed = Deferred.makeUnsafe<number | undefined>();
  readonly url: string;
  readonly options: Socket.WebSocketConstructorOptions | undefined;
  readonly sent: Queue.Queue<Record<string, unknown>>;
  constructor(
    url: string,
    options: Socket.WebSocketConstructorOptions | undefined,
    sent: FakeSocket["sent"],
  ) {
    super();
    this.url = url;
    this.options = options;
    this.sent = sent;
  }
  send(data: string | Uint8Array) {
    Queue.offerUnsafe(this.sent, JSON.parse(String(data)));
  }
  close(code?: number) {
    Deferred.doneUnsafe(this.closed, Effect.succeed(code));
  }
  terminate() {
    this.drop(1006);
  }
  pause() {}
  resume() {}
  receive(...messages: ReadonlyArray<object>) {
    for (const message of messages)
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  drop(code: number, reason = "") {
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

const layerCloudSpeech = (credentials: { elevenlabs?: string }) =>
  CloudSpeech.layer.pipe(
    Layer.provide(ServerSettings.layerTest({ cloudSpeechCredentials: credentials })),
    Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("No HTTP request in this test")),
      ),
    ),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
const layerSavedKey = layerCloudSpeech({ elevenlabs: KEY });

const makeFake = Effect.gen(function* () {
  const opened = yield* Deferred.make<FakeSocket>();
  const sent = yield* Queue.unbounded<Record<string, unknown>>();
  const layer = Layer.merge(
    layerSavedKey,
    Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
      const socket = new FakeSocket(url, options, sent);
      const listen = socket.addEventListener.bind(socket);
      socket.addEventListener = (type: string, ...rest: [(event: Event) => void]) => {
        listen(type, ...rest);
        // Messages sent before the client listens would be lost.
        if (type === "message") Deferred.doneUnsafe(opened, Effect.succeed(socket));
      };
      return socket as Socket.WebSocketLike;
    }),
  );
  return { layer, opened: Deferred.await(opened) };
});

const openStt = Effect.fnUntraced(function* (
  options: { language?: string; endOfTurnSilenceMs?: number } = {},
) {
  const fake = yield* makeFake;
  const stt = yield* StreamingStt.pipe(
    Effect.provide(ElevenLabsStreamingStt.layer.pipe(Layer.provide(fake.layer))),
  );
  const connecting = yield* Effect.forkChild(stt.connect(options));
  const socket = yield* fake.opened;
  socket.receive({ message_type: "session_started", session_id: "s", config: {} });
  return { socket, connection: yield* Fiber.join(connecting) };
});

const openTts = Effect.gen(function* () {
  const fake = yield* makeFake;
  const tts = yield* StreamingTts.pipe(
    Effect.provide(ElevenLabsStreamingTts.layer.pipe(Layer.provide(fake.layer))),
  );
  const connection = yield* tts.connect();
  return { socket: yield* fake.opened, connection };
});

const pcm = (...samples: ReadonlyArray<number>) => new Uint8Array(Int16Array.from(samples).buffer);
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const audio = (contextId: string, bytes: Uint8Array) => ({ contextId, audio: base64(bytes) });

it.effect("predicts a pause, resumes, and commits only the finished turn", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openStt({ language: "en" });
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe("wss://api.elevenlabs.io/v1/speech-to-text/realtime");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model_id: "scribe_v3_live",
      audio_format: "pcm_16000",
      commit_strategy: "turn_prediction",
      eager_end_of_turn_threshold: "0.6",
      end_of_turn_silence_ms: "500",
      vad_silence_threshold_secs: "2.5",
      language_code: "en",
    });
    expect(socket.options).toMatchObject({ headers: { "xi-api-key": KEY } });

    yield* connection.send(pcm(1, 2));
    expect(yield* Queue.take(socket.sent)).toEqual({
      message_type: "input_audio_chunk",
      audio_base_64: base64(pcm(1, 2)),
      commit: false,
      sample_rate: 16_000,
    });
    socket.receive(
      { message_type: "partial_transcript", text: "hel" },
      { message_type: "a_later_type", text: "?" },
      { message_type: "eager_end_of_turn", text: "hello", turn_probability: 0.64 },
      { message_type: "partial_transcript", text: "Hello," },
      { message_type: "turn_resumed", text: "hello there" },
      { message_type: "eager_end_of_turn", text: "hello there", turn_probability: 0.72 },
      { message_type: "committed_transcript", text: "hello there" },
      { message_type: "committed_transcript", text: " " },
    );
    expect(yield* connection.events.pipe(Stream.take(6), Stream.runCollect)).toEqual([
      { type: "partial", text: "hel" },
      { type: "paused", text: "hello" },
      { type: "partial", text: "hello there" },
      { type: "paused", text: "hello there" },
      { type: "committed", text: "hello there" },
      { type: "partial", text: "" },
    ]);
  }),
);

it.effect.each([
  ["auth_error", { _tag: "StreamingSpeechKeyRejectedError" }],
  ["quota_exceeded", { _tag: "StreamingSpeechLimitError", limit: "quota" }],
  ["rate_limited", { _tag: "StreamingSpeechLimitError", limit: "rate" }],
  ["transcriber_error", { _tag: "StreamingSpeechProviderError", code: "transcriber_error" }],
  [
    "transcriber_error",
    { _tag: "StreamingSpeechLimitError", limit: "quota" },
    "You have used all your credits",
  ],
  [
    "transcriber_error",
    { _tag: "StreamingSpeechProviderError", code: "transcriber_error" },
    "Could not load the credits configuration",
  ],
  ["sk_or_a_spoken_word", { _tag: "StreamingSpeechProviderError", code: "unrecognized" }],
] as const)("ends transcription with a typed error on %s", ([message_type, expected, words = ""]) =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openStt();
    socket.receive({ message_type, error: `${words}: my private words` });
    const error = yield* Effect.flip(Stream.runDrain(connection.events));
    expect(error).toMatchObject(expected);
    expect(NodeUtil.inspect(error, { depth: 9 })).not.toContain("private words");
    expect(yield* Effect.flip(connection.send(pcm(1)))).toBe(error);
  }),
);

it.effect("needs a saved key", () =>
  Effect.gen(function* () {
    const stt = yield* StreamingStt.pipe(
      Effect.provide(
        ElevenLabsStreamingStt.layer.pipe(
          Layer.provide(
            Layer.merge(
              layerCloudSpeech({}),
              Layer.succeed(Socket.WebSocketConstructor, () => {
                throw new Error("Connected without a key");
              }),
            ),
          ),
        ),
      ),
    );
    expect((yield* Effect.flip(stt.connect()))._tag).toBe("StreamingSpeechKeyMissingError");
  }),
);

/** A real `ws` server, and the services that reach it instead of ElevenLabs. */
const serve = Effect.fnUntraced(function* (options: NodeWS.ServerOptions = {}) {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocketServer({ port: 0, ...options })),
    (running) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of running.clients) client.terminate();
            running.close(() => resolve());
          }),
      ),
  );
  if (!server.address())
    yield* Effect.promise(
      () => new Promise<void>((resolve) => server.once("listening", () => resolve())),
    );
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Missing port");
  const sockets = Layer.effect(
    Socket.WebSocketConstructor,
    Effect.map(
      Socket.WebSocketConstructor,
      (open) => (url, socketOptions) =>
        open(`ws://127.0.0.1:${address.port}/${new URL(url).search}`, socketOptions),
    ),
  ).pipe(Layer.provide(NodeWS.layerWebSocketConstructor));
  return { server, layer: Layer.merge(layerSavedKey, sockets) };
});

it.effect.each(["handshake", "message", "close"])(
  "remembers denied model access at %s across calls, but never a dropped connection",
  (denial) =>
    Effect.gen(function* () {
      const queries: URLSearchParams[] = [];
      const { server, layer } = yield* serve({
        verifyClient: ({ req }, done) => {
          queries.push(new URL(req.url!, "http://localhost").searchParams);
          if (queries.length === 2 && denial === "handshake") return done(false, 403);
          done(true);
        },
      });
      server.on("connection", (client) => {
        if (queries.length === 1) return client.terminate();
        if (queries.length === 2) {
          if (denial === "close") return client.close(1008, "model_access_denied");
          client.send(JSON.stringify({ message_type: "auth_error", error: "model_access_denied" }));
          return;
        }
        client.send(JSON.stringify({ message_type: "session_started" }));
      });
      const stt = yield* StreamingStt.pipe(
        Effect.provide(ElevenLabsStreamingStt.layer.pipe(Layer.provide(layer))),
      );
      expect((yield* Effect.flip(stt.connect()))._tag).toBe("StreamingSpeechConnectionError");
      yield* Effect.scoped(stt.connect());
      yield* Effect.scoped(stt.connect({ language: "de", endOfTurnSilenceMs: 100 }));
      expect(queries.map((query) => query.get("model_id"))).toEqual([
        "scribe_v3_live",
        "scribe_v3_live",
        "scribe_v2_realtime",
        "scribe_v2_realtime",
      ]);
      expect(Object.fromEntries(queries[2]!)).toEqual({
        model_id: "scribe_v2_realtime",
        audio_format: "pcm_16000",
        commit_strategy: "vad",
        vad_silence_threshold_secs: "0.7",
      });
      expect(queries[3]!.get("language_code")).toBe("de");
      expect(queries[3]!.get("vad_silence_threshold_secs")).toBe("0.192");
    }),
);

it.effect("reports a rejected key and retries v3 next time if neither model opens", () =>
  Effect.gen(function* () {
    const models: Array<string | null> = [];
    const { layer } = yield* serve({
      verifyClient: ({ req }, done) => {
        models.push(new URL(req.url!, "http://localhost").searchParams.get("model_id"));
        done(false, models.length <= 2 ? 403 : 401);
      },
    });
    const stt = yield* StreamingStt.pipe(
      Effect.provide(ElevenLabsStreamingStt.layer.pipe(Layer.provide(layer))),
    );
    expect((yield* Effect.flip(stt.connect()))._tag).toBe("StreamingSpeechKeyRejectedError");
    expect((yield* Effect.flip(stt.connect()))._tag).toBe("StreamingSpeechKeyRejectedError");
    expect(models).toEqual(["scribe_v3_live", "scribe_v2_realtime", "scribe_v3_live"]);
  }),
);

it.effect("reports model access denied when neither model is available", () =>
  Effect.gen(function* () {
    const { server, layer } = yield* serve();
    server.on("connection", (client) => client.close(1008, "model_access_denied"));
    const stt = yield* StreamingStt.pipe(
      Effect.provide(ElevenLabsStreamingStt.layer.pipe(Layer.provide(layer))),
    );
    expect(yield* Effect.flip(stt.connect())).toMatchObject({
      _tag: "StreamingSpeechProviderError",
      code: "model_access_denied",
    });
  }),
);

// `ws` reports the status only in a message, and its error holds the request and so the key.
it.effect("reports a key the handshake rejects without exposing it", () =>
  Effect.gen(function* () {
    const { layer } = yield* serve({ verifyClient: (_info, done) => done(false, 401) });
    const tts = yield* StreamingTts.pipe(
      Effect.provide(ElevenLabsStreamingTts.layer.pipe(Layer.provide(layer))),
    );
    const error = yield* Effect.flip(tts.connect());
    expect(error._tag).toBe("StreamingSpeechKeyRejectedError");
    expect(NodeUtil.inspect(error, { depth: 9, showHidden: true })).not.toContain(KEY);
  }),
);

// Until the close completes, `ws` rejects writes, which must not hide the close's reason.
it.effect.each(["quota_exceeded", "You have used all your credits. key=xi-secret-key"])(
  "reports why ElevenLabs closed when a write meets the close: %s",
  (reason) =>
    Effect.gen(function* () {
      const { server, layer } = yield* serve();
      server.on("connection", (client) => {
        client.send(JSON.stringify({ message_type: "session_started" }));
        client.once("message", () => client.close(1008, reason));
      });
      const stt = yield* StreamingStt.pipe(
        Effect.provide(ElevenLabsStreamingStt.layer.pipe(Layer.provide(layer))),
      );
      const connection = yield* stt.connect();
      const error = yield* connection.send(pcm(1)).pipe(Effect.forever, Effect.flip);
      expect(error).toMatchObject({ _tag: "StreamingSpeechLimitError", limit: "quota" });
      expect(NodeUtil.inspect(error, { depth: 9, showHidden: true })).not.toContain(KEY);
      expect(yield* Effect.flip(Stream.runDrain(connection.events))).toBe(error);
    }),
);

it.effect("speaks a reply while it is being written", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openTts;
    const url = new URL(socket.url);
    expect(url.pathname).toBe(
      `/v1/text-to-speech/${CloudSpeech.ELEVENLABS_DEFAULT_VOICE}/multi-stream-input`,
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      model_id: "eleven_flash_v2_5",
      output_format: "pcm_24000",
    });
    expect(socket.url).not.toContain(KEY);
    expect(socket.options).toMatchObject({ headers: { "xi-api-key": KEY } });

    const { contextId, ...reply } = yield* connection.startReply;
    for (const delta of ["Hel", "lo the", "re. ", "How"]) yield* reply.write(delta);
    yield* reply.flush;
    // The model stops to run a tool; ElevenLabs closes contexts it hears nothing from.
    yield* TestClock.adjust("60 seconds");
    yield* reply.write(" are you");
    yield* reply.finish;
    yield* reply.write("ignored ");
    const sent = yield* Queue.takeAll(socket.sent);
    expect(sent.map(({ generation_config: _, ...message }) => message)).toEqual([
      { context_id: contextId, text: " " },
      { context_id: contextId, text: "Hello " },
      { context_id: contextId, text: "there. " },
      { context_id: contextId, text: "How ", flush: true },
      { context_id: contextId, text: "" },
      { context_id: contextId, text: "are " },
      { context_id: contextId, text: "you ", flush: true },
      { context_id: contextId, close_context: true },
    ]);

    // Each chunk's times start at its own audio; the second starts 2 ms into the reply.
    const first = new Uint8Array(96);
    socket.receive(
      {
        ...audio(contextId, first),
        alignment: {
          chars: ["H", "i", " ", "y"],
          charStartTimesMs: [0, 1, 1, 2],
          charDurationsMs: [1, 0, 1, 0],
        },
      },
      {
        ...audio(contextId, pcm(7)),
        alignment: { chars: ["o"], char_start_times_ms: [3], chars_durations_ms: [4] },
      },
      { ...audio(contextId, pcm(8)), alignment: { chars: "oops" } },
      { contextId, isFinal: true },
    );
    const events = yield* connection.events.pipe(Stream.take(4), Stream.runCollect);
    expect(events).toMatchObject([
      { type: "audio", contextId, words: [{ text: "Hi", startMs: 0, endMs: 1 }] },
      { type: "audio", contextId, words: [] },
      { type: "audio", contextId, words: [] },
      { type: "finished", contextId, words: [{ text: "yo", startMs: 2, endMs: 9 }] },
    ]);
    expect(events.map((event) => (event.type === "audio" ? base64(event.pcm) : ""))).toEqual([
      base64(first),
      base64(pcm(7)),
      base64(pcm(8)),
      "",
    ]);
  }),
);

it.effect("emits nothing more from a canceled reply and speaks the next one", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openTts;
    const canceled = yield* connection.startReply;
    yield* canceled.write("Never mind ");
    yield* Queue.takeAll(socket.sent);
    const heard = yield* Queue.unbounded<string>();
    const proceed = yield* Deferred.make<void>();
    yield* connection.events.pipe(
      Stream.runForEach((event) =>
        Queue.offer(heard, `${event.contextId} ${event.type}`).pipe(
          Effect.andThen(Deferred.await(proceed)),
        ),
      ),
      Effect.forkScoped,
    );
    // The first is with the consumer when the user interrupts; the second is already queued.
    socket.receive(audio(canceled.contextId, pcm(1)), audio(canceled.contextId, pcm(2)));
    expect(yield* Queue.take(heard)).toBe(`${canceled.contextId} audio`);

    yield* canceled.cancel;
    yield* canceled.write("too late ");
    expect(yield* Queue.take(socket.sent)).toEqual({
      context_id: canceled.contextId,
      close_context: true,
    });
    const next = yield* connection.startReply;
    yield* next.write("Sure ");
    expect((yield* Queue.take(socket.sent)).context_id).toBe(next.contextId);
    socket.receive(
      audio(canceled.contextId, pcm(3)),
      { contextId: canceled.contextId, isFinal: true },
      { context_id: next.contextId, audio: base64(pcm(4)) },
    );
    yield* Deferred.succeed(proceed, undefined);
    expect(yield* Queue.take(heard)).toBe(`${next.contextId} audio`);
    expect(yield* Deferred.isDone(socket.closed)).toBe(false);
  }),
);

it.effect("reports a connection that drops while speaking", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openTts;
    const reply = yield* connection.startReply;
    yield* reply.write("Hello ");
    socket.receive(audio(reply.contextId, pcm(1)));
    socket.drop(1006);
    const heard: Array<string> = [];
    const error = yield* connection.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => heard.push(event.type))),
      Effect.flip,
    );
    expect(heard).toEqual(["audio"]);
    expect(error).toMatchObject({ _tag: "StreamingSpeechConnectionError", closeCode: 1006 });
    expect(yield* Effect.flip(reply.write("more "))).toBe(error);
    expect(yield* Effect.flip(reply.write("half-a-wo"))).toBe(error);
    expect(yield* Effect.flip(reply.flush)).toBe(error);
    yield* reply.cancel;
  }),
);

it.effect("stops everything when its scope closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const { socket, connection } = yield* openTts.pipe(Scope.provide(scope));
    const reply = yield* connection.startReply;
    yield* reply.write("Hello ");
    const listening = yield* Effect.forkChild(Stream.runCollect(connection.events));
    yield* Scope.close(scope, Exit.void);
    expect(yield* Deferred.await(socket.closed)).toBe(1000);
    expect(yield* Fiber.join(listening)).toEqual([]);
    expect((yield* Effect.flip(reply.write("more ")))._tag).toBe("StreamingSpeechConnectionError");
  }),
);

it.effect("ends a connection whose audio nobody reads", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openTts;
    const reply = yield* connection.startReply;
    const { contextId } = reply;
    yield* reply.write("Hello ");
    yield* reply.finish;
    const chunk = audio(contextId, new Uint8Array(1024 * 1024));
    // Apart, so the reader takes each off the socket before the next.
    for (let sent = 0; sent < 15; sent++) {
      socket.receive(chunk);
      yield* TestClock.adjust(0);
    }
    // The last audio does not fit, so the reply must not seem complete.
    socket.receive({ ...chunk, isFinal: true });
    yield* TestClock.adjust(0);
    const error = yield* Effect.flip((yield* connection.startReply).write("more "));
    expect(error).toMatchObject({ _tag: "StreamingSpeechConnectionError", closeCode: 1008 });
    const heard: Array<string> = [];
    const ended = yield* connection.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => heard.push(event.type))),
      Effect.flip,
    );
    expect(heard).toEqual(Array(15).fill("audio"));
    expect(ended).toBe(error);
  }),
);

it.effect("makes room for the next reply when one is canceled unread", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openTts;
    const canceled = yield* connection.startReply;
    const next = yield* connection.startReply;
    const receive = Effect.fnUntraced(function* (contextId: string) {
      for (let sent = 0; sent < 10; sent++) {
        socket.receive(audio(contextId, new Uint8Array(1024 * 1024)));
        yield* TestClock.adjust(0);
      }
    });
    yield* receive(canceled.contextId);
    yield* canceled.cancel;
    yield* receive(next.contextId);
    yield* next.write("more ");
    const events = yield* connection.events.pipe(Stream.take(10), Stream.runCollect);
    expect(new Set(events.map(({ contextId }) => contextId))).toEqual(new Set([next.contextId]));
  }),
);

it.effect("fails the listener when a write fails", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openStt();
    const listening = yield* Effect.forkChild(Effect.flip(Stream.runDrain(connection.events)));
    socket.send = () => {
      throw new Error("broken pipe");
    };
    const error = yield* Effect.flip(connection.send(pcm(1)));
    expect(error._tag).toBe("StreamingSpeechConnectionError");
    expect(yield* Fiber.join(listening)).toBe(error);
    expect(yield* Deferred.await(socket.closed)).toBe(1000);
  }),
);

it.effect("fails writes once the socket closes behind a full queue", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openStt();
    const partials = Array.from({ length: 300 }, () => ({
      message_type: "partial_transcript",
      text: "hi",
    }));
    socket.receive(...partials);
    yield* TestClock.adjust(0);
    socket.drop(1011);
    const error = yield* Effect.flip(connection.send(pcm(1)));
    expect(error).toMatchObject({ _tag: "StreamingSpeechConnectionError", closeCode: 1011 });
    let heard = 0;
    const ended = yield* connection.events.pipe(
      Stream.runForEach(() => Effect.sync(() => heard++)),
      Effect.flip,
    );
    expect(heard).toBe(300);
    expect(ended).toBe(error);
  }),
);

it.effect("reports a provider error that the close came right after", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openStt();
    socket.receive({ message_type: "quota_exceeded", error: "No credits" });
    socket.drop(1008);
    const error = yield* Effect.flip(connection.send(pcm(1)));
    expect(error).toMatchObject({ _tag: "StreamingSpeechLimitError", limit: "quota" });
    expect(yield* Effect.flip(Stream.runDrain(connection.events))).toBe(error);
    expect(yield* Deferred.await(socket.closed)).toBe(1000);
  }),
);

it.effect("reports a provider error that arrived before a write failed", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openStt();
    socket.receive(
      { message_type: "partial_transcript", text: "hi" },
      { message_type: "quota_exceeded", error: "No credits" },
    );
    socket.send = () => {
      throw new Error("closing");
    };
    const error = yield* Effect.flip(connection.send(pcm(1)));
    expect(error).toMatchObject({ _tag: "StreamingSpeechLimitError", limit: "quota" });
  }),
);

it.effect("finishes an empty reply without holding up others when nobody reads", () =>
  Effect.gen(function* () {
    const { socket, connection } = yield* openTts;
    const speaking = yield* connection.startReply;
    for (let batch = 0; batch < 6; batch++) {
      socket.receive(...Array.from({ length: 50 }, () => audio(speaking.contextId, pcm(1))));
      yield* TestClock.adjust(0);
    }
    const empty = yield* connection.startReply;
    const finishing = yield* Effect.forkChild(empty.finish);
    yield* TestClock.adjust(0);
    const writing = yield* Effect.forkChild(speaking.write("More "));
    yield* TestClock.adjust(0);
    expect(writing.pollUnsafe()).toEqual(Exit.void);
    socket.drop(1006);
    yield* Effect.exit(Fiber.join(finishing));
    expect((yield* Effect.flip(speaking.write("more ")))._tag).toBe(
      "StreamingSpeechConnectionError",
    );
  }),
);
