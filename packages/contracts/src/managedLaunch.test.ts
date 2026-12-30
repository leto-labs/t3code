import { EnvironmentId } from "./baseSchemas.ts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import reviewFixture from "./__fixtures__/managedLaunchReviewV1Vectors.json" with { type: "json" };
import fixture from "./__fixtures__/managedLaunchV1Vectors.json" with { type: "json" };
import {
  canonicalDaemonPayloadDigestInput,
  canonicalizeJcs,
  canonicalManualPayloadDigestInput,
  canonicalReviewPayloadDigestInput,
  isManagedLaunchDeadlineExpired,
  canonicalBackgroundPayloadDigestInput,
  ManagedLaunchAnyCreateRequest,
  ManagedLaunchCapabilitiesResponse,
  ManagedLaunchClaimCredential,
  ManagedLaunchCreateRequest,
  ManagedLaunchReviewCreateRequest,
  ManagedLaunchReviewDigestRequest,
  ManagedLaunchReviewStartGrantKind,
  ManagedLaunchReviewVerdictCredentialKind,
  ManagedLaunchReviewVerdictStdinPayload,
  ManagedLaunchClaimCredentialKind,
  ManagedLaunchErrorCode,
  managedLaunchErrorHttpStatus,
  ManagedLaunchFenceResponse,
  ManagedLaunchReadResponse,
  ManagedLaunchResolveRequest,
  shouldTombstoneManagedLaunchRefusal,
  ManagedLaunchSignedEnvelope,
  ManagedLaunchUtcTimestamp,
} from "./managedLaunch.ts";

const decodeCreateRequest = Schema.decodeUnknownSync(ManagedLaunchCreateRequest);
const decodeSignedEnvelope = Schema.decodeUnknownSync(ManagedLaunchSignedEnvelope);
const isTimestamp = Schema.is(ManagedLaunchUtcTimestamp);

