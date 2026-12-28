import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import * as NodeUtil from "node:util";

import * as ServerSettings from "../../serverSettings.ts";
import * as CloudSpeech from "../../speech/CloudSpeech.ts";
import * as OpenAiStreamingStt from "./OpenAiStreamingStt.ts";
import * as OpenAiStreamingTts from "./OpenAiStreamingTts.ts";
import * as StreamingSpeechLayer from "./streamingSpeechLayer.ts";
import {
  StreamingStt,
  type StreamingSttConnection,
  type StreamingSttEvent,
} from "./StreamingStt.ts";
import { StreamingTts } from "./StreamingTts.ts";

const OPENAI_KEY = "test-openai-key";
const ELEVENLABS_KEY = "test-elevenlabs-key";
const PRIVATE_WORDS = "private words";

class FakeSocket extends EventTarget {
  readonly closed = Deferred.makeUnsafe<number | undefined>();
  readonly url: string;
  readonly options: Socket.WebSocketConstructorOptions | undefined;
  readonly readyState: number;
  readonly sent: Queue.Queue<Record<string, unknown>>;
  constructor(
    url: string,
    options: FakeSocket["options"],
    readyState: number,
    sent: FakeSocket["sent"],
  ) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = readyState;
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
  receive(...messages: ReadonlyArray<object>) {
    for (const message of messages)
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  drop(code: number) {
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

function fakeResponse(url: string, init?: RequestInit) {
  const aborted = Deferred.makeUnsafe<void>();
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  let respond: (response: Response) => void = () => {};
  const response = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  init?.signal?.addEventListener("abort", () => {
    body?.error(new Error(PRIVATE_WORDS));
    Deferred.doneUnsafe(aborted, Effect.void);
  });
  return {
    url,
    authorization: new Headers(init?.headers).get("authorization"),
    request: JSON.parse(String(init?.body)),
    aborted,
    response,
    audio: () =>
      respond(
        new Response(
          new ReadableStream({
            start(controller) {
              body = controller;
            },
          }),
        ),
      ),
    send: (...bytes: ReadonlyArray<number>) => body?.enqueue(Uint8Array.from(bytes)),
    end: () => body?.close(),
    drop: () => body?.error(new Error(PRIVATE_WORDS)),
    error: (status: number, code: string) =>
      respond(
        new Response(
          JSON.stringify({ error: { code, message: `${OPENAI_KEY}: ${PRIVATE_WORDS}` } }),
          { status },
        ),
      ),
  };
}

const setup = Effect.fnUntraced(function* (
  credentials: { openai?: string; elevenlabs?: string } = { openai: OPENAI_KEY },
  elevenLabsStatus?: number,
) {
  const connections = yield* Queue.bounded<FakeSocket>(16);
  const sent = yield* Queue.bounded<Record<string, unknown>>(16);
  const requests = yield* Queue.bounded<ReturnType<typeof fakeResponse>>(16);
  const http = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, (input, init) => {
        const exchange = fakeResponse(String(input), init);
        Queue.offerUnsafe(requests, exchange);
        return exchange.response;
      }),
    ),
  );
  const cloud = CloudSpeech.layer.pipe(
    Layer.provide(ServerSettings.layerTest({ cloudSpeechCredentials: credentials })),
    Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
    Layer.provide(Layer.mergeAll(http, NodeServices.layer, NodeCrypto.layer)),
  );
  const sockets = Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
    const status = url.includes("elevenlabs.io") ? elevenLabsStatus : undefined;
    const socket = new FakeSocket(url, options, status ? 0 : 1, sent);
    const listen = socket.addEventListener.bind(socket);
    socket.addEventListener = (type: string, ...rest: [(event: Event) => void]) => {
      listen(type, ...rest);
      if (type === "message") Queue.offerUnsafe(connections, socket);
      if (type === "open" && status) {
        queueMicrotask(() =>
          socket.dispatchEvent(
            Object.assign(new Event("error"), {
              message: `Unexpected server response: ${status}`,
              secret: ELEVENLABS_KEY,
            }),
          ),
        );
      }
    };
    return socket;
  });
  return { connections, requests, services: Layer.mergeAll(cloud, http, sockets) };
});

const pcm = (...samples: ReadonlyArray<number>) => {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => bytes.writeInt16LE(value, index * 2));
  return bytes;
};

const quiet = (ms: number) => Buffer.alloc(ms * 32);

function speech(ms = 240, low = 240, high = 480) {
  const bytes = quiet(ms);
  for (let sample = 0; sample < bytes.length / 2; sample++) {
    const level = Math.floor(sample / 320) % 2 === 0 ? low : high;
    bytes.writeInt16LE(sample % 2 === 0 ? level : -level, sample * 2);
  }
  return bytes;
}

const sendTurn = (connection: StreamingSttConnection) =>
  connection.send(speech()).pipe(Effect.andThen(connection.send(quiet(500))));

