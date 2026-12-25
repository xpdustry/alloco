import {
  Authentication,
  ConsoleGroup,
  RuntimeGroup,
  SharedEndpoints,
  Undeclared,
} from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient, HttpApiGroup, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";

const CatalogGroup = HttpApiGroup.make("catalog")
  .add(SharedEndpoints.updateUnit, SharedEndpoints.deleteUnit)
  .middleware(Authentication);

export class ServerApi extends HttpApi.make("alloco")
  .add(RuntimeGroup)
  .add(ConsoleGroup)
  .add(CatalogGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class ServerClient extends Context.Service<
  ServerClient,
  HttpApiClient.ForApi<typeof ServerApi>
>()("panel/ServerClient") {
  static readonly layer = Layer.effect(ServerClient, HttpApiClient.make(ServerApi));
}
