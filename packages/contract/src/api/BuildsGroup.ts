import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Builds from "../Builds.ts";
import { EngineOffline } from "../Errors.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { ProjectParams, Query, acceptedWith, get, post } from "./Endpoints.ts";

const BuildParams = { buildId: Ids.BuildId };

export class BuildsGroup extends HttpApiGroup.make("builds")
  .add(
    get("listBuilds", "/projects/:projectId/builds", {
      params: ProjectParams,
      query: {
        before: Schema.optional(Ids.BuildId),
        limit: Schema.optional(Query.pageLimit),
        deployable: Schema.optional(
          Query.flag.annotate({
            description: "If `true`, only succeeded builds whose image is still on the node.",
          }),
        ),
      },
      success: Builds.BuildList,
    }),
    post("createBuild", "/projects/:projectId/builds", {
      params: ProjectParams,
      payload: Builds.BuildCreate,
      success: acceptedWith(Builds.BuildAccepted),
      error: EngineOffline,
    }),
    get("getBuild", "/builds/:buildId", { params: BuildParams, success: Builds.BuildSnapshot }),
    get("readBuildLog", "/builds/:buildId/log", {
      params: BuildParams,
      query: { after: Schema.optional(Query.seq), epoch: Schema.optional(Builds.BuildLogEpoch) },
      success: Builds.BuildLog,
    }),
    post("cancelBuild", "/builds/:buildId/cancel", { params: BuildParams, success: Builds.Build }),
  )
  .middleware(Authentication) {}
