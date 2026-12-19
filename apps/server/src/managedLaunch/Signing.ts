// oxlint-disable effecttsgo/node-builtin-import -- The signing helpers use Node Ed25519 keys and load the configured files through plain promises.
import {
  canonicalDaemonPayloadDigestInput,
  canonicalizeJcs,
  canonicalManualPayloadDigestInput,
  canonicalReviewPayloadDigestInput,
  MANAGED_LAUNCH_IDENTITY_ASSERTION_TTL_MS,
  ManagedLaunchClaimCredential,
  ManagedLaunchIdentityAssertionKind,
  ManagedLaunchPublicKey,
  ManagedLaunchReviewStartGrantKind,
  ManagedLaunchReviewVerdictCredentialKind,
  ManagedLaunchSignedEnvelope,
  ManagedLaunchStartGrantKind,
  ManagedLaunchUtcTimestamp,
  type ManagedLaunchDaemonDigestRequest,
  type ManagedLaunchManualDigestRequest,
  type ManagedLaunchReviewDigestRequest,
} from "@t3tools/contracts/managedLaunch";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const publicDerHeader = Buffer.from("302a300506032b6570032100", "hex");
const privateDerHeader = Buffer.from("302e020100300506032b657004220420", "hex");
const decodeEnvelope = Schema.decodeUnknownSync(ManagedLaunchSignedEnvelope);
const decodeClaimCredential = Schema.decodeUnknownSync(ManagedLaunchClaimCredential);

type Kind = ManagedLaunchSignedEnvelope["kind"];
type EnvelopeFor<K extends Kind> = Extract<ManagedLaunchSignedEnvelope, { readonly kind: K }>;

function decodeBase64Url(value: string, size?: number): Buffer {
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value || (size !== undefined && decoded.length !== size)) {
    throw new TypeError("Invalid base64url encoding.");
  }
  return decoded;
}

function privateKeyFromSeed(privateKeySeed: Uint8Array): NodeCrypto.KeyObject {
  if (privateKeySeed.length !== 32) throw new TypeError("Ed25519 seeds must be 32 bytes.");
  return NodeCrypto.createPrivateKey({
    key: Buffer.concat([privateDerHeader, privateKeySeed]),
    format: "der",
    type: "pkcs8",
  });
}

function signingInput(kind: Kind, payload: unknown): Buffer {
  return Buffer.from(`${kind}\n${canonicalizeJcs(payload)}`, "utf8");
}

export const sha256Prefixed = (utf8: string): string =>
  `sha256:${NodeCrypto.createHash("sha256").update(utf8, "utf8").digest("hex")}`;

export const computeDaemonPayloadDigest = (request: ManagedLaunchDaemonDigestRequest) =>
  sha256Prefixed(canonicalDaemonPayloadDigestInput(request));

export const computeManualPayloadDigest = (request: ManagedLaunchManualDigestRequest) =>
  sha256Prefixed(canonicalManualPayloadDigestInput(request));

export const computeReviewPayloadDigest = (request: ManagedLaunchReviewDigestRequest) =>
  sha256Prefixed(canonicalReviewPayloadDigestInput(request));

export function signManagedLaunchEnvelope<K extends Kind>(input: {
  readonly kind: K;
  readonly kid: string;
  readonly payload: EnvelopeFor<NoInfer<K>>["payload"];
  readonly privateKeySeed: Uint8Array;
}): EnvelopeFor<K> {
  const { kind, kid, payload, privateKeySeed } = input;
  const envelope = { v: 1, kind, kid, payload, sig: Buffer.alloc(64).toString("base64url") };
  const decoded = decodeEnvelope(envelope);
  if (decoded.kid !== kid || canonicalizeJcs(decoded.payload) !== canonicalizeJcs(payload)) {
    throw new TypeError("Managed launch envelope fields must use their wire representation.");
  }
  return {
    ...decoded,
    sig: NodeCrypto.sign(
      null,
      signingInput(kind, payload),
      privateKeyFromSeed(privateKeySeed),
    ).toString("base64url"),
  } as EnvelopeFor<K>;
}