const listen = Effect.fnUntraced(function* (connection: StreamingSttConnection) {
  const events = yield* Queue.unbounded<StreamingSttEvent>();
  yield* connection.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  return events;
});

it.effect("keeps the first sound and streams partial text before committing on a pause", () =>
  Effect.gen(function* () {
    const fake = yield* setup();
    const stt = yield* StreamingStt.pipe(
      Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
    );
    const opening = yield* Effect.forkChild(
      stt.connect({ language: "EN", endOfTurnSilenceMs: 480 }),
    );
    const socket = yield* Queue.take(fake.connections);
    expect(socket.url).toBe("wss://api.openai.com/v1/realtime?intent=transcription");
    expect(socket.options).toMatchObject({ headers: { Authorization: `Bearer ${OPENAI_KEY}` } });
    expect(yield* Queue.take(socket.sent)).toEqual({
      type: "session.update",
      session: {
        type: "transcription",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24_000 },
            transcription: { model: "gpt-live-transcribe", delay: "minimal", languages: ["en"] },
            turn_detection: null,
          },
        },
      },
    });
    socket.receive({ type: "session.created" });
    yield* TestClock.adjust(0);
    expect(opening.pollUnsafe()).toBeUndefined();
    socket.receive({ type: "session.updated" });
    const connection = yield* Fiber.join(opening);
    const heard = yield* listen(connection);

    yield* connection.send(quiet(1_000));
    const onset = quiet(160);
    pcm(-600, -300, 0, 300, 600).copy(onset);
    for (const chunk of [
      onset.subarray(0, 1),
      onset.subarray(1, 4),
      onset.subarray(4, 7),
      onset.subarray(7),
    ])
      yield* connection.send(chunk);
    expect(yield* Queue.size(socket.sent)).toBe(0);
    yield* connection.send(speech());
    const first = yield* Queue.take(socket.sent);
    expect(first.type).toBe("input_audio_buffer.append");
    const payload = Buffer.from(String(first.audio), "base64");
    expect(payload.subarray(0, 14)).toEqual(pcm(-600, -400, -200, 0, 200, 400, 600));
    expect(payload.readInt16LE(160 * 48)).toBe(240);
    socket.receive({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "one",
      delta: "Hel",
    });
    expect(yield* Queue.take(heard)).toEqual({ type: "partial", text: "Hel" });
    expect(yield* Queue.size(socket.sent)).toBe(0);

    yield* connection.send(quiet(360));
    yield* connection.send(speech());
    yield* connection.send(quiet(460));
    expect(
      (yield* Queue.takeAll(socket.sent)).every(({ type }) => type === "input_audio_buffer.append"),
    ).toBe(true);
    socket.receive({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "one",
      delta: "lo",
    });
    expect(yield* Queue.take(heard)).toEqual({ type: "partial", text: "Hello" });
    yield* connection.send(quiet(20));
    expect((yield* Queue.takeAll(socket.sent)).map(({ type }) => type)).toEqual([
      "input_audio_buffer.append",
      "input_audio_buffer.commit",
    ]);

    yield* connection.send(speech());
    expect((yield* Queue.take(socket.sent)).type).toBe("input_audio_buffer.append");
    socket.receive({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "two",
      delta: "Next",
    });
    yield* TestClock.adjust(0);
    expect(yield* Queue.size(heard)).toBe(0);
    socket.receive({ type: "input_audio_buffer.committed", item_id: "one" });
    yield* connection.send(quiet(480));
    expect((yield* Queue.takeAll(socket.sent)).at(-1)?.type).toBe("input_audio_buffer.commit");
    socket.receive(
      { type: "input_audio_buffer.committed", item_id: "two" },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "two",
        transcript: "Next.",
      },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "one",
        transcript: "Hello.",
      },
    );
    expect(yield* Queue.take(heard)).toEqual({ type: "committed", text: "Hello." });
    expect(yield* Queue.take(heard)).toEqual({ type: "committed", text: "Next." });
    expect(yield* Queue.size(heard)).toBe(0);

    socket.drop(1006);
    expect(yield* Effect.flip(connection.send(pcm(1)))).toMatchObject({
      _tag: "StreamingSpeechConnectionError",
      closeCode: 1006,
    });
  }),
);

