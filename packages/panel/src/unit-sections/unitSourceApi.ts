import { Sources } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { ServerApi, ServerClient } from "../api/ServerApi.ts";
import { live, tracked } from "../api/tracked.ts";
import { unitEntries, UnitRef } from "./unitSectionsApi.ts";

const runtime = { api: ServerApi, client: ServerClient, group: "runtime" } as const;

export class GetUnitSource extends UiHttpApi.QueryService<GetUnitSource>()("panel/GetUnitSource", {
  ...runtime,
  endpoint: "getUnitSource",
  ...live,
}) {
  static readonly layerLive = tracked(GetUnitSource, {
    shape: "one",
    exact: true,
    topics: ["unit", "operation", "build"],
    ids: ({ source: { deploy } }, { params }) => [
      params.unitId,
      ...(deploy === null
        ? []
        : [deploy.operationId, ...(deploy.buildId === null ? [] : [deploy.buildId])]),
    ],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetUnitSource.layer));
}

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

export const UnitSourceLive = Layer.mergeAll(GetUnitSource.layerLive, DeployUnit.layerLasting).pipe(
  Layer.provide(ServerClient.layer),
);
