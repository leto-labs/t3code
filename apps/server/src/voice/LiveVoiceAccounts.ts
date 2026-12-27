import {
  liveVoiceAccountReadiness,
  type LiveVoiceAccountVoice,
  type LiveVoiceAccountVoicesInput,
  type LiveVoiceAccountVoicesResult,
  type LiveVoiceSavedVoice,
} from "@t3tools/contracts/liveVoice";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { readAutoPools } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Long enough for a page that opens twice; a voice changed in ChatGPT shows soon after. */
const RECENT_MS = 60_000;
/** Each read can start its own Codex process. */
const READS_AT_ONCE = 3;

/** The voices calls speak with, which ChatGPT keeps per account and nothing in a call can change. */
export class LiveVoiceAccounts extends Context.Service<
  LiveVoiceAccounts,
  {
    readonly voices: (
      input: LiveVoiceAccountVoicesInput,
    ) => Effect.Effect<LiveVoiceAccountVoicesResult>;
  }
>()("t3/voice/LiveVoiceAccounts") {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  /** Two clients that ask at once read once. */
  const reading = yield* Semaphore.make(1);
  const known = new Map<
    ProviderInstanceId,
    { readonly voice: LiveVoiceSavedVoice; readonly readAt: number }
  >();

  const readAccount = Effect.fn("LiveVoiceAccounts.readAccount")(function* (
    { instanceId: providerInstanceId, readSavedVoice, snapshot }: ProviderInstance,
    fresh: boolean,
  ): Effect.fn.Return<LiveVoiceAccountVoice> {
    if (readSavedVoice === undefined)
      return { providerInstanceId, voice: null, problem: "unsupported" };
    if (liveVoiceAccountReadiness(yield* snapshot.getSnapshot) === "unusable") {
      known.delete(providerInstanceId);
      return { providerInstanceId, voice: null, problem: "signed-out" };
    }
    const last = known.get(providerInstanceId);
    const now = yield* Clock.currentTimeMillis;
    if (!fresh && last !== undefined && now - last.readAt < RECENT_MS)
      return { providerInstanceId, voice: last.voice };
    const read = yield* Effect.result(readSavedVoice);
    if (read._tag === "Failure") {
      yield* Effect.logDebug("Could not read an account's saved voice.", {
        providerInstanceId,
        cause: read.failure,
      });
      return { providerInstanceId, voice: last?.voice ?? null, problem: "unreachable" };
    }
    if (read.success === null) {
      known.delete(providerInstanceId);
      return { providerInstanceId, voice: null, problem: "signed-out" };
    }
    known.set(providerInstanceId, { voice: read.success, readAt: now });
    return { providerInstanceId, voice: read.success };
  });

  const voices = Effect.fn("LiveVoiceAccounts.voices")(function* (
    input: LiveVoiceAccountVoicesInput,
  ) {
    const pools = yield* settings.getSettings.pipe(
      Effect.map(({ providerInstances }) => readAutoPools(providerInstances)),
      Effect.orElseSucceed(() => []),
    );
    const accounts = (yield* instances.listInstances).filter(
      ({ driverKind, enabled, instanceId }) =>
        driverKind === "codex" && enabled && !pools.some((pool) => pool.instanceId === instanceId),
    );
    return {
      accounts: yield* Effect.forEach(
        accounts,
        (account) => readAccount(account, input.fresh === true),
        { concurrency: READS_AT_ONCE },
      ),
    };
  }, reading.withPermits(1));

  return LiveVoiceAccounts.of({ voices });
});

export const layer = Layer.effect(LiveVoiceAccounts, make);
