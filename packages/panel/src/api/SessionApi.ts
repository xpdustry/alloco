import { Authentication, SessionEndpoints } from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient, HttpApiGroup } from "effect/http-api";
import * as Layer from "effect/Layer";

import { panelApi } from "./apiBundle.ts";

const AuthGroup = HttpApiGroup.make("auth")
  .add(SessionEndpoints.logout, SessionEndpoints.me)
  .middleware(Authentication)
  .add(SessionEndpoints.login);

/** Every endpoint the panel calls before it knows who is signed in. */
export class SessionApi extends panelApi(HttpApi.make("alloco").add(AuthGroup)) {}

export class SessionClient extends Context.Service<
  SessionClient,
  HttpApiClient.ForApi<typeof SessionApi>
>()("panel/SessionClient") {
  static readonly layer = Layer.effect(SessionClient, HttpApiClient.make(SessionApi));
}
