import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { AutoPoolThreadClass } from "./autoPoolHints.ts";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  OrchestrationV2BeadId,
  OrchestrationV2DispatchRequestId,
  ProviderTurnServiceTier,
} from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const isWellFormed = (value: string) => !/[\uD800-\uDFFF]/u.test(value);
const wellFormedString = Schema.String.check(
  Schema.makeFilter(isWellFormed, { message: "Managed launch requires well-formed Unicode." }),
);
const decodeWellFormedString = Schema.decodeUnknownSync(wellFormedString);

function hasWellFormedStrings(value: unknown): boolean {
  if (typeof value === "string") return isWellFormed(value);
  if (Array.isArray(value)) return value.every(hasWellFormedStrings);
  if (value === null || typeof value !== "object") return true;
  return Object.entries(value).every(
    ([key, field]) => isWellFormed(key) && hasWellFormedStrings(field),
  );
}

const strict = <S extends Schema.Top & { readonly fields: object }>(schema: S) =>
  Schema.Unknown.check(
    Schema.makeFilter(hasWellFormedStrings, {
      message: "Managed launch requires well-formed Unicode.",
    }),
    Schema.makeFilter(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        Object.keys(value).every((key) => Object.hasOwn(schema.fields, key)),
    ),
  ).pipe(Schema.decodeTo(schema));

const id = TrimmedNonEmptyString;
const sequence = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const launchPath = Schema.Literals(["daemon", "manual"]);
const managedOrigin = Schema.Literals(["managed_daemon", "managed_manual"]);
const dispatchFields = {
  dispatchRequestId: OrchestrationV2DispatchRequestId,
  beadId: OrchestrationV2BeadId,
};
const challenge = Schema.String.check(Schema.isMaxLength(128));
const nonce = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{22,}$/),
  Schema.makeFilter((value) => {
    switch (value.length % 4) {
      case 0:
        return true;
      case 2:
        return /[AQgw]$/.test(value);
      case 3:
        return /[AEIMQUYcgkosw048]$/.test(value);
      default:
        return false;
    }
  }),
);

export const ManagedLaunchUtcTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/),
  Schema.makeFilter((value) => {
    const ms = Date.parse(value);
    const normalized = value.length === 20 ? value.replace(/Z$/, ".000Z") : value;
    return Number.isFinite(ms) && DateTime.formatIso(DateTime.makeUnsafe(ms)) === normalized;
  }),
);
export const ManagedLaunchPublicKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));
const signature = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/));
export const ManagedLaunchSha256 = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/));
const baseSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const gitName = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value.length > 0 &&
      !value.startsWith("-") &&
      !value.endsWith(".") &&
      !value.includes("..") &&
      !/[\s\p{Cc}~^:?*[\\@]/u.test(value) &&
      value
        .split("/")
        .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")),
  ),
);

export const ManagedLaunchStartGrantKind = "t3.start_grant.v1";
export const ManagedLaunchClaimCredentialKind = "t3.claim_credential.v1";
export const ManagedLaunchIdentityAssertionKind = "t3.identity_assertion.v1";
export const ManagedLaunchReviewStartGrantKind = "t3.review_start_grant.v1";
export const ManagedLaunchReviewVerdictCredentialKind = "t3.review_verdict_credential.v1";

export const ManagedLaunchReviewDepth = Schema.Literals(["light", "deep"]);
export const ManagedLaunchReviewExecutionProfile = Schema.Literals([
  "read_only",
  "read_only_docs",
  "worktree_full_access",
]);
export type ManagedLaunchReviewExecutionProfile = typeof ManagedLaunchReviewExecutionProfile.Type;

const hasOrderedReviewDeadlines = ({
  startDeadline,
  verdictDeadline,
}: {
  readonly startDeadline: string;
  readonly verdictDeadline: string;
}) => Date.parse(startDeadline) <= Date.parse(verdictDeadline);
const orderedReviewDeadlines = Schema.makeFilter(hasOrderedReviewDeadlines, {
  message: "Review startDeadline must not be after verdictDeadline.",
});

const startGrantPayload = strict(
  Schema.Struct({
    ledgerId: id,
    projectId: id,
    ...dispatchFields,
    environmentId: id,
    storeEpoch: id,
    launchPath,
    startDeadline: ManagedLaunchUtcTimestamp,
    payloadDigest: ManagedLaunchSha256,
    issuedAt: ManagedLaunchUtcTimestamp,
  }),
);