export function issueManagedLaunchIdentityAssertion(input: {
  readonly identity: Omit<
    EnvelopeFor<typeof ManagedLaunchIdentityAssertionKind>["payload"],
    "nonce" | "issuedAt" | "expiresAt"
  >;
  readonly kid: string;
  readonly privateKeySeed: Uint8Array;
  readonly nowMs: number;
}) {
  const { identity, kid, privateKeySeed, nowMs } = input;
  return signManagedLaunchEnvelope({
    kind: ManagedLaunchIdentityAssertionKind,
    kid,
    privateKeySeed,
    payload: {
      ...identity,
      nonce: NodeCrypto.randomBytes(16).toString("base64url"),
      issuedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      expiresAt: DateTime.formatIso(
        DateTime.makeUnsafe(nowMs + MANAGED_LAUNCH_IDENTITY_ASSERTION_TTL_MS),
      ),
    },
  });
}

export function issueManagedLaunchReviewVerdictCredential(input: {
  readonly identity: Omit<
    EnvelopeFor<typeof ManagedLaunchReviewVerdictCredentialKind>["payload"],
    "nonce" | "issuedAt" | "threadOrigin"
  >;
  readonly kid: string;
  readonly privateKeySeed: Uint8Array;
  readonly nowMs: number;
}) {
  const { identity, kid, privateKeySeed, nowMs } = input;
  return signManagedLaunchEnvelope({
    kind: ManagedLaunchReviewVerdictCredentialKind,
    kid,
    privateKeySeed,
    payload: {
      ...identity,
      threadOrigin: "managed_review",
      nonce: NodeCrypto.randomBytes(16).toString("base64url"),
      issuedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    },
  });
}

export function verifyManagedLaunchEnvelope<K extends Kind>(input: {
  readonly envelope: unknown;
  readonly expectedKind: K;
  readonly publicKeyBase64Url: string;
  readonly expectedKid?: string;
}): input is typeof input & { readonly envelope: EnvelopeFor<K> } {
  try {
    const envelope = decodeEnvelope(input.envelope);
    if (
      envelope.kind !== input.expectedKind ||
      (input.expectedKid !== undefined && envelope.kid !== input.expectedKid) ||
      canonicalizeJcs(envelope) !== canonicalizeJcs(input.envelope)
    )
      return false;
    const key = NodeCrypto.createPublicKey({
      key: Buffer.concat([publicDerHeader, decodeBase64Url(input.publicKeyBase64Url, 32)]),
      format: "der",
      type: "spki",
    });
    return NodeCrypto.verify(
      null,
      signingInput(envelope.kind, envelope.payload),
      key,
      decodeBase64Url(envelope.sig, 64),
    );
  } catch {
    return false;
  }
}

export function encodeClaimCredentialEnv(envelope: ManagedLaunchClaimCredential): string {
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64url");
}

export function decodeClaimCredentialEnv(token: string): ManagedLaunchClaimCredential {
  try {
    const value: unknown = JSON.parse(
      new NodeUtil.TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(token)),
    );
    const envelope = decodeClaimCredential(value);
    if (canonicalizeJcs(envelope) === canonicalizeJcs(value)) return envelope;
  } catch {
    // Parse and schema errors can contain the credential itself.
  }
  throw new TypeError("Invalid claim credential.");
}

const isManagedLaunchUtcTimestamp = Schema.is(ManagedLaunchUtcTimestamp);

const startGrantPublicKey = Schema.Struct({
  alg: Schema.Literal("Ed25519"),
  publicKey: ManagedLaunchPublicKey,
  createdAt: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/),
    Schema.makeFilter((value) => isManagedLaunchUtcTimestamp(value.replace(/\.\d+Z$/, "Z"))),
  ),
});