describe("managed launch v1 contracts", () => {
  it("maps errors exhaustively and only tombstones launch refusals", () => {
    const expected = {
      invalid_request: [400, false],
      invalid_runtime_mode: [400, true],
      invalid_interaction_mode: [400, true],
      forbidden_caller_field: [400, false],
      insufficient_scope: [403, false],
      grant_invalid: [403, false],
      project_not_launchable: [403, false],
      store_epoch_mismatch: [409, false],
      dispatch_request_fenced: [409, false],
      bead_already_active: [409, true],
      thread_busy: [409, false],
      pinned: [409, false],
      not_delegated: [409, false],
      request_mismatch: [409, false],
      dispatch_request_conflict: [409, false],
      launch_deadline_expired: [409, true],
      base_sha_unavailable: [409, true],
      launch_cap: [429, false],
      route_unavailable: [503, true],
      internal_error: [500, false],
      delegation_sealed: [409, false],
      pinned_object_unavailable: [409, true],
      review_profile_unavailable: [409, true],
    } as const;
    for (const code of ManagedLaunchErrorCode.literals) {
      expect([
        managedLaunchErrorHttpStatus(code),
        shouldTombstoneManagedLaunchRefusal(code),
      ]).toEqual(expected[code]);
    }
  });

  it("binds a background request to the silent parent, brief and normalized route", () => {
    const decode = Schema.decodeUnknownSync(ManagedLaunchAnyCreateRequest);
    const input = {
      schemaVersion: 1,
      dispatchRequestId: "job",
      projectId: "repo",
      title: "Inspect",
      launchKind: "background",
      executionProfile: "read_only",
      routePolicy: fixture.daemonMinimal.input.routePolicy,
      brief: "Inspect",
      startDeadline: fixture.daemonMinimal.input.startDeadline,
      parentThreadId: "parent",
      parentEnvironmentId: "host",
      parentTitle: "Parent",
      notifyParentOnComplete: "never",
    };
    const request = decode(input);
    if (request.launchKind !== "background") throw new Error("Expected background launch");
    const digest = canonicalBackgroundPayloadDigestInput(request);
    expect(
      canonicalBackgroundPayloadDigestInput({
        ...request,
        routePolicy: { ...request.routePolicy, autoPoolThreadClass: "ephemeral" },
      }),
    ).toBe(digest);
    expect(canonicalBackgroundPayloadDigestInput({ ...request, parentThreadId: "other" })).not.toBe(
      digest,
    );
    expect(canonicalBackgroundPayloadDigestInput({ ...request, brief: "other" })).not.toBe(digest);
    for (const change of [
      { beadId: "bead" },
      { startGrant: {} },
      { parentThreadId: undefined },
      { notifyParentOnComplete: "always" },
      { executionProfile: "read_only_docs" },
    ])
      expect(() => decode({ ...input, ...change })).toThrow();
  });

  const { daemonMinimal, daemonWithOptionals, manualWithOptions } = fixture;
  const createRequest = {
    ...daemonMinimal.input,
    brief: "Example",
    startGrant: daemonMinimal.envelope,
  };

  it("canonicalizes daemon and manual requests from the shared vectors", () => {
    const decode = decodeCreateRequest;
    for (const vector of [daemonMinimal, daemonWithOptionals]) {
      const request = decode({ ...vector.input, brief: "Example", startGrant: vector.envelope });
      expect(canonicalDaemonPayloadDigestInput(request)).toBe(vector.canonicalPayloadJson);
    }
    const explicit = decode({ ...createRequest, ...daemonMinimal.explicitDefaultsInput });
    expect(canonicalDaemonPayloadDigestInput(explicit)).toBe(daemonMinimal.canonicalPayloadJson);

    const canonicalManual = canonicalManualPayloadDigestInput;
    const manual = {
      ...manualWithOptions.input,
      isolation: "worktree" as const,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    };
    const { emptyOptions } = manualWithOptions;
    expect(canonicalManual(manual)).toBe(manualWithOptions.canonicalPayloadJson);
    expect(canonicalManual({ ...manual, target: emptyOptions.input.target })).toBe(
      emptyOptions.canonicalPayloadJson,
    );
    expect(canonicalManual({ ...manual, target: emptyOptions.omittedOptionsInput.target })).toBe(
      emptyOptions.canonicalPayloadJson,
    );
    for (const options of [{}, []]) {
      expect(canonicalManual({ ...manual, target: { options } })).toBe(
        canonicalManual({ ...manual, target: undefined }),
      );
    }
  });

  it("requires a parent thread for parent options and defaults to silent parenting", () => {
    const { notifyParentOnComplete: explicitNotification, ...input } = daemonWithOptionals.input;
    const request = decodeCreateRequest({
      ...input,
      brief: "Example",
      startGrant: daemonWithOptionals.envelope,
    });
    expect(explicitNotification).toBe("never");
    expect(canonicalDaemonPayloadDigestInput(request)).toBe(
      daemonWithOptionals.canonicalPayloadJson,
    );
    const parentless = canonicalDaemonPayloadDigestInput(decodeCreateRequest(createRequest));
    for (const field of [
      "parentThreadId",
      "parentEnvironmentId",
      "parentTitle",
      "notifyParentOnComplete",
    ]) {
      expect(parentless).not.toContain(`"${field}"`);
    }
    for (const options of [
      { parentEnvironmentId: request.parentEnvironmentId },
      { parentTitle: "Parent" },
      { notifyParentOnComplete: "never" as const },
    ]) {
      expect(() => decodeCreateRequest({ ...createRequest, ...options })).toThrow();
      expect(() =>
        canonicalDaemonPayloadDigestInput({ ...decodeCreateRequest(createRequest), ...options }),
      ).toThrow("Parent options require parentThreadId.");
    }
  });

  it("validates parent titles by Unicode scalar count and binds their original bytes", () => {
    const request = { ...createRequest, ...daemonWithOptionals.input };
    for (const parentTitle of [
      null,
      "",
      " \u00a0",
      "\u2003\u202f",
      "\tParent",
      "Parent\n",
      "a\x00b",
      "a\x7fb",
      "a\u0085b",
      "a\ud800",
      "🧪".repeat(201),
    ]) {
      expect(() => decodeCreateRequest({ ...request, parentTitle })).toThrow(Schema.SchemaError);
    }
    const parentTitle = "🧪".repeat(200);
    expect(decodeCreateRequest({ ...request, parentTitle }).parentTitle).toBe(parentTitle);
    expect(decodeCreateRequest({ ...request, parentTitle: "\uFEFF" }).parentTitle).toBe("\uFEFF");
    const padded = ' Epic "A" 🧪 ';
    expect(
      canonicalDaemonPayloadDigestInput(decodeCreateRequest({ ...request, parentTitle: padded })),
    ).toBe(
      daemonWithOptionals.canonicalPayloadJson.replace(
        ',"projectId":',
        `,"parentTitle":${JSON.stringify(padded)},"projectId":`,
      ),
    );
  });

  it("rejects unknown caller fields, null optionals and invalid git names", () => {
    const decode = decodeCreateRequest;
    for (const field of ["account", "seat", "env", "hooks", "cwd", "workingDirectory"]) {
      expect(() => decode({ ...createRequest, [field]: "example" })).toThrow();
    }
    for (const ref of [
      null,
      "https://example.test",
      "with space",
      "ref@thing",
      "-flag",
      "a..b",
      "a\x7fb",
      "a//b",
    ]) {
      expect(() => decode({ ...createRequest, fetchRemote: ref })).toThrow();
      expect(() => decode({ ...createRequest, fetchBranch: ref })).toThrow();
    }
    expect(() => decode({ ...createRequest, brief: "a".repeat(120_001) })).toThrow();
    expect(() => decode({ ...createRequest, baseSha: "A".repeat(40) })).toThrow();
    expect(() => decode({ ...createRequest, beadId: "a".repeat(129) })).toThrow();
    expect(() => decode({ ...createRequest, dispatchRequestId: "a".repeat(129) })).toThrow();
  });

  it("validates Unicode in requests and envelope fields and requires a preferred route", () => {
    expect(() => decodeCreateRequest({ ...createRequest, brief: "\ud800" })).toThrow(
      Schema.SchemaError,
    );
    expect(() => decodeCreateRequest({ ...createRequest, routePolicy: { preferred: [] } })).toThrow(
      Schema.SchemaError,
    );
    expect(() => decodeSignedEnvelope({ ...daemonMinimal.envelope, kid: "\udfff" })).toThrow(
      Schema.SchemaError,
    );
    for (const malformed of ["\ud800", { ["\udfff"]: 1 }]) {
      expect(() => canonicalizeJcs(malformed)).toThrow(Schema.SchemaError);
    }
  });

  it("requires UTC instants and accepts the exact deadline", () => {
    expect(isTimestamp("2026-01-02T03:04:05+01:00")).toBe(false);
    expect(isTimestamp("2026-02-29T03:04:05Z")).toBe(false);
    expect(isTimestamp("2026-01-02T03:04:05.001Z")).toBe(true);
    const deadline = createRequest.startDeadline;
    expect(isManagedLaunchDeadlineExpired(deadline, Date.parse(deadline))).toBe(false);
    expect(isManagedLaunchDeadlineExpired(deadline, Date.parse(deadline) + 1)).toBe(true);
  });

  it("canonicalizes signing payloads with the kind prefix and rejects cross-kind shapes", () => {
    const decode = decodeSignedEnvelope;
    for (const vector of [
      daemonMinimal,
      daemonWithOptionals,
      manualWithOptions,
      fixture.claimCredentialDaemon,
      fixture.identityAssertionStamped,
    ]) {
      const { kind, payload } = decode(vector.envelope);
      expect(`${kind}\n${canonicalizeJcs(payload)}`).toBe(vector.signingInputUtf8);
    }
    const claim = fixture.claimCredentialDaemon.envelope;
    expect(decode(claim).kind).toBe(ManagedLaunchClaimCredentialKind);
    expect(() => decode({ ...claim, kind: "t3.start_grant.v1" })).toThrow();
    expect(() => decode({ ...claim, kind: "t3.identity_assertion.v1" })).toThrow();
  });

  it("uses UTF-16 ordering, compact escaping, and rejects non-JSON values", () => {
    expect(
      canonicalizeJcs({
        "2": "second",
        "10": "first",
        array: [{ ignored: undefined, z: true, a: -0 }],
        "\uffff": 1e30,
        "😀": "line\n",
      }),
    ).toBe('{"10":"first","2":"second","array":[{"a":0,"z":true}],"😀":"line\\n","\uffff":1e+30}');
    for (const invalid of [NaN, Infinity, -Infinity, [undefined], Array(1)]) {
      expect(() => canonicalizeJcs(invalid)).toThrow(TypeError);
    }
  });
});

