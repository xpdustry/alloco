import { Sources } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { UiHttpApi } from "effect/ui";

import { followsUnit } from "../api/follows.ts";
import { lasting } from "../api/Mutations.ts";
import { ServerApi, ServerClient } from "../api/ServerApi.ts";
import { unitEntries, UnitRef } from "./unitSectionsApi.ts";

const runtime = { api: ServerApi, client: ServerClient, group: "runtime" } as const;

export class GetUnitSource extends UiHttpApi.QueryService<GetUnitSource>()("panel/GetUnitSource", {
  ...runtime,
  endpoint: "getUnitSource",
  ...followsUnit("unit", "operation", "build"),
}) {}

export class DeployUnit extends UiHttpApi.CommandService<DeployUnit>()("panel/DeployUnit", {
  ...runtime,
  endpoint: "deployUnit",
  args: { ...UnitRef, request: Schema.Redacted(Schema.toType(Sources.DeployRequest)) },
  request: ({ unitId, request }) => ({ params: { unitId }, payload: Redacted.value(request) }),
  invalidates: ({ unitId, projectId }) => [
    GetUnitSource.entry({ params: { unitId } }),
    ...unitEntries({ unitId, projectId }),
  ],
}) {
  static readonly layerLasting = lasting(DeployUnit, ({ name }) => ({
    refused: `Could not deploy ${name}`,
    receipt: "deploy",
  })).pipe(Layer.provide(DeployUnit.layer));
}

export const UnitSourceLive = Layer.mergeAll(GetUnitSource.layer, DeployUnit.layerLasting).pipe(
  Layer.provide(ServerClient.layer),
);