it.effect.each([
  ["a peer close", 1011],
  ["the unread byte limit", 1008],
] as const)("fails writes on %s and lets OpenAI transcripts drain", ([, closeCode]) =>
  Effect.gen(function* () {
    const fake = yield* setup();
    const stt = yield* StreamingStt.pipe(
      Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
    );
    const opening = yield* Effect.forkChild(stt.connect());
    const socket = yield* Queue.take(fake.connections);
    yield* Queue.take(socket.sent);
    socket.receive({ type: "session.updated" });
    const connection = yield* Fiber.join(opening);
    yield* sendTurn(connection);
    socket.receive({ type: "input_audio_buffer.committed", item_id: "one" });
    for (let batch = 0; batch < 6; batch++) {
      socket.receive(
        ...Array.from({ length: 50 }, () => ({
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "one",
          delta: "a",
        })),
      );
      yield* TestClock.adjust(0);
    }
    if (closeCode === 1011) {
      socket.drop(closeCode);
    } else {
      // Each partial repeats the turn so far, so these add up to more than the limit.
      socket.receive(
        {
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "one",
          delta: "a".repeat(60_000),
        },
        ...Array.from({ length: 200 }, () => ({
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "one",
          delta: "a",
        })),
      );
      yield* TestClock.adjust(0);
    }
    const error = yield* Effect.flip(connection.send(pcm(1)));
    expect(error).toMatchObject({ _tag: "StreamingSpeechConnectionError", closeCode });
    let heard = 0;
    const ended = yield* connection.events.pipe(
      Stream.runForEach(() => Effect.sync(() => heard++)),
      Effect.flip,
    );
    if (closeCode === 1011) expect(heard).toBe(300);
    else expect(heard).toBeLessThan(501);
    expect(ended).toBe(error);
  }),
);

it.effect.each([
  ["invalid_api_key", { _tag: "StreamingSpeechKeyRejectedError" }],
  ["insufficient_quota", { _tag: "StreamingSpeechLimitError", limit: "quota" }],
] as const)(
  "closes an OpenAI transcription socket when session setup returns %s",
  ([code, expected]) =>
    Effect.gen(function* () {
      const fake = yield* setup();
      const stt = yield* StreamingStt.pipe(
        Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
      );
      const opening = yield* Effect.forkChild(Effect.flip(stt.connect()));
      const socket = yield* Queue.take(fake.connections);
      yield* Queue.take(socket.sent);
      socket.receive({ type: "error", error: { code, message: `${OPENAI_KEY} ${PRIVATE_WORDS}` } });
      const error = yield* Fiber.join(opening);
      expect(error).toMatchObject(expected);
      expect(NodeUtil.inspect(error, { depth: 9, showHidden: true })).not.toMatch(
        /test-openai-key|private words/,
      );
      expect(yield* Deferred.await(socket.closed)).toBe(1000);
    }),
);

it.effect("reports an OpenAI error that the close came right after", () =>
  Effect.gen(function* () {
    const fake = yield* setup();
    const stt = yield* StreamingStt.pipe(
      Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
    );
    const opening = yield* Effect.forkChild(stt.connect());
    const socket = yield* Queue.take(fake.connections);
    yield* Queue.take(socket.sent);
    socket.receive({ type: "session.updated" });
    const connection = yield* Fiber.join(opening);
    socket.receive({ type: "error", error: { code: "insufficient_quota" } });
    socket.drop(1000);
    const error = yield* Effect.flip(connection.send(pcm(1)));
    expect(error).toMatchObject({ _tag: "StreamingSpeechLimitError", limit: "quota" });
    expect(yield* Effect.flip(Stream.runDrain(connection.events))).toBe(error);
    expect(yield* Deferred.await(socket.closed)).toBe(1000);
  }),
);

it.effect("times out a transcription session that never acknowledges its configuration", () =>
  Effect.gen(function* () {
    const fake = yield* setup();
    const stt = yield* StreamingStt.pipe(
      Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
    );
    const opening = yield* Effect.forkChild(Effect.flip(stt.connect()));
    const socket = yield* Queue.take(fake.connections);
    yield* Queue.take(socket.sent);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(opening)).toMatchObject({
      _tag: "StreamingSpeechConnectionError",
      stage: "connect",
    });
    expect(yield* Deferred.await(socket.closed)).toBe(1000);
  }),
);

