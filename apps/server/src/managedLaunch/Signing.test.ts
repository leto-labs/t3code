// oxlint-disable effecttsgo/node-builtin-import -- Exercise Node PEM keys and the promise-based loaders against real files.
import {
  ManagedLaunchCreateRequest,
  ManagedLaunchReviewCreateRequest,
  ManagedLaunchReviewVerdictCredentialKind,
  ManagedLaunchSignedEnvelope,
  ManagedLaunchStartGrantKind,
  ManagedLaunchIdentityAssertionKind,
} from "@t3tools/contracts/managedLaunch";
import { OrchestratorMcpTarget } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { expect, it } from "vite-plus/test";
import reviewFixture from "../../../../packages/contracts/src/__fixtures__/managedLaunchReviewV1Vectors.json" with { type: "json" };
import fixture from "../../../../packages/contracts/src/__fixtures__/managedLaunchV1Vectors.json" with { type: "json" };
import {
  computeDaemonPayloadDigest,
  computeManualPayloadDigest,
  computeReviewPayloadDigest,
  decodeClaimCredentialEnv,
  encodeClaimCredentialEnv,
  isClaimSigningKeyIsolated,
  issueManagedLaunchIdentityAssertion,
  issueManagedLaunchReviewVerdictCredential,
  loadManagedLaunchTrustStore,
  sha256Prefixed,
  loadHostClaimSigningKey,
  signManagedLaunchEnvelope,
  verifyManagedLaunchEnvelope,
  verifyManagedLaunchReviewStartGrant,
  verifyManagedLaunchStartGrant,
} from "./Signing.ts";

const { ledger, host } = fixture.testKeys;
const {
  daemonMinimal,
  daemonWithOptionals,
  manualWithOptions,
  claimCredentialDaemon,
  identityAssertionStamped,
} = fixture;
const decode = Schema.decodeUnknownSync(ManagedLaunchSignedEnvelope);
const decodeRequest = Schema.decodeUnknownSync(ManagedLaunchCreateRequest);
const decodeTarget = Schema.decodeUnknownSync(OrchestratorMcpTarget);

it("verifies and regenerates all shared signatures and the claim environment token", () => {
  for (const [vector, key] of [
    [daemonMinimal, ledger],
    [daemonWithOptionals, ledger],
    [manualWithOptions, ledger],
    [claimCredentialDaemon, host],
    [identityAssertionStamped, host],
  ] as const) {
    const { kind, kid, payload } = decode(vector.envelope);
    expect(
      verifyManagedLaunchEnvelope({
        envelope: vector.envelope,
        expectedKind: kind,
        publicKeyBase64Url: key.publicKeyBase64Url,
      }),
    ).toBe(true);
    expect(
      signManagedLaunchEnvelope({
        kind,
        kid,
        payload,
        privateKeySeed: Buffer.from(key.seedHex, "hex"),
      }),
    ).toEqual(vector.envelope);
  }
  expect(sha256Prefixed(daemonMinimal.canonicalPayloadJson)).toBe(daemonMinimal.payloadDigest);
  const claim = decodeClaimCredentialEnv(claimCredentialDaemon.envToken);
  expect(claim).toEqual(claimCredentialDaemon.envelope);
  expect(encodeClaimCredentialEnv(claim)).toBe(claimCredentialDaemon.envToken);
  expect(() => decodeClaimCredentialEnv(claimCredentialDaemon.envToken + "=")).toThrow();
});

it("rejects malformed credentials without disclosing their contents", () => {
  const marker = "sensitive-test-marker";
  for (const raw of [`{"sig":"${marker}"`, JSON.stringify({ sig: marker })]) {
    const token = Buffer.from(raw).toString("base64url");
    expect(() => decodeClaimCredentialEnv(token)).toThrow(/^Invalid claim credential\.$/);
  }
});

