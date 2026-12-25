import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Builds from "../Builds.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { acceptedWith, EngineRefusals, ProjectParams, Query, SharedRefusals } from "./Endpoints.ts";

const BuildParams = { buildId: Ids.BuildId };

export class BuildsGroup extends HttpApiGroup.make("builds")
  .add(
    HttpApiEndpoint.get("listBuilds", "/projects/:projectId/builds", {
      params: ProjectParams,
      query: {
        before: Schema.optional(Ids.BuildId),
        limit: Schema.optional(Query.pageLimit),
        deployable: Schema.optional(
          Query.flag.annotate({
            description:
              "When `true`, returns only succeeded builds whose image is still available on the node.",
          }),
        ),
      },
      success: Builds.BuildList,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("createBuild", "/projects/:projectId/builds", {
      params: ProjectParams,
      payload: Builds.BuildCreate,
      success: acceptedWith(Builds.BuildAccepted),
      error: EngineRefusals,
    }),
    HttpApiEndpoint.get("getBuild", "/builds/:buildId", {
      params: BuildParams,
      success: Builds.BuildSnapshot,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.get("readBuildLog", "/builds/:buildId/log", {
      params: BuildParams,
      query: { after: Schema.optional(Query.seq), epoch: Schema.optional(Builds.BuildLogEpoch) },
      success: Builds.BuildLog,
      error: SharedRefusals,
    }),
    HttpApiEndpoint.post("cancelBuild", "/builds/:buildId/cancel", {
      params: BuildParams,
      success: Builds.Build,
      error: SharedRefusals,
    }),
  )
  .middleware(Authentication) {}
