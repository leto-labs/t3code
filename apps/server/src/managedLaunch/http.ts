import { AuthOrchestrationLaunchScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  ManagedLaunchErrorCode,
  ManagedLaunchIdentityAssertionRequest,
  ManagedLaunchResolveRequest,
  managedLaunchErrorHttpStatus,
  canonicalizeJcs,
} from "@t3tools/contracts/managedLaunch";
import { OrchestrationV2DispatchRequestId } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ByteSize from "effect/ByteSize";

import { isLoopbackPeerRequest } from "../auth/utils.ts";
import { EnvironmentAuth, isServerAuthInternalError } from "../auth/EnvironmentAuth.ts";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import { ManagedLaunchService } from "./ManagedLaunchService.ts";

const prefix = "/api/managed-launches";
const maxBodyBytes = 1024 * 1024;
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isErrorCode = Schema.is(ManagedLaunchErrorCode);
const decodeDispatchId = Schema.decodeUnknownOption(OrchestrationV2DispatchRequestId);
const decodeResolve = Schema.decodeUnknownOption(ManagedLaunchResolveRequest, {
  onExcessProperty: "error",
});
const decodeAssertion = Schema.decodeUnknownOption(ManagedLaunchIdentityAssertionRequest, {
  onExcessProperty: "error",
});
const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
const problem = (code: ManagedLaunchErrorCode) =>
  json({ code, message: code.replaceAll("_", " ") }, managedLaunchErrorHttpStatus(code));
const readBody = Effect.fn("ManagedLaunchHttp.readBody")(function* (optional = false) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? 0) > maxBodyBytes) return Option.none();
  const text = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBodyBytes)),
    Effect.option,
  );
  if (Option.isNone(text)) return Option.none();
  if (optional && text.value.length === 0) return Option.some({});
  const parsed = parseJson(text.value);
  if (Option.isNone(parsed)) return parsed;
  return yield* Effect.try({
    try: () => {
      canonicalizeJcs(parsed.value);
      return parsed;
    },
    catch: () => "invalid_request" as const,
  }).pipe(Effect.orElseSucceed(Option.none));
});

const parseDispatchId = (url: string) => {
  try {
    const path = new URL(url, "http://localhost").pathname;
    return decodeDispatchId(
      decodeURIComponent(path.slice(prefix.length + 1).split("/", 1)[0] ?? ""),
    );
  } catch {
    return Option.none();
  }
};
const dispatchId = Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
  parseDispatchId(request.url),
);

const internalError = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause);
  const errorTag =
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : error instanceof Error
        ? error.name
        : "UnknownError";
  yield* Effect.logError("Managed launch request failed unexpectedly.").pipe(
    Effect.annotateLogs({ code: "internal_error", subsystem: "managed_launch", errorTag }),
  );
  const snapshot = yield* (yield* ManagedLaunchService).snapshot().pipe(Effect.option);
  return json(
    {
      code: "internal_error",
      result: "unknown",
      message: "Internal server error",
      storeEpoch: Option.isSome(snapshot) ? snapshot.value.storeEpoch : null,
      maxEventSequence: Option.isSome(snapshot) ? snapshot.value.maxEventSequence : null,
    },
    500,
  );
});

const operator = Effect.fn("ManagedLaunchHttp.operator")(function* <A, E, R>(
  scope: typeof AuthOrchestrationLaunchScope | typeof AuthOrchestrationReadScope,
  handle: Effect.Effect<A, E, R>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!/^Bearer \S+$/i.test(request.headers.authorization ?? "")) {
    return json({ code: "unauthorized" }, 401);
  }
  const auth = yield* EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.result);
  if (session._tag === "Failure") {
    if (isServerAuthInternalError(session.failure))
      return yield* internalError(Cause.fail(session.failure));
    return json({ code: "unauthorized" }, 401);
  }
  if (!session.success.scopes.includes(scope)) return problem("insufficient_scope");
  return yield* handle;
}, Effect.catchCause(internalError));

const reply = (result: Record<string, unknown>, success = 200) =>
  json(result, isErrorCode(result.code) ? managedLaunchErrorHttpStatus(result.code) : success);

export const layer = HttpRouter.addAll([
  HttpRouter.route(
    "POST",
    prefix,
    operator(
      AuthOrchestrationLaunchScope,
      Effect.gen(function* () {
        const body = yield* readBody();
        if (Option.isNone(body)) return problem("invalid_request");
        if (
          typeof body.value === "object" &&
          body.value !== null &&
          "launchKind" in body.value &&
          body.value.launchKind === "background" &&
          !isLoopbackPeerRequest(yield* HttpServerRequest.HttpServerRequest)
        )
          return problem("insufficient_scope");
        const result = yield* (yield* ManagedLaunchService).create(body.value);
        const { created, ...response } = { created: false, ...result };
        return reply(response, created ? 201 : 200);
      }),
    ),
  ),
  HttpRouter.route(
    "GET",
    `${prefix}/capabilities`,
    operator(
      AuthOrchestrationReadScope,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return json(
          yield* (yield* ManagedLaunchService).capabilities(isLoopbackPeerRequest(request)),
        );
      }),
    ),
  ),
  HttpRouter.route(
    "POST",
    `${prefix}/resolve`,
    operator(
      AuthOrchestrationReadScope,
      Effect.gen(function* () {
        const body = yield* readBody();
        if (Option.isNone(body)) return problem("invalid_request");
        const input = decodeResolve(body.value);
        if (Option.isNone(input)) return problem("invalid_request");
        return reply(yield* (yield* ManagedLaunchService).resolve(input.value));
      }),
    ),
  ),
  HttpRouter.route(
    "POST",
    `${prefix}/rotate-epoch`,
    operator(
      AuthOrchestrationLaunchScope,
      Effect.gen(function* () {
        return json(yield* (yield* ManagedLaunchService).rotate());
      }),
    ),
  ),
  HttpRouter.route(
    "POST",
    `${prefix}/identity-assertion`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
      if (token === undefined) return json({ code: "unauthorized" }, 401);
      const scope = yield* (yield* McpSessionRegistry).resolveIdentityAssertion(token);
      if (scope === undefined) return json({ code: "unauthorized" }, 401);
      const body = yield* readBody(true);
      if (Option.isNone(body)) return problem("invalid_request");
      const input = decodeAssertion(body.value);
      if (Option.isNone(input)) return problem("invalid_request");
      const result = yield* (yield* ManagedLaunchService).identity(
        scope.thread.threadId,
        input.value.challenge,
      );
      return result.status === 200
        ? json(result.assertion)
        : result.status === 409
          ? problem("delegation_sealed")
          : json({ code: "identity_unavailable" }, result.status);
    }).pipe(Effect.catchCause(internalError)),
  ),
  HttpRouter.route(
    "GET",
    `${prefix}/:dispatchRequestId`,
    operator(
      AuthOrchestrationReadScope,
      Effect.gen(function* () {
        const id = yield* dispatchId;
        if (Option.isNone(id)) return problem("invalid_request");
        return json(yield* (yield* ManagedLaunchService).read(id.value));
      }),
    ),
  ),
  HttpRouter.route(
    "POST",
    `${prefix}/:dispatchRequestId/fence`,
    operator(
      AuthOrchestrationLaunchScope,
      Effect.gen(function* () {
        const id = yield* dispatchId;
        if (Option.isNone(id)) return problem("invalid_request");
        return reply(yield* (yield* ManagedLaunchService).fence(id.value));
      }),
    ),
  ),
]);