it("binds daemon request fields and manual options into the digest", () => {
  const request = decodeRequest({
    ...daemonMinimal.input,
    brief: "Example",
    startGrant: daemonMinimal.envelope,
  });
  expect(computeDaemonPayloadDigest(request)).toBe(daemonMinimal.payloadDigest);
  expect(
    computeDaemonPayloadDigest({
      ...request,
      ...decodeRequest({
        ...request,
        ...daemonMinimal.explicitDefaultsInput,
      }),
    }),
  ).toBe(daemonMinimal.payloadDigest);
  const crossHost = decodeRequest({
    ...daemonWithOptionals.input,
    brief: "Example",
    startGrant: daemonWithOptionals.envelope,
  });
  expect(computeDaemonPayloadDigest(crossHost)).toBe(daemonWithOptionals.payloadDigest);
  expect(computeDaemonPayloadDigest({ ...crossHost, parentTitle: ' Epic "A" 🧪 ' })).toBe(
    "sha256:c78c0c6f0cdb9c41159abf74fab8805f6a8c8044b8c01fe103d808a2e1fbd336",
  );
  expect(computeDaemonPayloadDigest({ ...crossHost, notifyParentOnComplete: undefined })).toBe(
    daemonWithOptionals.payloadDigest,
  );
  expect(computeDaemonPayloadDigest({ ...crossHost, parentEnvironmentId: undefined })).not.toBe(
    daemonWithOptionals.payloadDigest,
  );
  const manual = {
    ...manualWithOptions.input,
    isolation: "worktree",
    runtimeMode: "full-access",
    interactionMode: "default",
  } as const;
  expect(computeManualPayloadDigest(manual)).toBe(manualWithOptions.payloadDigest);
  const target = decodeTarget(manual.target);
  expect(target.options).toEqual([
    { id: "effort", value: "medium" },
    { id: "fast", value: false },
  ]);
  expect(computeManualPayloadDigest({ ...manual, target })).toBe(manualWithOptions.payloadDigest);
  expect(() =>
    computeManualPayloadDigest({
      ...manual,
      target: {
        options: [
          { id: "fast", value: true },
          { id: "fast", value: false },
        ],
      },
    }),
  ).toThrow("Managed launch option IDs must be unique.");
  const { emptyOptions } = manualWithOptions;
  expect(computeManualPayloadDigest({ ...manual, target: emptyOptions.input.target })).toBe(
    emptyOptions.payloadDigest,
  );
  expect(
    computeManualPayloadDigest({ ...manual, target: emptyOptions.omittedOptionsInput.target }),
  ).toBe(emptyOptions.payloadDigest);
});

it.each(fixture.negativeVectors)("rejects shared vector $name", (vector) => {
  const { envelope } = fixture[vector.base as "daemonMinimal" | "claimCredentialDaemon"];
  if (vector.requestPatch !== undefined) {
    const input = {
      ...daemonMinimal.input,
      brief: "Example",
      startGrant: envelope,
      ...vector.requestPatch,
    };
    if (vector.expected === "invalid_request") {
      expect(() => decodeRequest(input)).toThrow(Schema.SchemaError);
    } else {
      expect(computeDaemonPayloadDigest(decodeRequest(input))).not.toBe(
        daemonMinimal.payloadDigest,
      );
    }
    return;
  }
  const key = vector.base === "daemonMinimal" ? ledger : host;
  expect(
    verifyManagedLaunchEnvelope({
      envelope: {
        ...envelope,
        ...vector.envelopePatch,
        payload: { ...envelope.payload, ...vector.payloadPatch },
      },
      expectedKind:
        vector.expectedKind === ManagedLaunchIdentityAssertionKind
          ? ManagedLaunchIdentityAssertionKind
          : ManagedLaunchStartGrantKind,
      expectedKid: key.kid,
      publicKeyBase64Url: key.publicKeyBase64Url,
    }),
  ).toBe(false);
});

