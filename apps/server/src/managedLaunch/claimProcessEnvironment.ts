// oxlint-disable effecttsgo/node-builtin-import -- Claims use a fresh cryptographic nonce.
import {
  ManagedLaunchClaimCredentialKind,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as NodeCrypto from "node:crypto";

import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as Signing from "./Signing.ts";

export const ManagedLaunchProcessEnvironment = Context.Reference<{
  readonly T3CODE_CLAIM_CREDENTIAL?: string;
}>("t3/managedLaunch/ManagedLaunchProcessEnvironment", { defaultValue: () => ({}) });

export const issueClaimProcessEnvironment = Effect.fn("ManagedLaunch.issueClaimProcessEnvironment")(
  function* (thread: OrchestrationV2AppThread) {
    const stamp = thread.managedLaunch;
    if (stamp === undefined) return {};
    const config = yield* Effect.serviceOption(ServerConfig);
    if (Option.isNone(config) || config.value.managedLaunchClaimKeyFile === undefined) return {};
    const identity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
    if (Option.isNone(identity)) return {};
    const { managedLaunchClaimKeyFile: path, managedLaunchClaimKeyId: kid } = config.value;
    const key = yield* Effect.tryPromise({
      try: () => Signing.loadHostClaimSigningKey(path, kid),
      catch: () => "invalid_claim_key" as const,
    }).pipe(Effect.option);
    if (Option.isNone(key)) {
      yield* Effect.logError("Managed launch claim key could not be loaded.");
      return {};
    }
    const environmentId = yield* identity.value.getEnvironmentId;
    const credential = Signing.signManagedLaunchEnvelope({
      kind: ManagedLaunchClaimCredentialKind,
      kid: key.value.kid,
      privateKeySeed: key.value.privateKeySeed,
      payload: {
        environmentId,
        threadId: thread.id,
        threadOrigin: stamp.launchPath === "daemon" ? "managed_daemon" : "managed_manual",
        beadId: stamp.beadId,
        dispatchRequestId: stamp.dispatchRequestId,
        nonce: NodeCrypto.randomBytes(16).toString("base64url"),
        issuedAt: DateTime.formatIso(yield* DateTime.now),
      },
    });
    return { T3CODE_CLAIM_CREDENTIAL: Signing.encodeClaimCredentialEnv(credential) };
  },
);