it.effect(
  "emits nothing for an empty cough transcript and continues after recoverable errors",
  () =>
    Effect.gen(function* () {
      const fake = yield* setup();
      const stt = yield* StreamingStt.pipe(
        Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
      );
      const opening = yield* Effect.forkChild(stt.connect({ language: "en-US" }));
      const socket = yield* Queue.take(fake.connections);
      const update = yield* Queue.take(socket.sent);
      expect(update).toMatchObject({
        session: { audio: { input: { transcription: { model: "gpt-live-transcribe" } } } },
      });
      expect(JSON.stringify(update)).not.toContain("languages");
      socket.receive({ type: "session.updated" });
      const connection = yield* Fiber.join(opening);
      for (const item_id of ["failed", "limited"]) {
        yield* sendTurn(connection);
        socket.receive({ type: "input_audio_buffer.committed", item_id });
      }
      yield* Queue.takeAll(socket.sent);
      yield* connection.send(speech(200, 900, 2_500));
      yield* connection.send(quiet(500));
      expect(yield* Queue.size(socket.sent)).toBeGreaterThan(0);
      expect((yield* Queue.takeAll(socket.sent)).at(-1)?.type).toBe("input_audio_buffer.commit");
      socket.receive({ type: "input_audio_buffer.committed", item_id: "cough" });
      yield* sendTurn(connection);
      const rejected = (yield* Queue.takeAll(socket.sent)).at(-1);
      expect(rejected?.type).toBe("input_audio_buffer.commit");
      yield* sendTurn(connection);
      socket.receive(
        {
          type: "conversation.item.input_audio_transcription.failed",
          item_id: "failed",
          error: { code: "transcription_failed" },
        },
        {
          type: "conversation.item.input_audio_transcription.failed",
          item_id: "limited",
          error: { code: "rate_limit_exceeded" },
        },
        {
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "cough",
          transcript: " ",
        },
        { type: "error", error: { code: "rate_limit_exceeded" } },
        {
          type: "error",
          error: { code: "input_audio_buffer_commit_empty", event_id: rejected?.event_id },
        },
        {
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "good",
          transcript: "Good.",
        },
        { type: "input_audio_buffer.committed", item_id: "good" },
      );
      expect(yield* connection.events.pipe(Stream.take(1), Stream.runCollect)).toEqual([
        { type: "committed", text: "Good." },
      ]);
      expect(yield* Deferred.isDone(socket.closed)).toBe(false);
    }),
);

it.effect("releases later transcripts when an earlier committed turn never completes", () =>
  Effect.gen(function* () {
    const fake = yield* setup();
    const stt = yield* StreamingStt.pipe(
      Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
    );
    const opening = yield* Effect.forkChild(stt.connect());
    const socket = yield* Queue.take(fake.connections);
    yield* Queue.take(socket.sent);
    socket.receive({ type: "session.updated" });
    const connection = yield* Fiber.join(opening);
    const heard = yield* listen(connection);
    yield* sendTurn(connection);
    socket.receive(
      { type: "input_audio_buffer.committed", item_id: "stalled" },
      {
        type: "conversation.item.input_audio_transcription.delta",
        item_id: "stalled",
        delta: "Stalled",
      },
    );
    yield* sendTurn(connection);
    socket.receive(
      { type: "input_audio_buffer.committed", item_id: "next" },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "next",
        transcript: "Next.",
      },
    );
    expect(yield* Queue.take(heard)).toEqual({ type: "partial", text: "Stalled" });
    // Text that still arrives restarts the wait.
    yield* TestClock.adjust("9 seconds");
    socket.receive({
      type: "conversation.item.input_audio_transcription.delta",
      item_id: "stalled",
      delta: " on",
    });
    expect(yield* Queue.take(heard)).toEqual({ type: "partial", text: "Stalled on" });
    yield* TestClock.adjust("9 seconds");
    expect(yield* Queue.size(heard)).toBe(0);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(heard)).toEqual({ type: "partial", text: "" });
    expect(yield* Queue.take(heard)).toEqual({ type: "committed", text: "Next." });
    yield* sendTurn(connection);
    socket.receive(
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "stalled",
        transcript: "Too late.",
      },
      { type: "input_audio_buffer.committed", item_id: "last" },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "last",
        transcript: "Last.",
      },
    );
    expect(yield* Queue.take(heard)).toEqual({ type: "committed", text: "Last." });
  }),
);

it.effect.each([
  ["a completed transcript", { type: "committed", text: "Old." }],
  ["only a preview", { type: "partial", text: "" }],
] as const)(
  "releases later text when the previous commit has %s and no acknowledgment",
  ([, expected]) =>
    Effect.gen(function* () {
      const fake = yield* setup();
      const stt = yield* StreamingStt.pipe(
        Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
      );
      const opening = yield* Effect.forkChild(stt.connect());
      const socket = yield* Queue.take(fake.connections);
      yield* Queue.take(socket.sent);
      socket.receive({ type: "session.updated" });
      const connection = yield* Fiber.join(opening);
      const heard = yield* listen(connection);

      yield* connection.send(speech());
      socket.receive({
        type: "conversation.item.input_audio_transcription.delta",
        item_id: "unacknowledged",
        delta: "Old",
      });
      expect(yield* Queue.take(heard)).toEqual({ type: "partial", text: "Old" });
      yield* connection.send(quiet(480));
      expect((yield* Queue.takeAll(socket.sent)).map(({ type }) => type)).toEqual([
        "input_audio_buffer.append",
        "input_audio_buffer.append",
      ]);
      yield* connection.send(quiet(20));
      expect((yield* Queue.takeAll(socket.sent)).at(-1)?.type).toBe("input_audio_buffer.commit");
      if (expected.type === "committed") {
        socket.receive({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "unacknowledged",
          transcript: "Old.",
        });
      }
      yield* sendTurn(connection);
      socket.receive(
        { type: "input_audio_buffer.committed", item_id: "next" },
        {
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "next",
          transcript: "Next.",
        },
      );
      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.take(heard)).toEqual(expected);
      expect(yield* Queue.take(heard)).toEqual({ type: "committed", text: "Next." });
      yield* connection.send(speech());
      socket.receive(
        { type: "input_audio_buffer.committed", item_id: "unacknowledged" },
        {
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "unacknowledged",
          transcript: "Too late.",
        },
        {
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "live",
          delta: "Now",
        },
      );
      expect(yield* Queue.take(heard)).toEqual({ type: "partial", text: "Now" });
    }),
);

