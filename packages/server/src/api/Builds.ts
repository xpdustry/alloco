import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Builds } from "#builds/Builds.ts";

import { asCaller, call, snapshot } from "./Callers.ts";
import * as EngineGate from "./EngineGate.ts";
import { referenced } from "./Named.ts";
import { DEFAULT_PAGE_LIMIT } from "./Operations.ts";
import { concealed } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "builds",
  Effect.fn("Builds.handlers")(function* (handlers) {
    const builds = yield* Builds;
    const engine = yield* EngineGate.make;

    return handlers
      .handle("listBuilds", ({ params, query }) =>
        call(builds.list, params.projectId, {
          before: query.before,
          limit: query.limit ?? DEFAULT_PAGE_LIMIT,
          deployable: query.deployable,
        }).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, ...value })),
          concealed(params.projectId),
        ),
      )
      .handle("createBuild", ({ params, payload }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "build.create", targets: { project: params.projectId } }],
              builds.create(principal, params.projectId, payload),
              referenced("builds.createBuild", { body: payload }),
            )
            .pipe(concealed(params.projectId)),
        ),
      )
      .handle("getBuild", ({ params }) =>
        snapshot("build", builds.get, params.buildId).pipe(concealed(params.buildId)),
      )
      .handle("readBuildLog", ({ params, query }) =>
        call(builds.log, params.buildId, query.after, query.epoch).pipe(concealed(params.buildId)),
      )
      .handle("cancelBuild", ({ params }) =>
        call(builds.cancel, params.buildId).pipe(concealed(params.buildId)),
      );
  }),
);