const claimCredentialPayload = strict(
  Schema.Struct({
    environmentId: id,
    threadId: id,
    threadOrigin: managedOrigin,
    ...dispatchFields,
    nonce,
    issuedAt: ManagedLaunchUtcTimestamp,
  }),
);

export const MANAGED_LAUNCH_IDENTITY_ASSERTION_TTL_MS = 60_000;

const identityAssertionPayload = strict(
  Schema.Struct({
    environmentId: id,
    threadId: id,
    threadOrigin: Schema.Union([
      managedOrigin,
      Schema.Literals(["managed_review", "delegated", "interactive"]),
    ]),
    beadId: Schema.optionalKey(OrchestrationV2BeadId),
    dispatchRequestId: Schema.optionalKey(OrchestrationV2DispatchRequestId),
    nonce,
    challenge: Schema.optionalKey(challenge),
    issuedAt: ManagedLaunchUtcTimestamp,
    expiresAt: ManagedLaunchUtcTimestamp,
  }).check(
    Schema.makeFilter(
      ({ issuedAt, expiresAt }) =>
        Date.parse(expiresAt) - Date.parse(issuedAt) === MANAGED_LAUNCH_IDENTITY_ASSERTION_TTL_MS,
    ),
  ),
);

const reviewVerdictCredentialPayload = strict(
  Schema.Struct({
    environmentId: id,
    threadId: id,
    threadOrigin: Schema.Literal("managed_review"),
    ...dispatchFields,
    handoffCommit: baseSha,
    handoffRev: sequence,
    reviewDepth: ManagedLaunchReviewDepth,
    nonce,
    issuedAt: ManagedLaunchUtcTimestamp,
  }),
);

const reviewStartGrantPayload = strict(
  Schema.Struct({
    ledgerId: id,
    projectId: id,
    ...dispatchFields,
    handoffCommit: baseSha,
    handoffRev: sequence,
    reviewDepth: ManagedLaunchReviewDepth,
    executionProfile: ManagedLaunchReviewExecutionProfile,
    environmentId: id,
    storeEpoch: id,
    launchPath: Schema.Literal("daemon"),
    startDeadline: ManagedLaunchUtcTimestamp,
    verdictDeadline: ManagedLaunchUtcTimestamp,
    payloadDigest: ManagedLaunchSha256,
    issuedAt: ManagedLaunchUtcTimestamp,
  }).check(orderedReviewDeadlines),
);

const envelope = <K extends string, P extends Schema.Top>(kind: K, payload: P) =>
  strict(
    Schema.Struct({
      v: Schema.Literal(1),
      kind: Schema.Literal(kind),
      kid: id,
      payload,
      sig: signature,
    }),
  );

export const ManagedLaunchStartGrant = envelope(ManagedLaunchStartGrantKind, startGrantPayload);
export const ManagedLaunchClaimCredential = envelope(
  ManagedLaunchClaimCredentialKind,
  claimCredentialPayload,
);
export const ManagedLaunchIdentityAssertion = envelope(
  ManagedLaunchIdentityAssertionKind,
  identityAssertionPayload,
);
export const ManagedLaunchReviewStartGrant = envelope(
  ManagedLaunchReviewStartGrantKind,
  reviewStartGrantPayload,
);
export const ManagedLaunchReviewVerdictCredential = envelope(
  ManagedLaunchReviewVerdictCredentialKind,
  reviewVerdictCredentialPayload,
);
export const ManagedLaunchSignedEnvelope = Schema.Union([
  ManagedLaunchStartGrant,
  ManagedLaunchClaimCredential,
  ManagedLaunchIdentityAssertion,
  ManagedLaunchReviewStartGrant,
  ManagedLaunchReviewVerdictCredential,
]);
export type ManagedLaunchSignedEnvelope = typeof ManagedLaunchSignedEnvelope.Type;
export type ManagedLaunchClaimCredential = typeof ManagedLaunchClaimCredential.Type;
export type ManagedLaunchReviewStartGrant = typeof ManagedLaunchReviewStartGrant.Type;
export type ManagedLaunchReviewVerdictCredential = typeof ManagedLaunchReviewVerdictCredential.Type;

export const isManagedLaunchDeadlineExpired = (startDeadline: string, nowMs: number) =>
  nowMs > Date.parse(startDeadline);