it.each(["inline", "external"] as const)(
  "re-reads %s keys and project policy on every verification",
  async (source) => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "managed-launch-"));
    try {
      const policyFilePath = NodePath.join(directory, "policy.json");
      const envelope = daemonMinimal.envelope;
      const { projectId } = envelope.payload;
      const pubkeysFilePath =
        source === "external" ? NodePath.join(directory, "start-grant-pubkeys.json") : undefined;
      const verifyGrant = () =>
        loadManagedLaunchTrustStore(policyFilePath, pubkeysFilePath)
          .then((trust) => verifyManagedLaunchStartGrant({ trust, envelope, projectId }))
          .catch(() => false);
      const keys = {
        [ledger.kid]: {
          alg: "Ed25519",
          publicKey: ledger.publicKeyBase64Url,
          createdAt: "2026-01-02T03:04:05.123456Z",
        },
      };
      const policy = { projects: { [projectId]: { activeKeyIds: [ledger.kid] } } };
      const writeKeys = async (entries: Partial<typeof keys>) => {
        if (pubkeysFilePath === undefined) {
          await NodeFSP.writeFile(policyFilePath, JSON.stringify({ ...policy, keys: entries }));
        } else {
          await NodeFSP.writeFile(
            pubkeysFilePath,
            JSON.stringify({ schemaVersion: 1, keys: entries }),
          );
        }
      };
      await NodeFSP.writeFile(policyFilePath, JSON.stringify(policy));
      await writeKeys(keys);
      expect(await verifyGrant()).toBe(true);
      expect(await loadManagedLaunchTrustStore(policyFilePath, pubkeysFilePath)).toEqual({
        ...policy,
        approvedGitSources: {},
        keys: { [ledger.kid]: ledger.publicKeyBase64Url },
      });
      await writeKeys({});
      expect(await verifyGrant()).toBe(false);
      await writeKeys(keys);
      expect(await verifyGrant()).toBe(true);
      await NodeFSP.writeFile(
        policyFilePath,
        JSON.stringify({ ...policy, projects: { [projectId]: { activeKeyIds: [] } } }),
      );
      expect(await verifyGrant()).toBe(false);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  },
);

it("loads JSON and PEM claim keys and reports same-UID keys as readable", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "managed-launch-"));
  try {
    const claimKeyFilePath = NodePath.join(directory, "claim-key");
    const privateKeySeed = Buffer.from(host.seedHex, "hex");
    await NodeFSP.writeFile(
      claimKeyFilePath,
      JSON.stringify({ kid: host.kid, privateKeySeed: privateKeySeed.toString("base64url") }),
      { mode: 0o600 },
    );
    const expected = { kid: host.kid, privateKeySeed, publicKeyBase64Url: host.publicKeyBase64Url };
    expect(await loadHostClaimSigningKey(claimKeyFilePath)).toEqual(expected);
    expect(await isClaimSigningKeyIsolated(claimKeyFilePath)).toBe(false);
    if (process.getuid !== undefined) {
      const otherUid = process.getuid() + 1;
      expect(await isClaimSigningKeyIsolated(claimKeyFilePath, otherUid)).toBe(true);
      await NodeFSP.chmod(claimKeyFilePath, 0o622);
      expect(await isClaimSigningKeyIsolated(claimKeyFilePath, otherUid)).toBe(false);
    }
    const der = Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      privateKeySeed,
    ]);
    const pem = NodeCrypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" }).export({
      format: "pem",
      type: "pkcs8",
    });
    const pemPath = NodePath.join(directory, `claim-signing-${host.kid}.key`);
    await NodeFSP.writeFile(pemPath, pem);
    for (const path of [pemPath, claimKeyFilePath]) {
      expect(await loadHostClaimSigningKey(path, "configured-kid")).toEqual({
        ...expected,
        kid: "configured-kid",
      });
    }
    expect(await loadHostClaimSigningKey(pemPath)).toEqual(expected);
    const secret = "claim-seed-must-never-be-echoed";
    for (const contents of [
      `{ ${secret}`,
      JSON.stringify({ kid: host.kid, privateKeySeed: secret }),
      secret,
    ]) {
      await NodeFSP.writeFile(claimKeyFilePath, contents);
      await expect(loadHostClaimSigningKey(claimKeyFilePath)).rejects.toEqual(
        new Error("Invalid managed launch claim signing key."),
      );
    }
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("issues a fresh nonce and a signed 60-second identity assertion", () => {
  const input = {
    identity: {
      environmentId: "example-environment",
      threadId: "example-thread",
      threadOrigin: "interactive",
      challenge: "example-challenge",
    },
    kid: host.kid,
    privateKeySeed: Buffer.from(host.seedHex, "hex"),
    nowMs: Date.parse(identityAssertionStamped.envelope.payload.issuedAt),
  } as const;
  const envelope = issueManagedLaunchIdentityAssertion(input);
  expect(envelope.payload.nonce).not.toBe(issueManagedLaunchIdentityAssertion(input).payload.nonce);
  expect(Date.parse(envelope.payload.expiresAt) - Date.parse(envelope.payload.issuedAt)).toBe(
    60_000,
  );
  expect(
    verifyManagedLaunchEnvelope({
      envelope,
      expectedKind: ManagedLaunchIdentityAssertionKind,
      publicKeyBase64Url: host.publicKeyBase64Url,
    }),
  ).toBe(true);
});