const decodePubkeysFile = Schema.decodeUnknownSync(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    keys: Schema.Record(Schema.String, startGrantPublicKey),
  }),
);

const isSafeGitSourceUrl = (url: string) =>
  url.length > 0 &&
  url === url.trim() &&
  !url.startsWith("-") &&
  !/[\s\p{Cc}]/u.test(url) &&
  !/^ext::/i.test(url);

const approvedGitSourceUrl = Schema.String.check(
  Schema.makeFilter(isSafeGitSourceUrl, { message: "Unsafe approved git source URL." }),
);

const approvedGitSources = Schema.Record(
  Schema.String,
  Schema.Union([approvedGitSourceUrl, Schema.Struct({ url: approvedGitSourceUrl })]),
);

const normalizeApprovedGitSources = (sources: typeof approvedGitSources.Type) =>
  Object.fromEntries(
    Object.entries(sources).map(([sourceId, source]) => [
      sourceId,
      typeof source === "string" ? source : source.url,
    ]),
  );

const trustStore = Schema.Struct({
  keys: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([ManagedLaunchPublicKey, startGrantPublicKey])),
  ),
  approvedGitSources: Schema.optionalKey(approvedGitSources),
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({
      requireStartGrantForBeads: Schema.optionalKey(Schema.Boolean),
      activeKeyIds: Schema.Array(Schema.String),
      maxConcurrentLaunches: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      approvedGitSources: Schema.optionalKey(approvedGitSources),
    }),
  ),
});

const decodeTrustStore = Schema.decodeUnknownSync(trustStore);

export async function loadManagedLaunchTrustStore(
  policyFilePath: string,
  pubkeysFilePath?: string,
) {
  const store = decodeTrustStore(
    JSON.parse(await NodeFSP.readFile(policyFilePath, "utf8")) as unknown,
    { onExcessProperty: "error" },
  );
  const entries =
    pubkeysFilePath === undefined
      ? (store.keys ?? {})
      : decodePubkeysFile(JSON.parse(await NodeFSP.readFile(pubkeysFilePath, "utf8")) as unknown, {
          onExcessProperty: "error",
        }).keys;
  const keys = Object.fromEntries(
    Object.entries(entries).map(([kid, entry]) => {
      const publicKey = typeof entry === "string" ? entry : entry.publicKey;
      decodeBase64Url(publicKey, 32);
      return [kid, publicKey];
    }),
  );
  const projects: Record<
    string,
    Omit<(typeof store.projects)[string], "approvedGitSources"> & {
      readonly approvedGitSources?: Record<string, string>;
    }
  > = Object.fromEntries(
    Object.entries(store.projects).map(([projectId, project]) => {
      const { approvedGitSources: sources, ...rest } = project;
      return [
        projectId,
        sources === undefined
          ? rest
          : { ...rest, approvedGitSources: normalizeApprovedGitSources(sources) },
      ];
    }),
  );
  return {
    keys,
    approvedGitSources: normalizeApprovedGitSources(store.approvedGitSources ?? {}),
    projects,
  };
}

export function verifyManagedLaunchStartGrant(input: {
  readonly trust: Awaited<ReturnType<typeof loadManagedLaunchTrustStore>>;
  readonly envelope: unknown;
  readonly projectId: string;
}) {
  try {
    const envelope = decodeEnvelope(input.envelope);
    if (
      envelope.kind !== ManagedLaunchStartGrantKind ||
      envelope.payload.projectId !== input.projectId
    )
      return false;
    const { keys, projects } = input.trust;
    const project = Object.hasOwn(projects, input.projectId)
      ? projects[input.projectId]
      : undefined;
    const publicKeyBase64Url = Object.hasOwn(keys, envelope.kid) ? keys[envelope.kid] : undefined;
    return (
      publicKeyBase64Url !== undefined &&
      project?.activeKeyIds.includes(envelope.kid) === true &&
      verifyManagedLaunchEnvelope({
        envelope: input.envelope,
        expectedKind: ManagedLaunchStartGrantKind,
        publicKeyBase64Url,
      })
    );
  } catch {
    return false;
  }
}

