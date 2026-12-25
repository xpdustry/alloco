import { Authentication, SessionEndpoints, Undeclared } from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient, HttpApiGroup, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";

const AuthGroup = HttpApiGroup.make("auth")
  .add(SessionEndpoints.logout, SessionEndpoints.me)
  .middleware(Authentication)
  .add(SessionEndpoints.login);

/** Every endpoint the panel calls before it knows who is signed in. */
export class SessionApi extends HttpApi.make("alloco")
  .add(AuthGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class SessionClient extends Context.Service<
  SessionClient,
  HttpApiClient.ForApi<typeof SessionApi>
>()("panel/SessionClient") {
  static readonly layer = Layer.effect(SessionClient, HttpApiClient.make(SessionApi));
}