const {
  reviewMinimal,
  reviewWithOptionals,
  reviewWorktreeFullAccess,
  reviewVerdictCredential,
  reviewIdentityAssertion,
} = reviewFixture;
const decodeReviewRequest = Schema.decodeUnknownSync(ManagedLaunchReviewCreateRequest);

it("verifies and regenerates all shared review signatures and digests", () => {
  for (const [vector, key] of [
    [reviewMinimal, ledger],
    [reviewWithOptionals, ledger],
    [reviewWorktreeFullAccess, ledger],
    [reviewVerdictCredential, host],
    [reviewIdentityAssertion, host],
  ] as const) {
    const { kind, kid, payload } = decode(vector.envelope);
    expect(
      verifyManagedLaunchEnvelope({
        envelope: vector.envelope,
        expectedKind: kind,
        publicKeyBase64Url: key.publicKeyBase64Url,
      }),
    ).toBe(true);
    expect(
      signManagedLaunchEnvelope({
        kind,
        kid,
        payload,
        privateKeySeed: Buffer.from(key.seedHex, "hex"),
      }),
    ).toEqual(vector.envelope);
  }
  for (const vector of [reviewMinimal, reviewWithOptionals, reviewWorktreeFullAccess]) {
    expect(sha256Prefixed(vector.brief)).toBe(vector.input.briefSha256);
    expect(sha256Prefixed(vector.canonicalPayloadJson)).toBe(vector.payloadDigest);
    const request = decodeReviewRequest({
      ...vector.input,
      brief: vector.brief,
      verdictToken: "example-verdict-token",
      startGrant: vector.envelope,
    });
    expect(computeReviewPayloadDigest(request)).toBe(vector.payloadDigest);
    expect(computeReviewPayloadDigest({ ...request, brief: "changed" } as typeof request)).toBe(
      vector.payloadDigest,
    );
    expect(vector.envelope.payload.payloadDigest).toBe(vector.payloadDigest);
  }
  const request = decodeReviewRequest({
    ...reviewMinimal.explicitDefaultsInput,
    brief: reviewMinimal.brief,
    verdictToken: "example-verdict-token",
    startGrant: reviewMinimal.envelope,
  });
  expect(computeReviewPayloadDigest(request)).toBe(reviewMinimal.payloadDigest);
  for (const patch of [
    { executionProfile: "read_only_docs" as const },
    { reviewSubject: { ...request.reviewSubject, handoffRev: 2 } },
    { reviewSubject: { ...request.reviewSubject, reviewDepth: "deep" as const } },
    { fetchSourceIds: ["example-source"] },
    { verdictDeadline: "2026-01-02T04:04:06Z" },
  ]) {
    expect(computeReviewPayloadDigest({ ...request, ...patch })).not.toBe(
      reviewMinimal.payloadDigest,
    );
  }
});