const routeArmFields = {
  providerInstanceId: id,
  model: id,
  effort: Schema.optional(id),
  serviceTier: Schema.optional(ProviderTurnServiceTier),
};
const ManagedLaunchRouteArm = strict(Schema.Struct(routeArmFields));

export const ManagedLaunchRealizedRoute = Schema.Struct({
  ...routeArmFields,
  autoPoolThreadClass: Schema.optionalKey(AutoPoolThreadClass),
  poolInstanceId: Schema.optionalKey(id),
  accountRef: Schema.optionalKey(id),
});

export const ManagedLaunchResolveResponse = Schema.Struct({
  realizedRoute: ManagedLaunchRealizedRoute,
});

const managedLaunchRoutePolicy = strict(
  Schema.Struct({
    preferred: Schema.Array(ManagedLaunchRouteArm).check(Schema.isMinLength(1)),
    allowedProviders: Schema.optional(Schema.Array(id)),
    maxServiceTier: Schema.optional(ProviderTurnServiceTier),
    fastMode: Schema.optional(Schema.Boolean),
    autoPoolThreadClass: Schema.optional(Schema.Literals(["ephemeral", "interactive"])),
  }),
);

const parentTitle = wellFormedString.check(
  Schema.makeFilter(
    (title) => /\P{White_Space}/u.test(title) && [...title].length <= 200 && !/\p{Cc}/u.test(title),
    { message: "Parent title must be non-blank and at most 200 characters without controls." },
  ),
);

const parentFields = {
  parentThreadId: Schema.optional(id),
  parentEnvironmentId: Schema.optional(EnvironmentId),
  parentTitle: Schema.optionalKey(parentTitle),
};

const daemonFields = {
  ...dispatchFields,
  schemaVersion: Schema.Literal(1),
  projectId: id,
  launchKind: Schema.Literal("implement"),
  baseSha,
  fetchRemote: Schema.optional(gitName),
  fetchBranch: Schema.optional(gitName),
  briefSha256: ManagedLaunchSha256,
  runtimeMode: Schema.optional(Schema.Literals(["full-access", "auto"])),
  interactionMode: Schema.optional(Schema.Literal("default")),
  routePolicy: managedLaunchRoutePolicy,
  startDeadline: ManagedLaunchUtcTimestamp,
  ...parentFields,
  notifyParentOnComplete: Schema.optional(Schema.Literals(["always", "never", "on_failure"])),
};

const daemonDigestRequest = Schema.Struct(daemonFields);
export type ManagedLaunchDaemonDigestRequest = typeof daemonDigestRequest.Type;

const hasValidParent = ({
  parentThreadId,
  parentEnvironmentId,
  parentTitle,
  notifyParentOnComplete,
}: Pick<
  ManagedLaunchDaemonDigestRequest,
  "parentThreadId" | "parentEnvironmentId" | "parentTitle" | "notifyParentOnComplete"
>) =>
  parentThreadId !== undefined ||
  (parentEnvironmentId === undefined &&
    parentTitle === undefined &&
    notifyParentOnComplete === undefined);

const validParent = Schema.makeFilter(hasValidParent, {
  message: "Parent options require parentThreadId.",
});

const manualOptionSelections = Schema.Array(
  Schema.Struct({ id: wellFormedString, value: Schema.Unknown }),
).check(
  Schema.makeFilter((options) => new Set(options.map(({ id }) => id)).size === options.length, {
    message: "Managed launch option IDs must be unique.",
  }),
);
const decodeManualOptionSelections = Schema.decodeUnknownSync(manualOptionSelections);

const manualDigestRequest = Schema.Struct({
  ...dispatchFields,
  projectId: id,
  environmentId: id,
  taskSha256: ManagedLaunchSha256,
  isolation: Schema.Literals(["shared", "worktree"]),
  baseRef: Schema.optional(id),
  startFromOrigin: Schema.optional(Schema.Boolean),
  target: Schema.optional(
    strict(
      Schema.Struct({
        providerInstanceId: Schema.optional(id),
        driverKind: Schema.optional(id),
        model: Schema.optional(id),
        environmentId: Schema.optional(id),
        projectId: Schema.optional(id),
        options: Schema.optional(
          Schema.Union([Schema.Record(wellFormedString, Schema.Unknown), manualOptionSelections]),
        ),
      }),
    ),
  ),
  runtimeMode: Schema.optional(Schema.Union([Schema.Literal("inherit"), RuntimeMode])),
  interactionMode: Schema.optional(
    Schema.Union([Schema.Literal("inherit"), ProviderInteractionMode]),
  ),
  startDeadline: ManagedLaunchUtcTimestamp,
});
export type ManagedLaunchManualDigestRequest = typeof manualDigestRequest.Type;