export function verifyManagedLaunchReviewStartGrant(input: {
  readonly trust: Awaited<ReturnType<typeof loadManagedLaunchTrustStore>>;
  readonly envelope: unknown;
  readonly projectId: string;
}) {
  try {
    const envelope = decodeEnvelope(input.envelope);
    if (
      envelope.kind !== ManagedLaunchReviewStartGrantKind ||
      envelope.payload.projectId !== input.projectId
    )
      return false;
    const { keys, projects } = input.trust;
    const project = Object.hasOwn(projects, input.projectId)
      ? projects[input.projectId]
      : undefined;
    const publicKeyBase64Url = Object.hasOwn(keys, envelope.kid) ? keys[envelope.kid] : undefined;
    return (
      publicKeyBase64Url !== undefined &&
      project?.activeKeyIds.includes(envelope.kid) === true &&
      verifyManagedLaunchEnvelope({
        envelope: input.envelope,
        expectedKind: ManagedLaunchReviewStartGrantKind,
        publicKeyBase64Url,
      })
    );
  } catch {
    return false;
  }
}

const claimKey = Schema.Struct({
  kid: Schema.String.check(Schema.isMinLength(1)),
  privateKeySeed: Schema.String,
});

const decodeClaimKey = Schema.decodeUnknownSync(claimKey);

export async function loadHostClaimSigningKey(claimKeyFilePath: string, configuredKid?: string) {
  const raw = await NodeFSP.readFile(claimKeyFilePath, "utf8");
  try {
    if (raw.trimStart().startsWith("{")) {
      const { kid, privateKeySeed } = decodeClaimKey(JSON.parse(raw) as unknown, {
        onExcessProperty: "error",
      });
      const seed = decodeBase64Url(privateKeySeed, 32);
      return {
        kid: configuredKid ?? kid,
        privateKeySeed: seed,
        publicKeyBase64Url: rawPublicKey(privateKeyFromSeed(seed)),
      };
    }

    const privateKey = NodeCrypto.createPrivateKey(raw);
    if (privateKey.asymmetricKeyType !== "ed25519")
      throw new TypeError("Expected an Ed25519 claim key.");
    const privateDer = privateKey.export({ format: "der", type: "pkcs8" });
    if (
      privateDer.length !== privateDerHeader.length + 32 ||
      !privateDer.subarray(0, privateDerHeader.length).equals(privateDerHeader)
    ) {
      throw new TypeError("Invalid Ed25519 private key encoding.");
    }
    const publicKeyBase64Url = rawPublicKey(privateKey);
    return {
      kid:
        configuredKid ??
        /^claim-signing-(.+)\.key$/.exec(NodePath.basename(claimKeyFilePath))?.[1] ??
        sha256Prefixed(publicKeyBase64Url),
      privateKeySeed: privateDer.subarray(privateDerHeader.length),
      publicKeyBase64Url,
    };
  } catch {
    throw new Error("Invalid managed launch claim signing key.");
  }
}

function rawPublicKey(privateKey: NodeCrypto.KeyObject): string {
  return NodeCrypto.createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(publicDerHeader.length)
    .toString("base64url");
}

export async function isClaimSigningKeyIsolated(
  claimKeyFilePath: string,
  workerUid = process.getuid?.(),
): Promise<boolean> {
  if (process.getuid === undefined || workerUid === undefined || workerUid === 0) return false;
  try {
    const file = await NodeFSP.stat(claimKeyFilePath);
    // Owners can change permissions, and group access can come from supplementary groups.
    return file.isFile() && file.uid !== workerUid && (file.mode & 0o066) === 0;
  } catch {
    return false;
  }
}
