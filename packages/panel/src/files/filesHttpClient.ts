import {
  AccessGroup,
  FilesGroup,
  OperationsGroup,
  StorageGroup,
  Undeclared,
} from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";

export class FilesApi extends HttpApi.make("alloco")
  .add(FilesGroup)
  .add(OperationsGroup)
  .add(StorageGroup)
  .add(AccessGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class FilesClient extends Context.Service<
  FilesClient,
  HttpApiClient.ForApi<typeof FilesApi>
>()("panel/FilesClient") {
  static readonly layer = Layer.effect(FilesClient, HttpApiClient.make(FilesApi));
}
