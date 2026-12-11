import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import fixture from "./__fixtures__/managedLaunchV1Vectors.json" with { type: "json" };
import {
  canonicalDaemonPayloadDigestInput,
  canonicalizeJcs,
  canonicalManualPayloadDigestInput,
  isManagedLaunchDeadlineExpired,
  ManagedLaunchCreateRequest,
  ManagedLaunchClaimCredentialKind,
  ManagedLaunchErrorCode,
  managedLaunchErrorHttpStatus,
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
      request_mismatch: [409, false],
      launch_deadline_expired: [409, true],
      base_sha_unavailable: [409, true],
      launch_cap: [429, false],
      route_unavailable: [503, true],
      internal_error: [500, false],
      delegation_sealed: [409, false],
    } as const;
    for (const code of ManagedLaunchErrorCode.literals) {
      expect([
        managedLaunchErrorHttpStatus(code),
        shouldTombstoneManagedLaunchRefusal(code),
      ]).toEqual(expected[code]);
    }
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
    for (const field of ["parentThreadId", "parentEnvironmentId", "notifyParentOnComplete"]) {
      expect(parentless).not.toContain(`"${field}"`);
    }
    for (const options of [
      { parentEnvironmentId: request.parentEnvironmentId },
      { notifyParentOnComplete: "never" as const },
    ]) {
      expect(() => decodeCreateRequest({ ...createRequest, ...options })).toThrow();
      expect(() =>
        canonicalDaemonPayloadDigestInput({ ...decodeCreateRequest(createRequest), ...options }),
      ).toThrow("Parent options require parentThreadId.");
    }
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
