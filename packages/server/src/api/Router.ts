import { Api, Authentication, CurrentPrincipal, Errors, type Principal } from "@alloco/contract";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import {
  FindMyWay,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  type HttpServerResponse,
} from "effect/http";
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import type { Unauthenticated } from "#access/AccessErrors.ts";
import { Authenticator } from "#access/Authenticator.ts";
import { DEFAULT_READ_BYTES } from "#storage/files/PathAccess.ts";
import { UPLOAD_CHUNK_BYTES } from "#storage/files/UploadChunks.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";
import * as ConsoleHistory from "#units/ConsoleHistory.ts";
import * as UnitExec from "#units/UnitExec.ts";

import * as AccessHandlers from "./AccessHandlers.ts";
import * as AlertsHandlers from "./AlertsHandlers.ts";
import * as AuthHandlers from "./AuthHandlers.ts";
import * as BackupsHandlers from "./BackupsHandlers.ts";
import * as BuildsHandlers from "./BuildsHandlers.ts";
import * as CatalogHandlers from "./CatalogHandlers.ts";
import * as ConsoleHandlers from "./ConsoleHandlers.ts";
import * as ConsoleStream from "./ConsoleStream.ts";
import * as EventsStream from "./EventsStream.ts";
import * as FilesHandlers from "./FilesHandlers.ts";
import * as ForwardStream from "./ForwardStream.ts";
import * as GatewayHandlers from "./GatewayHandlers.ts";
import * as HealthHandlers from "./HealthHandlers.ts";
import * as HistoryHandlers from "./HistoryHandlers.ts";
import * as Security from "./HttpSecurity.ts";
import * as OperationsHandlers from "./OperationsHandlers.ts";
import * as PanelAssets from "./PanelAssets.ts";
import * as RuntimeHandlers from "./RuntimeHandlers.ts";
import * as StorageHandlers from "./StorageHandlers.ts";
import * as SystemHandlers from "./SystemHandlers.ts";
import * as Undeclared from "./UndeclaredFields.ts";

/** Cap for JSON POST/PATCH bodies; the largest payload is an escaped 4 MiB managed file. */
const JSON_LIMIT = ByteSize.mebibytes(32);

/**
 * Cap for all PUT routes (raw file writes, upload chunks, settings, and key patches).
 * Keyed by HTTP method instead of URL patterns so alternate path forms cannot bypass the limit.
 */
const PUT_LIMIT = ByteSize.bytes(Math.min(DEFAULT_READ_BYTES, UPLOAD_CHUNK_BYTES));

/**
 * Enforces streaming request body limits via `HttpIncomingMessage.MaxBodySize`, returning 413
 * immediately for both `Content-Length` and chunked bodies before buffering.
 */
const bodyLimitsLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      Effect.provideService(
        httpEffect,
        HttpIncomingMessage.MaxBodySize,
        request.method === "PUT" ? PUT_LIMIT : JSON_LIMIT,
      ),
    ),
  { global: true },
);

const refused = Effect.fail(Errors.Unauthenticated.make({}));

/** Treats store failures as defects instead of 401 so clients are not prompted to sign in again. */
const admitted = <E, R>(
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  check: Effect.Effect<Principal, Unauthenticated | StoreFailure>,
) =>
  Effect.provideServiceEffect(
    httpEffect,
    CurrentPrincipal,
    check.pipe(
      Effect.catchTags({
        Unauthenticated: () => refused,
        StoreError: Effect.die,
        StoreBusy: Effect.die,
        StoreFull: Effect.die,
      }),
    ),
  );

const authenticationLayer = Layer.effect(
  Authentication,
  Effect.gen(function* () {
    const authenticator = yield* Authenticator;
    return Authentication.of({
      bearer: (httpEffect, { credential }) =>
        Redacted.value(credential) === ""
          ? refused
          : admitted(httpEffect, authenticator.authenticateBearer(credential)),
      cookie: (httpEffect, { credential }) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          Redacted.value(credential) === "" || Security.judgedByAuthorization(request)
            ? refused
            : admitted(httpEffect, authenticator.authenticateCookie(credential)),
        ),
    });
  }),
);

/**
 * How every server serves the router. One spelling per path: `/V1/units`, `//v1/mcp` or
 * `/v1/mcp/` would otherwise reach a route that `Security`'s path rules (no-store, the MCP
 * exemptions) did not recognise. No Effect request logger: it logs full URLs, invite codes
 * included; `Security` logs `http.request` instead.
 */
export const SERVE = { disableLogger: true, routerConfig: FindMyWay.strictConfig } as const;

export const layer = (options: Security.Options, panel?: PanelAssets.Options) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }),
    EventsStream.layer,
    ConsoleStream.layer,
    ForwardStream.layer,
    panel === undefined ? Layer.empty : PanelAssets.layer(panel),
    Security.layer(options),
    bodyLimitsLayer,
  ).pipe(
    Layer.provide([
      HealthHandlers.layer,
      AuthHandlers.layer({ secureCookies: Security.secureCookies(options) }),
      AccessHandlers.layer,
      CatalogHandlers.layer,
      StorageHandlers.layer,
      RuntimeHandlers.layer,
      OperationsHandlers.layer,
      HistoryHandlers.layer,
      AlertsHandlers.layer,
      ConsoleHandlers.layer,
      GatewayHandlers.layer,
      FilesHandlers.layer,
      BackupsHandlers.layer,
      BuildsHandlers.layer,
      SystemHandlers.layer,
    ]),
    Layer.provide([UnitExec.layer, ConsoleHistory.layer]),
    Layer.provide([authenticationLayer, Undeclared.layer]),
    Layer.provide(HttpApiMiddleware.layerProblemDetails({ includeDetails: true })),
  );