export const ManagedLaunchCreateRequest = strict(
  Schema.Struct({
    ...daemonFields,
    brief: Schema.String.check(Schema.isMaxLength(120_000)),
    startGrant: ManagedLaunchStartGrant,
  }),
).check(validParent);
export type ManagedLaunchCreateRequest = typeof ManagedLaunchCreateRequest.Type;

export const ManagedLaunchReviewSubject = strict(
  Schema.Struct({
    handoffCommit: baseSha,
    handoffRev: sequence,
    reviewDepth: ManagedLaunchReviewDepth,
    comparisonBaseSha: baseSha,
    destinationSha: Schema.optional(baseSha),
    prerequisiteShas: Schema.optional(Schema.Array(baseSha)),
  }),
);
export type ManagedLaunchReviewSubject = typeof ManagedLaunchReviewSubject.Type;

const reviewDaemonFields = {
  ...dispatchFields,
  schemaVersion: Schema.Literal(1),
  projectId: id,
  launchKind: Schema.Literal("review"),
  executionProfile: ManagedLaunchReviewExecutionProfile,
  reviewSubject: ManagedLaunchReviewSubject,
  fetchSourceIds: Schema.optional(Schema.Array(id)),
  packetDigest: ManagedLaunchSha256,
  briefSha256: ManagedLaunchSha256,
  routePolicy: managedLaunchRoutePolicy,
  startDeadline: ManagedLaunchUtcTimestamp,
  verdictDeadline: ManagedLaunchUtcTimestamp,
  ...parentFields,
};

export const ManagedLaunchReviewDigestRequest = strict(Schema.Struct(reviewDaemonFields)).check(
  orderedReviewDeadlines,
  validParent,
);
export type ManagedLaunchReviewDigestRequest = typeof ManagedLaunchReviewDigestRequest.Type;

export const ManagedLaunchReviewCreateRequest = strict(
  Schema.Struct({
    ...reviewDaemonFields,
    brief: Schema.String.check(Schema.isMaxLength(120_000)),
    verdictToken: TrimmedNonEmptyString,
    startGrant: ManagedLaunchReviewStartGrant,
  }),
).check(orderedReviewDeadlines, validParent);
export type ManagedLaunchReviewCreateRequest = typeof ManagedLaunchReviewCreateRequest.Type;

export const ManagedLaunchBackgroundCreateRequest = strict(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    dispatchRequestId: OrchestrationV2DispatchRequestId,
    projectId: id,
    title: id.check(Schema.isMaxLength(512)),
    launchKind: Schema.Literal("background"),
    executionProfile: Schema.Literal("read_only"),
    routePolicy: managedLaunchRoutePolicy,
    brief: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120_000)),
    startDeadline: ManagedLaunchUtcTimestamp,
    parentThreadId: id,
    parentEnvironmentId: EnvironmentId,
    parentTitle,
    notifyParentOnComplete: Schema.Literal("never"),
  }),
);
export type ManagedLaunchBackgroundCreateRequest = typeof ManagedLaunchBackgroundCreateRequest.Type;

export const ManagedLaunchAnyCreateRequest = Schema.Union([
  ManagedLaunchBackgroundCreateRequest,
  ManagedLaunchCreateRequest,
  ManagedLaunchReviewCreateRequest,
]);
export type ManagedLaunchAnyCreateRequest = typeof ManagedLaunchAnyCreateRequest.Type;

export const ManagedLaunchReviewFindingSeverity = Schema.Literals(["p0", "p1", "p2"]);
export const ManagedLaunchReviewVerdictFinding = strict(
  Schema.Struct({
    severity: ManagedLaunchReviewFindingSeverity,
    pathOrInvariant: id,
    evidence: id,
    requestedCorrection: id,
  }),
);
export type ManagedLaunchReviewVerdictFinding = typeof ManagedLaunchReviewVerdictFinding.Type;

