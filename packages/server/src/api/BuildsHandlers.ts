import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Builds } from "#builds/Builds.ts";

import { as, by, DEFAULT_PAGE_LIMIT, engineGate, flat } from "./HandlerContext.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "builds",
  Effect.fn("Builds.handlers")(function* (handlers) {
    const builds = yield* Builds;
    const engine = yield* engineGate;

    return handlers.handleAll({
      listBuilds: by((who, { params, query: { limit = DEFAULT_PAGE_LIMIT, ...query } }) =>
        flat(builds.list(who, params.projectId, { ...query, limit })),
      ),
      createBuild: by((who, { params: { projectId: project }, payload }) =>
        Effect.andThen(
          engine.admits(who, [{ action: "build.create", targets: { project } }]),
          builds.create(who, project, payload),
        ),
      ),
      getBuild: by((who, { params }) => builds.get(who, params.buildId).pipe(as("build"))),
      readBuildLog: by((who, { params, query }) =>
        builds.log(who, params.buildId, query.after, query.epoch),
      ),
      cancelBuild: by((who, { params }) => builds.cancel(who, params.buildId)),
    });
  }),
);