it("verifies review start grants only under their own kind", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "managed-launch-"));
  try {
    const policyFilePath = NodePath.join(directory, "policy.json");
    const { projectId } = reviewMinimal.envelope.payload;
    await NodeFSP.writeFile(
      policyFilePath,
      JSON.stringify({
        keys: { [ledger.kid]: ledger.publicKeyBase64Url },
        projects: { [projectId]: { activeKeyIds: [ledger.kid] } },
      }),
    );
    const trust = await loadManagedLaunchTrustStore(policyFilePath);
    for (const vector of [reviewMinimal, reviewWithOptionals, reviewWorktreeFullAccess]) {
      expect(
        verifyManagedLaunchReviewStartGrant({ trust, envelope: vector.envelope, projectId }),
      ).toBe(true);
      expect(verifyManagedLaunchStartGrant({ trust, envelope: vector.envelope, projectId })).toBe(
        false,
      );
    }
    expect(
      verifyManagedLaunchReviewStartGrant({
        trust,
        envelope: daemonMinimal.envelope,
        projectId: daemonMinimal.envelope.payload.projectId,
      }),
    ).toBe(false);
    expect(
      verifyManagedLaunchReviewStartGrant({
        trust,
        envelope: reviewMinimal.envelope,
        projectId: "other-project",
      }),
    ).toBe(false);
    expect(
      verifyManagedLaunchReviewStartGrant({
        trust,
        envelope: {
          ...reviewMinimal.envelope,
          payload: { ...reviewMinimal.envelope.payload, handoffRev: 2 },
        },
        projectId,
      }),
    ).toBe(false);
    expect(
      verifyManagedLaunchReviewStartGrant({
        trust: { ...trust, projects: { [projectId]: { activeKeyIds: [] } } },
        envelope: reviewMinimal.envelope,
        projectId,
      }),
    ).toBe(false);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("issues a fresh managed_review verdict credential", () => {
  const { threadOrigin, nonce, issuedAt, ...identity } = reviewVerdictCredential.input;
  const input = {
    identity: { ...identity, reviewDepth: "light" as const },
    kid: host.kid,
    privateKeySeed: Buffer.from(host.seedHex, "hex"),
    nowMs: Date.parse(issuedAt),
  };
  const envelope = issueManagedLaunchReviewVerdictCredential(input);
  expect(envelope.kind).toBe(ManagedLaunchReviewVerdictCredentialKind);
  expect(envelope.payload.threadOrigin).toBe(threadOrigin);
  expect(envelope.payload.issuedAt).toBe(issuedAt);
  expect(envelope.payload.nonce).not.toBe(nonce);
  expect(Buffer.from(envelope.payload.nonce, "base64url")).toHaveLength(16);
  expect(envelope.payload.nonce).not.toBe(
    issueManagedLaunchReviewVerdictCredential(input).payload.nonce,
  );
  expect(
    verifyManagedLaunchEnvelope({
      envelope,
      expectedKind: ManagedLaunchReviewVerdictCredentialKind,
      publicKeyBase64Url: host.publicKeyBase64Url,
    }),
  ).toBe(true);
  expect(
    verifyManagedLaunchEnvelope({
      envelope,
      expectedKind: ManagedLaunchIdentityAssertionKind,
      publicKeyBase64Url: host.publicKeyBase64Url,
    }),
  ).toBe(false);
});

it("normalizes approved git sources and rejects unsafe URLs", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "managed-launch-"));
  try {
    const policyFilePath = NodePath.join(directory, "policy.json");
    const load = async (policy: unknown) => {
      await NodeFSP.writeFile(policyFilePath, JSON.stringify(policy));
      return loadManagedLaunchTrustStore(policyFilePath);
    };
    const trust = await load({
      approvedGitSources: {
        upstream: "https://example.test/upstream.git",
        mirror: { url: "git@example.test:mirror.git" },
      },
      projects: {
        "example-project": {
          activeKeyIds: [],
          approvedGitSources: { fork: { url: "/srv/git/fork.git" } },
        },
        "plain-project": { activeKeyIds: [] },
      },
    });
    expect(trust.approvedGitSources).toEqual({
      upstream: "https://example.test/upstream.git",
      mirror: "git@example.test:mirror.git",
    });
    expect(trust.projects["example-project"]?.approvedGitSources).toEqual({
      fork: "/srv/git/fork.git",
    });
    expect(trust.projects["plain-project"]).toEqual({ activeKeyIds: [] });
    for (const url of [
      "",
      " ",
      " https://example.test/a.git",
      "-uhttps://example.test",
      "--upload-pack=evil",
      "https://example.test/a b.git",
      "https://example.test/a\tb.git",
      "https://example.test/a\nb.git",
      "https://example.test/a\u0000b.git",
      "ext::sh -c evil",
      "EXT::sh",
    ]) {
      await expect(load({ approvedGitSources: { bad: url }, projects: {} })).rejects.toThrow();
      await expect(load({ approvedGitSources: { bad: { url } }, projects: {} })).rejects.toThrow();
      await expect(
        load({ projects: { p: { activeKeyIds: [], approvedGitSources: { bad: url } } } }),
      ).rejects.toThrow();
    }
    await expect(
      load({
        approvedGitSources: { bad: { url: "https://example.test", ref: "x" } },
        projects: {},
      }),
    ).rejects.toThrow();
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});
