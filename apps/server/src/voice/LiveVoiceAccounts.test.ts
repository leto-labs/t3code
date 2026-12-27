import { expect, it } from "@effect/vitest";
import type { LiveVoiceSavedVoice } from "@t3tools/contracts/liveVoice";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LiveVoiceAccounts from "./LiveVoiceAccounts.ts";

const CODEX = ProviderDriverKind.make("codex");
const maple = { id: "maple", name: "Maple" };
const breeze = { id: "breeze", name: "Breeze" };

type Read = Effect.Effect<LiveVoiceSavedVoice | null, ProviderDriverError>;

it.effect("reads each account's voice, and keeps the last one of an account it cannot reach", () =>
  Effect.gen(function* () {
    const reads: Array<string> = [];
    const answers = new Map<string, Read>([
      ["codex", Effect.succeed(maple)],
      ["codex_work", Effect.succeed(breeze)],
      ["codex_api_key", Effect.succeed(null)],
    ]);
    const instance = (id: string, options: Partial<ProviderInstance> = {}, signedIn = true) => {
      const instanceId = ProviderInstanceId.make(id);
      return {
        instanceId,
        driverKind: CODEX,
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed({
            installed: true,
            status: "ready",
            auth: { status: signedIn ? "authenticated" : "unauthenticated" },
          }),
        },
        readSavedVoice: Effect.suspend(() => {
          reads.push(id);
          return answers.get(id)!;
        }),
        ...options,
      } as unknown as ProviderInstance;
    };
    const { readSavedVoice: _, ...managed } = instance("codex_managed");
    const instances = [
      instance("codex"),
      instance("codex_work"),
      instance("codex_api_key"),
      instance("codex_out", {}, false),
      managed,
      instance("codex_off", { enabled: false }),
      instance("codex_auto"),
      instance("claude", { driverKind: ProviderDriverKind.make("claudeAgent") }),
    ];
    const { voices } = yield* LiveVoiceAccounts.LiveVoiceAccounts.pipe(
      Effect.provide(
        LiveVoiceAccounts.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: () => Effect.undefined,
                listInstances: Effect.succeed(instances),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.never,
              }),
              ServerSettings.layerTest({
                providerInstances: {
                  [ProviderInstanceId.make("codex_auto")]: {
                    driver: CODEX,
                    config: { autoPoolMemberIds: ["codex", "codex_work"] },
                  },
                },
              }),
            ),
          ),
        ),
      ),
    );
    const read = (input: { readonly fresh?: boolean }) =>
      Effect.map(voices(input), ({ accounts }) =>
        accounts.map(({ providerInstanceId, problem, voice }) => [
          providerInstanceId,
          voice?.name ?? null,
          problem,
        ]),
      );
    const signedOut = [
      ["codex_api_key", null, "signed-out"],
      ["codex_out", null, "signed-out"],
      ["codex_managed", null, "unsupported"],
    ];

    expect(yield* read({})).toEqual([
      ["codex", "Maple", undefined],
      ["codex_work", "Breeze", undefined],
      ...signedOut,
    ]);
    expect(reads.toSorted()).toEqual(["codex", "codex_api_key", "codex_work"]);

    // A page that opens again soon after costs no Codex process per account.
    reads.length = 0;
    yield* read({});
    expect(reads).toEqual(["codex_api_key"]);

    answers.set("codex", Effect.succeed(breeze));
    answers.set(
      "codex_work",
      Effect.fail(
        new ProviderDriverError({
          driver: CODEX,
          instanceId: ProviderInstanceId.make("codex_work"),
          detail: "timed out",
        }),
      ),
    );
    const after = [
      ["codex", "Breeze", undefined],
      ["codex_work", "Breeze", "unreachable"],
      ...signedOut,
    ];
    expect(yield* read({ fresh: true })).toEqual(after);
    yield* TestClock.adjust("2 minutes");
    expect(yield* read({})).toEqual(after);
  }),
);
