import { Authentication, ConsoleGroup, RuntimeGroup, SharedEndpoints } from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient, HttpApiGroup } from "effect/http-api";
import * as Layer from "effect/Layer";

import { panelApi } from "./apiBundle.ts";

const CatalogGroup = HttpApiGroup.make("catalog")
  .add(SharedEndpoints.updateUnit, SharedEndpoints.deleteUnit)
  .middleware(Authentication);

export class ServerApi extends panelApi(
  HttpApi.make("alloco").add(RuntimeGroup).add(ConsoleGroup).add(CatalogGroup),
) {}

export class ServerClient extends Context.Service<
  ServerClient,
  HttpApiClient.ForApi<typeof ServerApi>
>()("panel/ServerClient") {
  static readonly layer = Layer.effect(ServerClient, HttpApiClient.make(ServerApi));
}
