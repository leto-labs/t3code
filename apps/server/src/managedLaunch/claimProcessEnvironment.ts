// oxlint-disable effecttsgo/node-builtin-import -- Claims use a fresh cryptographic nonce.
import {
  ManagedLaunchClaimCredentialKind,
  ManagedLaunchReviewStartGrantKind,
  ManagedLaunchReviewVerdictCredentialKind,
} from "@t3tools/contracts/managedLaunch";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as NodeCrypto from "node:crypto";

import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as Signing from "./Signing.ts";

export const makeClaimProcessEnvironmentIssuer = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig);
  const identity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
  return Effect.fn("ManagedLaunch.issueClaimProcessEnvironment")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    const stamp = thread.managedLaunch;
    if (stamp === undefined || stamp.launchKind === "review" || stamp.launchKind === "background")
      return {};
    if (Option.isNone(config) || config.value.managedLaunchClaimKeyFile === undefined) return {};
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
  });
});

export const issueClaimProcessEnvironment = Effect.fnUntraced(function* (
  thread: OrchestrationV2AppThread,
) {
  const issue = yield* makeClaimProcessEnvironmentIssuer;
  return yield* issue(thread);
});

const credentialKinds: ReadonlyArray<string> = [
  ManagedLaunchClaimCredentialKind,
  ManagedLaunchReviewVerdictCredentialKind,
  ManagedLaunchReviewStartGrantKind,
];

const credentialKeys = new Set([
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "T3_ACP_MCP_AUTHORIZATION",
  "T3CODE_CLAIM_CREDENTIAL",
  "T3CODE_IDENTITY_ASSERTION_TOKEN",
  "VERDICTTOKEN",
  "VERDICT_TOKEN",
  "T3CODE_VERDICT_TOKEN",
  "VERDICTCREDENTIAL",
  "VERDICT_CREDENTIAL",
]);

export function scrubClaimCredential<T>(input: T, secrets?: ReadonlyArray<string>): T {
  if (typeof input === "string") {
    let text: string = input;
    if (secrets !== undefined) {
      for (const secret of secrets) {
        if (secret && text.includes(secret)) text = text.replaceAll(secret, "[redacted]");
      }
    }
    if (
      !text.includes("eyJ") &&
      !text.includes("t3id_") &&
      !/CLAIM_CREDENTIAL|IDENTITY_ASSERTION_TOKEN|CLAUDE_CODE_MESSAGING_TOKEN|T3_ACP_MCP_AUTHORIZATION|verdict_?(token|credential)/i.test(
        text,
      )
    )
      return text as T;
    return text
      .replace(
        /((?:T3CODE_CLAIM_CREDENTIAL|T3CODE_IDENTITY_ASSERTION_TOKEN|CLAUDE_CODE_MESSAGING_TOKEN|T3_ACP_MCP_AUTHORIZATION)(?:\\?["']\s*,\s*\\?["']value)?(?:\\?["'])?\s*[:=]\s*)(?:(\\?["'])[^\r\n]*?(\2|(?=[\r\n]|$))|(?:Bearer[ \t]+)?[^\s,}]+)/gi,
        "$1$2[redacted]$3",
      )
      .replace(/t3id_[A-Za-z0-9_-]{32,}/g, "[redacted]")
      .replace(/"(verdictToken|verdictCredential)"\s*:\s*"(?:[^"\\]|\\.)*"/gi, '"$1":"[redacted]"')
      .replace(/eyJ[A-Za-z0-9_-]{32,}/g, (token) => {
        const decoded = Buffer.from(token, "base64url").toString("utf8");
        return credentialKinds.some((kind) => decoded.includes(kind)) ? "[redacted]" : token;
      }) as T;
  }
  if (input === null || typeof input !== "object") return input;
  if (Array.isArray(input)) {
    const values = input.map((value) => scrubClaimCredential(value, secrets));
    return (values.some((value, index) => value !== input[index]) ? values : input) as T;
  }
  if ("kind" in input && typeof input.kind === "string" && credentialKinds.includes(input.kind)) {
    return "[redacted]" as T;
  }
  const record = input as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(record)) {
    const name = key.slice(key.lastIndexOf(".") + 1).toUpperCase();
    if (credentialKeys.has(name)) {
      copy ??= { ...record };
      delete copy[key];
      continue;
    }
    const clean =
      key === "value" &&
      typeof record.name === "string" &&
      credentialKeys.has(record.name.toUpperCase())
        ? "[redacted]"
        : scrubClaimCredential(value, secrets);
    if (clean !== value) {
      copy ??= { ...record };
      copy[key] = clean;
    }
  }
  return (copy ?? input) as T;
}