it.effect.each([
  ["the expired turn's late acknowledgment", false],
  ["an acknowledgment for the next turn after the expired turn's acknowledgment is lost", true],
] as const)("recovers after absorbing %s", ([, wasLost]) =>
  Effect.gen(function* () {
    const fake = yield* setup();
    const stt = yield* StreamingStt.pipe(
      Effect.provide(OpenAiStreamingStt.layer.pipe(Layer.provide(fake.services))),
    );
    const opening = yield* Effect.forkChild(stt.connect());
    const socket = yield* Queue.take(fake.connections);
    yield* Queue.take(socket.sent);
    socket.receive({ type: "session.updated" });
    const connection = yield* Fiber.join(opening);
    const heard = yield* listen(connection);

    yield* sendTurn(connection);
    yield* TestClock.adjust("10 seconds");
    yield* sendTurn(connection);
    socket.receive(
      { type: "conversation.item.input_audio_transcription.delta", item_id: "old", delta: "Old" },
      { type: "input_audio_buffer.committed", item_id: "old" },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "old",
        transcript: "Old.",
      },
    );
    if (wasLost) {
      yield* TestClock.adjust("10 seconds");
      yield* sendTurn(connection);
    }
    socket.receive(
      { type: "input_audio_buffer.committed", item_id: "next" },
      {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "next",
        transcript: "Next.",
      },
    );
    yield* TestClock.adjust(0);
    expect(yield* Queue.size(heard)).toBe(1);
    expect(yield* Queue.take(heard)).toEqual({ type: "committed", text: "Next." });
  }),
);

const openTts = Effect.gen(function* () {
  const fake = yield* setup();
  const tts = yield* StreamingTts.pipe(
    Effect.provide(OpenAiStreamingTts.layer.pipe(Layer.provide(fake.services))),
  );
  return { requests: fake.requests, connection: yield* tts.connect() };
});

it.effect("holds small writes until a flush and skips pieces made only of symbols", () =>
  Effect.gen(function* () {
    const { requests, connection } = yield* openTts;
    const reply = yield* connection.startReply;
    for (const part of ["3.", "14", " in file.", "ts...", " e.", "g.", " here."])
      yield* reply.write(part);
    yield* TestClock.adjust(0);
    expect(yield* Queue.size(requests)).toBe(0);
    yield* reply.flush;
    const speech = yield* Queue.take(requests);
    expect(speech.request.input).toBe("3.14 in file.ts... e.g. here.");
    speech.audio();
    speech.end();

    yield* reply.write("... 🦊 !");
    yield* reply.finish;
    expect(yield* connection.events.pipe(Stream.take(1), Stream.runCollect)).toEqual([
      { type: "finished", contextId: reply.contextId, words: [] },
    ]);
    expect(yield* Queue.size(requests)).toBe(0);
  }),
);

it.effect(
  "sends a bounded piece without a flush and preserves spaces and surrogate pairs at the cutoff",
  () =>
    Effect.gen(function* () {
      const { requests, connection } = yield* openTts;
      const reply = yield* connection.startReply;
      const words = "word ".repeat(59).trimEnd();
      yield* reply.write(words + " unfinished");
      const first = yield* Queue.take(requests);
      expect(first.request.input).toBe(words);
      first.audio();
      first.end();
      yield* reply.flush;
      const remainder = yield* Queue.take(requests);
      expect(remainder.request.input).toBe("unfinished");
      remainder.audio();
      remainder.end();

      const prefix = "a".repeat(299);
      yield* reply.write(prefix + "🦊b");
      const longWord = yield* Queue.take(requests);
      expect(longWord.request.input).toBe(prefix);
      longWord.audio();
      longWord.end();
      yield* reply.finish;
      const final = yield* Queue.take(requests);
      expect(final.request.input).toBe("🦊b");
      final.audio();
      final.end();
    }),
);