export const ManagedLaunchReviewPassStdinPayload = strict(
  Schema.Struct({
    verdictCredential: ManagedLaunchReviewVerdictCredential,
    verdictToken: id,
    verdict: Schema.Literal("pass"),
    summary: id,
  }),
);
export const ManagedLaunchReviewReworkStdinPayload = strict(
  Schema.Struct({
    verdictCredential: ManagedLaunchReviewVerdictCredential,
    verdictToken: id,
    verdict: Schema.Literal("rework"),
    summary: id,
    findings: Schema.Array(ManagedLaunchReviewVerdictFinding).check(
      Schema.isMinLength(1),
      Schema.makeFilter(
        (findings) =>
          findings.some((finding) => finding.severity === "p0" || finding.severity === "p1"),
        { message: "Rework verdict requires at least one p0 or p1 finding." },
      ),
    ),
  }),
);
export const ManagedLaunchReviewVerdictStdinPayload = Schema.Union([
  ManagedLaunchReviewPassStdinPayload,
  ManagedLaunchReviewReworkStdinPayload,
]);
export type ManagedLaunchReviewVerdictStdinPayload =
  typeof ManagedLaunchReviewVerdictStdinPayload.Type;
export const ManagedLaunchResolveRequest = Schema.Union([
  strict(
    Schema.Struct({
      dispatchRequestId: OrchestrationV2DispatchRequestId,
      storeEpoch: id,
    }),
  ),
  strict(
    Schema.Struct({
      projectId: id,
      routePolicy: managedLaunchRoutePolicy,
      storeEpoch: id,
      launchKind: Schema.optional(Schema.Literals(["implement", "review", "background"])),
      executionProfile: Schema.optional(ManagedLaunchReviewExecutionProfile),
    }),
  ),
]);
export const ManagedLaunchIdentityAssertionRequest = strict(
  Schema.Struct({
    challenge: Schema.optionalKey(challenge),
  }),
);

export const ManagedLaunchErrorCode = Schema.Literals([
  "invalid_request",
  "invalid_runtime_mode",
  "invalid_interaction_mode",
  "forbidden_caller_field",
  "insufficient_scope",
  "grant_invalid",
  "project_not_launchable",
  "store_epoch_mismatch",
  "dispatch_request_fenced",
  "bead_already_active",
  "thread_busy",
  "pinned",
  "not_delegated",
  "request_mismatch",
  "dispatch_request_conflict",
  "launch_deadline_expired",
  "base_sha_unavailable",
  "launch_cap",
  "route_unavailable",
  "internal_error",
  "delegation_sealed",
  "pinned_object_unavailable",
  "review_profile_unavailable",
]);
export type ManagedLaunchErrorCode = typeof ManagedLaunchErrorCode.Type;

const statusByCode = {
  invalid_request: 400,
  invalid_runtime_mode: 400,
  invalid_interaction_mode: 400,
  forbidden_caller_field: 400,
  insufficient_scope: 403,
  grant_invalid: 403,
  project_not_launchable: 403,
  store_epoch_mismatch: 409,
  dispatch_request_fenced: 409,
  bead_already_active: 409,
  thread_busy: 409,
  pinned: 409,
  not_delegated: 409,
  request_mismatch: 409,
  dispatch_request_conflict: 409,
  launch_deadline_expired: 409,
  base_sha_unavailable: 409,
  launch_cap: 429,
  route_unavailable: 503,
  internal_error: 500,
  delegation_sealed: 409,
  pinned_object_unavailable: 409,
  review_profile_unavailable: 409,
} as const satisfies Record<ManagedLaunchErrorCode, number>;

export const managedLaunchErrorHttpStatus = (code: ManagedLaunchErrorCode) => statusByCode[code];

// Call only after scope, grant, epoch, and request binding have been verified.
export const shouldTombstoneManagedLaunchRefusal = (code: ManagedLaunchErrorCode) =>
  code === "base_sha_unavailable" ||
  code === "route_unavailable" ||
  code === "bead_already_active" ||
  code === "launch_deadline_expired" ||
  code === "invalid_runtime_mode" ||
  code === "invalid_interaction_mode" ||
  code === "pinned_object_unavailable" ||
  code === "review_profile_unavailable";

export const ManagedLaunchErrorResponse = Schema.Struct({
  code: ManagedLaunchErrorCode,
  message: Schema.String,
});

