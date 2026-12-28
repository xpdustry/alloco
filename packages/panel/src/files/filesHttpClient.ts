import { AccessGroup, FilesGroup, OperationsGroup, StorageGroup } from "@alloco/contract";
import * as Context from "effect/Context";
import { HttpApi, HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";

import { panelApi } from "../api/apiBundle.ts";

export class FilesApi extends panelApi(
  HttpApi.make("alloco").add(FilesGroup).add(OperationsGroup).add(StorageGroup).add(AccessGroup),
) {}

export class FilesClient extends Context.Service<
  FilesClient,
  HttpApiClient.ForApi<typeof FilesApi>
>()("panel/FilesClient") {
  static readonly layer = Layer.effect(FilesClient, HttpApiClient.make(FilesApi));
}
