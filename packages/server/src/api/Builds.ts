import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { Builds } from "#builds/Builds.ts";

import { asCaller } from "./Callers.ts";
import * as EngineGate from "./EngineGate.ts";
import { referenced } from "./Named.ts";
import { concealed, problems } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "builds",
  Effect.fn("Builds.handlers")(function* (handlers) {
    const builds = yield* Builds;
    const engine = yield* EngineGate.make;

    return handlers
      .handle("listBuilds", ({ params }) =>
        asCaller((principal) =>
          problems(builds.list(principal, params.projectId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, builds: value })),
            concealed(params.projectId),
          ),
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
        asCaller((principal) =>
          problems(builds.get(principal, params.buildId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, build: value })),
            concealed(params.buildId),
          ),
        ),
      )
      .handle("readBuildLog", ({ params, query }) =>
        asCaller((principal) =>
          problems(builds.log(principal, params.buildId, query.after, query.epoch)).pipe(
            concealed(params.buildId),
          ),
        ),
      )
      .handle("cancelBuild", ({ params }) =>
        asCaller((principal) =>
          problems(builds.cancel(principal, params.buildId)).pipe(concealed(params.buildId)),
        ),
      );
  }),
);