export const ManagedLaunchRecord = Schema.Struct({
  ...dispatchFields,
  launchPath,
  projectId: id,
  state: id,
  requestDigest: ManagedLaunchSha256,
  threadId: Schema.optionalKey(id),
  nodeId: Schema.optionalKey(id),
  refusalCode: Schema.optionalKey(ManagedLaunchErrorCode),
  storeEpoch: id,
  launchSeq: sequence,
  createdAt: ManagedLaunchUtcTimestamp,
  updatedAt: ManagedLaunchUtcTimestamp,
});
const snapshotFields = {
  storeEpoch: id,
  maxEventSequence: sequence,
  highWaterLaunchSeq: sequence,
};
const responseSnapshot = {
  storeEpoch: id,
  maxEventSequence: sequence,
};
const responseDispatch = {
  dispatchRequestId: OrchestrationV2DispatchRequestId,
  ...responseSnapshot,
};
const startedResponse = Schema.Struct({
  ...responseDispatch,
  result: Schema.Literal("started"),
  threadId: id,
  nodeId: Schema.NullOr(id),
  threadState: Schema.Literals(["busy", "quiescent", "sealed", "terminal"]),
  sealedAt: Schema.NullOr(ManagedLaunchUtcTimestamp),
  worktreePath: Schema.NullOr(id),
  branch: Schema.NullOr(id),
  realizedRoute: Schema.optionalKey(ManagedLaunchRealizedRoute),
  baseSha: Schema.optionalKey(baseSha),
  launchKind: Schema.optionalKey(Schema.Literals(["implement", "review", "background"])),
  executionProfile: Schema.optionalKey(ManagedLaunchReviewExecutionProfile),
  handoffCommit: Schema.optionalKey(baseSha),
  handoffRev: Schema.optionalKey(sequence),
  reviewDepth: Schema.optionalKey(ManagedLaunchReviewDepth),
  packetDigest: Schema.optionalKey(ManagedLaunchSha256),
});
const neverStartedResponse = Schema.Struct({
  ...responseDispatch,
  result: Schema.Literal("never_started"),
  refusalCode: Schema.Union([ManagedLaunchErrorCode, Schema.Literal("fenced")]),
});

export const ManagedLaunchReadResponse = Schema.Union([
  Schema.Struct({ ...responseDispatch, result: Schema.Literal("unknown") }),
  neverStartedResponse,
  startedResponse,
]);
export const ManagedLaunchFenceResponse = Schema.Union([
  neverStartedResponse.mapFields((fields) => ({ ...fields, fenced: Schema.Literal(true) })),
  startedResponse.mapFields((fields) => ({ ...fields, threadState: Schema.Literal("sealed") })),
]);
export const ManagedLaunchCapabilitiesResponse = Schema.Struct({
  ...snapshotFields,
  schemaVersion: Schema.Literal(1),
  capabilities: Schema.Array(id),
  restartSuppression: Schema.Literal("grant_backed"),
  claimSigningKey: Schema.NullOr(Schema.Struct({ kid: id, publicKey: ManagedLaunchPublicKey })),
  claimSigningKeyIsolated: Schema.Boolean,
  projects: Schema.Array(
    Schema.Struct({
      projectId: id,
      requireStartGrantForBeads: Schema.Boolean,
      activeKeyIds: Schema.Array(id),
    }),
  ),
  reviewProfiles: Schema.optionalKey(Schema.Array(ManagedLaunchReviewExecutionProfile)),
});
export const ManagedLaunchRotateEpochResponse = Schema.Struct({
  ...snapshotFields,
  previousStoreEpoch: id,
  rotatedAt: ManagedLaunchUtcTimestamp,
});

function serializeString(value: string): string {
  if (!isWellFormed(value)) decodeWellFormedString(value);
  return JSON.stringify(value);
}

