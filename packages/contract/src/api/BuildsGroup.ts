/**
 * Endpoint group for Git image builds, build logs, and cancellation. All request bodies and
 * queries are strict so unsupported fields (such as build arguments or secrets) are rejected
 * rather than silently dropped.
 */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as Builds from "../Builds.ts";
import * as Ids from "../Ids.ts";
import { Authentication } from "./Authentication.ts";
import { acceptedWith, EngineRefusals, ProjectParams, Query, Refusals } from "./Endpoints.ts";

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
              "`true` lists only builds a server can run: succeeded, their image still on the node.",
          }),
        ),
      },
      success: Builds.BuildList,
      error: Refusals,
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
      error: Refusals,
    }),
    HttpApiEndpoint.get("readBuildLog", "/builds/:buildId/log", {
      params: BuildParams,
      query: { after: Schema.optional(Query.seq), epoch: Schema.optional(Builds.BuildLogEpoch) },
      success: Builds.BuildLog,
      error: Refusals,
    }),
    HttpApiEndpoint.post("cancelBuild", "/builds/:buildId/cancel", {
      params: BuildParams,
      success: Builds.Build,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
