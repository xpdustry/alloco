import { BuildsGroup, Runtime, Undeclared } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, UiHttpApi } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { live, tracked } from "../api/tracked.ts";
import {
  CodedProblem,
  codedProblemOf,
  unitEntries,
  UnitRef,
  UnitSectionsClient,
} from "./unitSectionsApi.ts";

class UnitBuildsApi extends HttpApi.make("alloco")
  .add(BuildsGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

class UnitBuildsClient extends Context.Service<
  UnitBuildsClient,
  HttpApiClient.ForApi<typeof UnitBuildsApi>
>()("panel/UnitBuildsClient") {
  static readonly layer = Layer.effect(UnitBuildsClient, HttpApiClient.make(UnitBuildsApi));
}

const builds = { api: UnitBuildsApi, client: UnitBuildsClient, group: "builds" } as const;

export class GetUnitBuild extends UiHttpApi.QueryService<GetUnitBuild>()("panel/GetUnitBuild", {
  ...builds,
  endpoint: "getBuild",
  ...live,
}) {
  static readonly layerLive = tracked(GetUnitBuild, {
    shape: "one",
    topics: ["build"],
    ids: (_, { params }) => [params.buildId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetUnitBuild.layer));
}

export class RedeployUnit extends Command.Service<RedeployUnit>()("panel/RedeployUnit", {
  args: { ...UnitRef, force: Schema.Boolean },
  success: Runtime.RedeployResult,
  error: CodedProblem,
  invalidates: unitEntries,
}) {
  static readonly layer = RedeployUnit.toLayer(
    Effect.gen(function* () {
      const { runtime } = yield* UnitSectionsClient;
      return ({ unitId, force }) =>
        runtime
          .redeployUnit({ params: { unitId }, payload: { force } })
          .pipe(Effect.mapError(codedProblemOf));
    }),
  );
  static readonly layerLasting = lasting(RedeployUnit, ({ name }) => ({
    done: `Alloco checked the image of ${name}`,
    refused: `Could not redeploy ${name}`,
  })).pipe(Layer.provide(RedeployUnit.layer));
}

export const UnitDeployApiLive = Layer.mergeAll(
  GetUnitBuild.layerLive,
  RedeployUnit.layerLasting,
).pipe(Layer.provide(UnitBuildsClient.layer));