export function canonicalizeJcs(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return serializeString(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonicalizeJcs).join(",")}]`;
  if (
    typeof value === "object" &&
    value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .flatMap((key) => {
        const field = record[key];
        return field === undefined ? [] : [`${serializeString(key)}:${canonicalizeJcs(field)}`];
      });
    return `{${entries.join(",")}}`;
  }
  throw new TypeError("JCS requires JSON values and finite numbers.");
}

type ManagedLaunchRoutePolicy = typeof managedLaunchRoutePolicy.Type;

const normalizeRoutePolicy = ({
  preferred,
  allowedProviders,
  maxServiceTier,
  fastMode = false,
  autoPoolThreadClass = "ephemeral",
}: ManagedLaunchRoutePolicy) => ({
  preferred: preferred.map(({ providerInstanceId, model, effort, serviceTier }) => ({
    providerInstanceId,
    model,
    effort,
    serviceTier,
  })),
  allowedProviders,
  maxServiceTier,
  fastMode,
  autoPoolThreadClass,
});

export function canonicalBackgroundPayloadDigestInput(
  request: ManagedLaunchBackgroundCreateRequest,
) {
  return canonicalizeJcs({
    ...request,
    launchPath: "daemon",
    routePolicy: normalizeRoutePolicy(request.routePolicy),
  });
}

export function canonicalDaemonPayloadDigestInput(
  request: ManagedLaunchDaemonDigestRequest,
): string {
  if (!hasValidParent(request)) throw new TypeError("Parent options require parentThreadId.");
  const {
    dispatchRequestId,
    beadId,
    projectId,
    baseSha,
    fetchRemote,
    fetchBranch,
    briefSha256,
    runtimeMode = "full-access",
    interactionMode = "default",
    startDeadline,
    parentThreadId,
    parentEnvironmentId,
    parentTitle,
    notifyParentOnComplete,
    routePolicy,
  } = request;
  return canonicalizeJcs({
    launchPath: "daemon",
    schemaVersion: 1,
    dispatchRequestId,
    beadId,
    projectId,
    launchKind: "implement",
    baseSha,
    fetchRemote,
    fetchBranch,
    briefSha256,
    runtimeMode,
    interactionMode,
    routePolicy: normalizeRoutePolicy(routePolicy),
    startDeadline,
    parentThreadId,
    parentEnvironmentId,
    parentTitle,
    notifyParentOnComplete:
      parentThreadId === undefined ? undefined : (notifyParentOnComplete ?? "never"),
  });
}

export function canonicalReviewPayloadDigestInput(
  request: ManagedLaunchReviewDigestRequest,
): string {
  if (!hasOrderedReviewDeadlines(request)) {
    throw new TypeError("Review startDeadline must not be after verdictDeadline.");
  }
  if (!hasValidParent(request)) throw new TypeError("Parent options require parentThreadId.");
  const {
    dispatchRequestId,
    beadId,
    projectId,
    executionProfile,
    reviewSubject: {
      handoffCommit,
      handoffRev,
      reviewDepth,
      comparisonBaseSha,
      destinationSha,
      prerequisiteShas,
    },
    fetchSourceIds,
    packetDigest,
    briefSha256,
    routePolicy,
    startDeadline,
    verdictDeadline,
    parentThreadId,
    parentEnvironmentId,
    parentTitle,
  } = request;
  return canonicalizeJcs({
    launchPath: "daemon",
    schemaVersion: 1,
    dispatchRequestId,
    beadId,
    projectId,
    launchKind: "review",
    executionProfile,
    reviewSubject: {
      handoffCommit,
      handoffRev,
      reviewDepth,
      comparisonBaseSha,
      destinationSha,
      prerequisiteShas,
    },
    fetchSourceIds,
    packetDigest,
    briefSha256,
    routePolicy: normalizeRoutePolicy(routePolicy),
    startDeadline,
    verdictDeadline,
    parentThreadId,
    parentEnvironmentId,
    parentTitle,
  });
}

function normalizeManualTarget(target: ManagedLaunchManualDigestRequest["target"]) {
  if (target === undefined) return undefined;
  const { providerInstanceId, driverKind, model, environmentId, projectId, options } = target;
  const optionsById = Array.isArray(options)
    ? Object.fromEntries(decodeManualOptionSelections(options).map(({ id, value }) => [id, value]))
    : options;
  const normalized = {
    providerInstanceId,
    driverKind,
    model,
    environmentId,
    projectId,
    options:
      optionsById !== undefined && Object.values(optionsById).some((value) => value !== undefined)
        ? optionsById
        : undefined,
  };
  return Object.values(normalized).some((value) => value !== undefined) ? normalized : undefined;
}

export function canonicalManualPayloadDigestInput(
  request: ManagedLaunchManualDigestRequest,
): string {
  const {
    dispatchRequestId,
    beadId,
    projectId,
    environmentId,
    taskSha256,
    isolation,
    baseRef,
    startFromOrigin = false,
    target,
    runtimeMode,
    interactionMode,
    startDeadline,
  } = request;
  return canonicalizeJcs({
    launchPath: "manual",
    dispatchRequestId,
    beadId,
    projectId,
    environmentId,
    taskSha256,
    isolation,
    baseRef,
    startFromOrigin,
    target: normalizeManualTarget(target),
    runtimeMode,
    interactionMode,
    startDeadline,
  });
}
