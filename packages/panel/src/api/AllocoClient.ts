import * as Context from "effect/Context";
import { HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";

import { PanelApi } from "./PanelApi.ts";

export class AllocoClient extends Context.Service<
  AllocoClient,
  HttpApiClient.ForApi<typeof PanelApi>
>()("panel/AllocoClient") {
  static readonly layer = Layer.effect(AllocoClient, HttpApiClient.make(PanelApi));
}