it.effect("starts speech pieces concurrently and plays whole PCM samples in text order", () =>
  Effect.gen(function* () {
    const { requests, connection } = yield* openTts;
    const reply = yield* connection.startReply;
    const heard = yield* Effect.forkChild(
      connection.events.pipe(Stream.take(5), Stream.runCollect),
    );
    yield* reply.write("Hel");
    yield* reply.write("lo.");
    yield* reply.flush;
    yield* reply.write("Next!");
    yield* reply.flush;
    yield* reply.write("Last");
    yield* reply.finish;
    const first = yield* Queue.take(requests);
    const second = yield* Queue.take(requests);
    expect(first).toMatchObject({
      url: "https://api.openai.com/v1/audio/speech",
      authorization: `Bearer ${OPENAI_KEY}`,
      request: {
        model: "gpt-4o-mini-tts",
        input: "Hello.",
        voice: "alloy",
        stream_format: "audio",
        response_format: "pcm",
      },
    });
    expect(second.request.input).toBe("Next!");
    second.audio();
    second.send(3, 0);
    second.end();
    first.audio();
    first.send(1, 0, 2);
    yield* TestClock.adjust(0);
    expect(yield* Queue.size(requests)).toBe(0);
    first.send(0);
    first.end();
    const third = yield* Queue.take(requests);
    expect(third.request.input).toBe("Last");
    third.audio();
    third.send(4, 0);
    third.end();
    expect(
      (yield* Fiber.join(heard)).map((event) => [
        event.type,
        event.contextId,
        event.words,
        ...(event.type === "audio" ? [...event.pcm] : []),
      ]),
    ).toEqual([
      ["audio", reply.contextId, [], 1, 0],
      ["audio", reply.contextId, [], 2, 0],
      ["audio", reply.contextId, [], 3, 0],
      ["audio", reply.contextId, [], 4, 0],
      ["finished", reply.contextId, []],
    ]);
  }),
);

it.effect("cancels both an open speech body and a pending request and discards queued audio", () =>
  Effect.gen(function* () {
    const { requests, connection } = yield* openTts;
    const reply = yield* connection.startReply;
    const heard = yield* Queue.bounded<string>(4);
    const proceed = yield* Deferred.make<void>();
    yield* connection.events.pipe(
      Stream.runForEach((event) =>
        Queue.offer(heard, `${event.contextId} ${event.type}`).pipe(
          Effect.andThen(Deferred.await(proceed)),
        ),
      ),
      Effect.forkScoped,
    );
    yield* reply.write("First!");
    yield* reply.flush;
    yield* reply.write("Second!");
    yield* reply.flush;
    const first = yield* Queue.take(requests);
    const second = yield* Queue.take(requests);
    first.audio();
    first.send(1, 0);
    expect(yield* Queue.take(heard)).toBe(`${reply.contextId} audio`);
    first.send(2, 0);
    yield* TestClock.adjust(0);
    yield* reply.cancel;
    yield* Deferred.await(first.aborted);
    yield* Deferred.await(second.aborted);
    yield* reply.finish;
    const next = yield* connection.startReply;
    yield* next.write("Sure.");
    yield* next.finish;
    const speech = yield* Queue.take(requests);
    expect(speech.request.input).toBe("Sure.");
    speech.audio();
    speech.send(3, 0);
    speech.end();
    yield* Deferred.succeed(proceed, undefined);
    expect(yield* Queue.take(heard)).toBe(`${next.contextId} audio`);
    expect(yield* Queue.take(heard)).toBe(`${next.contextId} finished`);
  }),
);

it.effect.each([
  [401, "invalid_api_key", { _tag: "StreamingSpeechKeyRejectedError" }],
  [429, "insufficient_quota", { _tag: "StreamingSpeechLimitError", limit: "quota" }],
  [429, "rate_limit_exceeded", { _tag: "StreamingSpeechLimitError", limit: "rate" }],
  [200, "drop", { _tag: "StreamingSpeechConnectionError" }],
] as const)("reports a sanitized speech failure for %s %s", ([status, code, expected]) =>
  Effect.gen(function* () {
    const { requests, connection } = yield* openTts;
    const reply = yield* connection.startReply;
    yield* reply.write(`${PRIVATE_WORDS}.`);
    yield* reply.finish;
    const exchange = yield* Queue.take(requests);
    if (status === 200) {
      exchange.audio();
      exchange.drop();
    } else {
      exchange.error(status, code);
    }
    const error = yield* Effect.flip(Stream.runDrain(connection.events));
    expect(error).toMatchObject(expected);
    for (const write of [reply.write("More."), reply.flush, reply.finish]) {
      expect(yield* Effect.flip(write)).toBe(error);
    }
    expect(NodeUtil.inspect(error, { depth: 9, showHidden: true })).not.toMatch(
      /test-openai-key|private words/,
    );
  }),
);

it.effect.each([
  ["waiting for headers", false],
  ["waiting for audio", true],
] as const)("aborts silent speech after ten seconds while %s", ([, sendHeaders]) =>
  Effect.gen(function* () {
    const { requests, connection } = yield* openTts;
    const reply = yield* connection.startReply;
    yield* reply.write("Speaking.");
    yield* reply.finish;
    const speech = yield* Queue.take(requests);
    if (sendHeaders) speech.audio();
    yield* TestClock.adjust("10 seconds");
    yield* Deferred.await(speech.aborted);
    expect(yield* Effect.flip(Stream.runDrain(connection.events))).toMatchObject({
      _tag: "StreamingSpeechConnectionError",
    });
  }),
);