describe("managed launch review v1 contracts", () => {
  const {
    reviewMinimal,
    reviewWithOptionals,
    reviewWorktreeFullAccess,
    reviewVerdictCredential,
    reviewIdentityAssertion,
  } = reviewFixture;
  const decodeReviewCreate = Schema.decodeUnknownSync(ManagedLaunchReviewCreateRequest);
  const decodeReviewDigest = Schema.decodeUnknownSync(ManagedLaunchReviewDigestRequest);
  const decodeAnyCreate = Schema.decodeUnknownSync(ManagedLaunchAnyCreateRequest);
  const decodeClaim = Schema.decodeUnknownSync(ManagedLaunchClaimCredential);
  const decodeVerdict = Schema.decodeUnknownSync(ManagedLaunchReviewVerdictStdinPayload);
  const reviewCreate = {
    ...reviewMinimal.input,
    brief: reviewMinimal.brief,
    verdictToken: "example-verdict-token",
    startGrant: reviewMinimal.envelope,
  };

  it("canonicalizes review requests from the shared vectors without secrets", () => {
    for (const vector of [reviewMinimal, reviewWithOptionals, reviewWorktreeFullAccess]) {
      const request = decodeReviewCreate({
        ...reviewCreate,
        ...vector.input,
        startGrant: vector.envelope,
      });
      const canonical = canonicalReviewPayloadDigestInput(request);
      expect(canonical).toBe(vector.canonicalPayloadJson);
      expect(canonicalReviewPayloadDigestInput(decodeReviewDigest(vector.input))).toBe(canonical);
      for (const field of ["brief", "verdictToken", "startGrant"]) {
        expect(canonical).not.toContain(`"${field}"`);
      }
    }
    const explicit = decodeReviewDigest(reviewMinimal.explicitDefaultsInput);
    expect(canonicalReviewPayloadDigestInput(explicit)).toBe(reviewMinimal.canonicalPayloadJson);
  });

  it("accepts an optional review execution profile when resolving a route", () => {
    const decode = Schema.decodeUnknownSync(ManagedLaunchResolveRequest);
    const input = {
      projectId: reviewWorktreeFullAccess.input.projectId,
      routePolicy: reviewWorktreeFullAccess.input.routePolicy,
      launchKind: "review",
      storeEpoch: reviewWorktreeFullAccess.envelope.payload.storeEpoch,
    };
    expect(decode(input)).not.toHaveProperty("executionProfile");
    expect(decode({ ...input, executionProfile: "worktree_full_access" })).toMatchObject({
      executionProfile: "worktree_full_access",
    });
  });

  it("binds optional parent lineage into a review digest", () => {
    const parentOptions = {
      parentThreadId: "parent-thread",
      parentEnvironmentId: EnvironmentId.make("parent-environment"),
      parentTitle: "Parent review coordinator",
    };
    const baseline = JSON.parse(reviewMinimal.canonicalPayloadJson);
    for (const lineage of [{ parentThreadId: parentOptions.parentThreadId }, parentOptions]) {
      const digest = decodeReviewDigest({ ...reviewMinimal.input, ...lineage });
      const create = decodeReviewCreate({ ...reviewCreate, ...lineage });
      const expected = canonicalizeJcs({ ...baseline, ...lineage });
      expect(canonicalReviewPayloadDigestInput(digest)).toBe(expected);
      expect(canonicalReviewPayloadDigestInput(create)).toBe(expected);
    }

    const request = decodeReviewDigest(reviewMinimal.input);
    for (const orphanOptions of [
      { parentEnvironmentId: parentOptions.parentEnvironmentId },
      { parentTitle: parentOptions.parentTitle },
    ]) {
      expect(() => decodeReviewDigest({ ...reviewMinimal.input, ...orphanOptions })).toThrow(
        "Parent options require parentThreadId.",
      );
      expect(() => decodeReviewCreate({ ...reviewCreate, ...orphanOptions })).toThrow(
        "Parent options require parentThreadId.",
      );
      expect(() => canonicalReviewPayloadDigestInput({ ...request, ...orphanOptions })).toThrow(
        "Parent options require parentThreadId.",
      );
    }
    expect(() =>
      decodeReviewCreate({ ...reviewCreate, ...parentOptions, notifyParentOnComplete: "always" }),
    ).toThrow(Schema.SchemaError);
  });

  it("dispatches implement and review create requests through one union", () => {
    expect(decodeAnyCreate(reviewCreate).launchKind).toBe("review");
    const implement = {
      ...fixture.daemonMinimal.input,
      brief: "Example",
      startGrant: fixture.daemonMinimal.envelope,
    };
    expect(decodeAnyCreate(implement).launchKind).toBe("implement");
    expect(() => decodeCreateRequest({ ...implement, launchKind: "review" })).toThrow();
    expect(() =>
      decodeReviewCreate({ ...reviewCreate, startGrant: fixture.daemonMinimal.envelope }),
    ).toThrow();
    expect(() => decodeReviewCreate({ ...reviewCreate, baseSha: implement.baseSha })).toThrow();
    expect(() => decodeReviewCreate({ ...reviewCreate, verdictToken: " " })).toThrow();
    expect(() => decodeReviewCreate({ ...reviewCreate, executionProfile: "full" })).toThrow();
  });

  it("rejects a verdict deadline before the start deadline", () => {
    const early = { verdictDeadline: "2026-01-02T03:09:04Z" };
    expect(() => decodeReviewDigest({ ...reviewMinimal.input, ...early })).toThrow(
      Schema.SchemaError,
    );
    expect(() => decodeReviewCreate({ ...reviewCreate, ...early })).toThrow(Schema.SchemaError);
    expect(() =>
      decodeSignedEnvelope({
        ...reviewMinimal.envelope,
        payload: { ...reviewMinimal.envelope.payload, ...early },
      }),
    ).toThrow(Schema.SchemaError);
    expect(() =>
      canonicalReviewPayloadDigestInput({ ...decodeReviewDigest(reviewMinimal.input), ...early }),
    ).toThrow("Review startDeadline must not be after verdictDeadline.");
    const same = { verdictDeadline: reviewMinimal.input.startDeadline };
    expect(decodeReviewDigest({ ...reviewMinimal.input, ...same }).verdictDeadline).toBe(
      same.verdictDeadline,
    );
  });

  it("signs review envelopes over kind-prefixed payloads and keeps managed_review out of claims", () => {
    for (const vector of [
      reviewMinimal,
      reviewWithOptionals,
      reviewWorktreeFullAccess,
      reviewVerdictCredential,
      reviewIdentityAssertion,
    ]) {
      const { kind, payload } = decodeSignedEnvelope(vector.envelope);
      expect(`${kind}\n${canonicalizeJcs(payload)}`).toBe(vector.signingInputUtf8);
    }
    expect(decodeSignedEnvelope(reviewMinimal.envelope).kind).toBe(
      ManagedLaunchReviewStartGrantKind,
    );
    expect(decodeSignedEnvelope(reviewVerdictCredential.envelope).kind).toBe(
      ManagedLaunchReviewVerdictCredentialKind,
    );
    expect(decodeSignedEnvelope(reviewIdentityAssertion.envelope).payload).toMatchObject({
      threadOrigin: "managed_review",
    });
    expect(() =>
      decodeSignedEnvelope({ ...reviewMinimal.envelope, kind: "t3.start_grant.v1" }),
    ).toThrow();
    expect(() =>
      decodeSignedEnvelope({ ...reviewVerdictCredential.envelope, kind: "t3.claim_credential.v1" }),
    ).toThrow();
    const claim = fixture.claimCredentialDaemon.envelope;
    expect(() =>
      decodeClaim({ ...claim, payload: { ...claim.payload, threadOrigin: "managed_review" } }),
    ).toThrow();
    expect(() =>
      decodeSignedEnvelope({
        ...reviewVerdictCredential.envelope,
        payload: { ...reviewVerdictCredential.envelope.payload, threadOrigin: "managed_daemon" },
      }),
    ).toThrow();
  });

  it("requires a p0 or p1 finding for rework verdicts", () => {
    const base = {
      verdictCredential: reviewVerdictCredential.envelope,
      verdictToken: "example-verdict-token",
      summary: "Looks good.",
    };
    const finding = {
      severity: "p1",
      pathOrInvariant: "src/example.ts",
      evidence: "Throws on empty input.",
      requestedCorrection: "Guard the empty case.",
    };
    expect(decodeVerdict({ ...base, verdict: "pass" }).verdict).toBe("pass");
    expect(decodeVerdict({ ...base, verdict: "rework", findings: [finding] }).verdict).toBe(
      "rework",
    );
    for (const findings of [[], [{ ...finding, severity: "p2" }], undefined]) {
      expect(() => decodeVerdict({ ...base, verdict: "rework", findings })).toThrow();
    }
    expect(() => decodeVerdict({ ...base, verdict: "pass", findings: [finding] })).toThrow();
    expect(() =>
      decodeVerdict({ ...base, verdict: "rework", findings: [{ ...finding, severity: "p3" }] }),
    ).toThrow();
  });

  it("accepts optional review profiles in capabilities", () => {
    const decode = Schema.decodeUnknownSync(ManagedLaunchCapabilitiesResponse);
    const capabilities = {
      storeEpoch: "epoch",
      maxEventSequence: 0,
      highWaterLaunchSeq: 0,
      schemaVersion: 1,
      capabilities: [],
      restartSuppression: "grant_backed",
      claimSigningKey: null,
      claimSigningKeyIsolated: false,
      projects: [],
    };
    expect(decode(capabilities).reviewProfiles).toBeUndefined();
    expect(
      decode({ ...capabilities, reviewProfiles: ["read_only", "read_only_docs"] }).reviewProfiles,
    ).toEqual(["read_only", "read_only_docs"]);
    expect(() => decode({ ...capabilities, reviewProfiles: ["write"] })).toThrow();
  });

  it("keeps review metadata on started read and fence responses", () => {
    const decodeRead = Schema.decodeUnknownSync(ManagedLaunchReadResponse);
    const decodeFence = Schema.decodeUnknownSync(ManagedLaunchFenceResponse);
    const implement = {
      dispatchRequestId: reviewMinimal.input.dispatchRequestId,
      storeEpoch: "epoch",
      maxEventSequence: 3,
      result: "started",
      threadId: "thread-1",
      nodeId: null,
      threadState: "sealed",
      sealedAt: "2026-01-02T03:04:05.000Z",
      worktreePath: "/worktrees/example/review-thread-1",
      branch: null,
      baseSha: reviewMinimal.input.reviewSubject.handoffCommit,
    };
    const reviewMetadata = {
      launchKind: "review",
      executionProfile: "read_only_docs",
      handoffCommit: reviewMinimal.input.reviewSubject.handoffCommit,
      handoffRev: 4,
      reviewDepth: "deep",
      packetDigest: reviewMinimal.input.packetDigest,
    } as const;
    const review = { ...implement, ...reviewMetadata };
    expect(decodeRead(review)).toMatchObject(reviewMetadata);
    expect(decodeFence(review)).toMatchObject(reviewMetadata);
    for (const decoded of [decodeRead(implement), decodeFence(implement)]) {
      expect(decoded).toEqual(implement);
    }
    expect(() => decodeRead({ ...review, executionProfile: "full" })).toThrow();
    expect(() => decodeRead({ ...review, packetDigest: "sha256:nope" })).toThrow();
  });
});