it.effect(
  "continues streaming past the first response deadline but keeps the whole request deadline",
  () =>
    Effect.gen(function* () {
      const { requests, connection } = yield* openTts;
      const reply = yield* connection.startReply;
      yield* reply.write("Speaking.");
      yield* reply.finish;
      const speech = yield* Queue.take(requests);
      speech.audio();
      speech.send(1, 0);
      const heard = yield* Queue.bounded<number>(2);
      const listening = yield* Effect.forkChild(
        connection.events.pipe(
          Stream.runForEach((event) =>
            event.type === "audio" ? Queue.offer(heard, event.pcm[0] ?? 0) : Effect.void,
          ),
          Effect.flip,
        ),
      );
      expect(yield* Queue.take(heard)).toBe(1);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Deferred.isDone(speech.aborted)).toBe(false);
      speech.send(2, 0);
      expect(yield* Queue.take(heard)).toBe(2);
      yield* TestClock.adjust("110 seconds");
      expect(yield* Fiber.join(listening)).toMatchObject({
        _tag: "StreamingSpeechConnectionError",
      });
      yield* Deferred.await(speech.aborted);
    }),
);

it.effect("closes OpenAI's socket and cancels speech requests when their scope closes", () =>
  Effect.gen(function* () {
    const fake = yield* setup();
    const layer = StreamingSpeechLayer.layer.pipe(Layer.provide(fake.services));
    yield* Effect.gen(function* () {
      const stt = yield* StreamingStt;
      const tts = yield* StreamingTts;
      const scope = yield* Scope.make();
      const opening = yield* Effect.forkChild(stt.connect().pipe(Scope.provide(scope)));
      const socket = yield* Queue.take(fake.connections);
      yield* Queue.take(socket.sent);
      socket.receive({ type: "session.updated" });
      const listening = yield* Fiber.join(opening);
      const speaking = yield* tts.connect().pipe(Scope.provide(scope));
      const reply = yield* speaking.startReply;
      yield* reply.write("Speaking.");
      yield* reply.flush;
      const exchange = yield* Queue.take(fake.requests);
      exchange.audio();
      yield* Scope.close(scope, Exit.void);
      expect(yield* Deferred.await(socket.closed)).toBe(1000);
      yield* Deferred.await(exchange.aborted);
      expect(yield* Stream.runCollect(listening.events)).toEqual([]);
      expect(yield* Stream.runCollect(speaking.events)).toEqual([]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("requires a saved key for either connection", () =>
  Effect.gen(function* () {
    const fake = yield* setup({});
    yield* Effect.gen(function* () {
      const stt = yield* StreamingStt;
      const tts = yield* StreamingTts;
      expect(yield* Effect.flip(stt.connect())).toMatchObject({
        _tag: "StreamingSpeechKeyMissingError",
      });
      expect(yield* Effect.flip(tts.connect())).toMatchObject({
        _tag: "StreamingSpeechKeyMissingError",
      });
      expect(yield* Queue.size(fake.connections)).toBe(0);
      expect(yield* Queue.size(fake.requests)).toBe(0);
    }).pipe(Effect.provide(StreamingSpeechLayer.layer.pipe(Layer.provide(fake.services))));
  }),
);

it.effect.each([401, 402, 503])(
  "uses OpenAI for the same connection after ElevenLabs returns %s",
  (status) =>
    Effect.gen(function* () {
      const fake = yield* setup({ elevenlabs: ELEVENLABS_KEY, openai: OPENAI_KEY }, status);
      yield* Effect.gen(function* () {
        const tts = yield* StreamingTts;
        const voiceId = "elevenlabs-only-voice";
        const connecting = yield* Effect.forkChild(tts.connect({ voiceId }));
        const primary = yield* Queue.take(fake.connections);
        expect(primary.url).toContain(`api.elevenlabs.io/v1/text-to-speech/${voiceId}/`);
        expect(yield* Deferred.await(primary.closed)).toBe(1000);
        const next = yield* Fiber.join(connecting);
        const reply = yield* next.startReply;
        yield* reply.write("Fallback.");
        yield* reply.finish;
        const speech = yield* Queue.take(fake.requests);
        expect(speech.authorization).toBe(`Bearer ${OPENAI_KEY}`);
        expect(speech.request.voice).toBe("alloy");

        const retry = yield* Effect.forkChild(tts.connect());
        if (status === 401) {
          expect((yield* Queue.take(fake.connections)).url).toContain("api.elevenlabs.io");
        }
        yield* Fiber.join(retry);
        expect(yield* Queue.size(fake.connections)).toBe(0);
      }).pipe(Effect.provide(StreamingSpeechLayer.layer.pipe(Layer.provide(fake.services))));
    }),
);

it.effect(
  "keeps ElevenLabs after a network drop and falls back for ten minutes after a provider failure",
  () =>
    Effect.gen(function* () {
      const fake = yield* setup({ elevenlabs: ELEVENLABS_KEY, openai: OPENAI_KEY });
      yield* Effect.gen(function* () {
        const tts = yield* StreamingTts;
        const stt = yield* StreamingStt;
        const first = yield* tts.connect();
        const network = yield* Queue.take(fake.connections);
        expect(network.options).toMatchObject({ headers: { "xi-api-key": ELEVENLABS_KEY } });
        network.drop(1006);
        expect(yield* Effect.flip(Stream.runDrain(first.events))).toMatchObject({
          _tag: "StreamingSpeechConnectionError",
        });
        const second = yield* tts.connect();
        const provider = yield* Queue.take(fake.connections);
        expect(provider.url).toContain("api.elevenlabs.io");
        provider.receive({ error: "quota_exceeded" });
        // The layer sees the error even before anyone reads the failed connection's events.
        yield* Deferred.await(provider.closed);
        const opening = yield* Effect.forkChild(stt.connect());
        const fallback = yield* Queue.take(fake.connections);
        expect(fallback.url).toContain("api.openai.com");
        yield* Queue.take(fallback.sent);
        fallback.receive({ type: "session.updated" });
        yield* Fiber.join(opening);
        expect(yield* Effect.flip(Stream.runDrain(second.events))).toMatchObject({
          _tag: "StreamingSpeechLimitError",
          limit: "quota",
        });
        yield* TestClock.adjust("10 minutes");
        yield* tts.connect();
        expect((yield* Queue.take(fake.connections)).url).toContain("api.elevenlabs.io");
      }).pipe(Effect.provide(StreamingSpeechLayer.layer.pipe(Layer.provide(fake.services))));
    }),
);

it.effect("uses ElevenLabs during its cooldown when OpenAI has no key", () =>
  Effect.gen(function* () {
    const fake = yield* setup({ elevenlabs: ELEVENLABS_KEY });
    yield* Effect.gen(function* () {
      const tts = yield* StreamingTts;
      const connection = yield* tts.connect();
      const socket = yield* Queue.take(fake.connections);
      socket.receive({ error: "quota_exceeded" });
      expect(yield* Effect.flip(Stream.runDrain(connection.events))).toMatchObject({
        _tag: "StreamingSpeechLimitError",
        limit: "quota",
      });
      yield* tts.connect();
      expect((yield* Queue.take(fake.connections)).url).toContain("api.elevenlabs.io");
    }).pipe(Effect.provide(StreamingSpeechLayer.layer.pipe(Layer.provide(fake.services))));
  }),
);

it.effect.each(["unaccepted_terms", "auth_error"])(
  "uses OpenAI for the next connection after ElevenLabs ends one with %s",
  (code) =>
    Effect.gen(function* () {
      const fake = yield* setup({ elevenlabs: ELEVENLABS_KEY, openai: OPENAI_KEY });
      yield* Effect.gen(function* () {
        const stt = yield* StreamingStt;
        const opening = yield* Effect.forkChild(stt.connect());
        const socket = yield* Queue.take(fake.connections);
        socket.receive({ message_type: "session_started" });
        yield* Fiber.join(opening);
        socket.receive({ message_type: code, error: "Not now" });
        yield* Deferred.await(socket.closed);
        yield* Effect.forkChild(stt.connect());
        expect((yield* Queue.take(fake.connections)).url).toContain("api.openai.com");
      }).pipe(Effect.provide(StreamingSpeechLayer.layer.pipe(Layer.provide(fake.services))));
    }),
);

it.effect.each(["insufficient_audio_activity", "session_time_limit_exceeded", "input_error"])(
  "keeps using ElevenLabs after %s",
  (code) =>
    Effect.gen(function* () {
      const fake = yield* setup({ elevenlabs: ELEVENLABS_KEY, openai: OPENAI_KEY });
      yield* Effect.gen(function* () {
        const stt = yield* StreamingStt;
        const tts = yield* StreamingTts;
        const opening = yield* Effect.forkChild(stt.connect());
        const socket = yield* Queue.take(fake.connections);
        expect(socket.url).toContain("api.elevenlabs.io");
        socket.receive({ message_type: "session_started" });
        const connection = yield* Fiber.join(opening);
        socket.receive({ message_type: code, error: "Session ended" });
        expect(yield* Effect.flip(Stream.runDrain(connection.events))).toMatchObject({
          _tag: "StreamingSpeechProviderError",
          code,
        });
        yield* tts.connect();
        expect((yield* Queue.take(fake.connections)).url).toContain("api.elevenlabs.io");
      }).pipe(Effect.provide(StreamingSpeechLayer.layer.pipe(Layer.provide(fake.services))));
    }),
);
