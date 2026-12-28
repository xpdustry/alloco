import { Api, OperationSteps } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";

import * as OperationQueries from "#ops/OperationQueries.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { FileCompressions, shownOutput } from "#storage/files/FileCompressions.ts";
import { UnitChanges } from "#units/UnitChanges.ts";

import * as EngineGate from "./EngineGate.ts";
import * as HandlerContext from "./HandlerContext.ts";
import { asCaller } from "./HandlerContext.ts";
import { concealed, problems } from "./ProblemMap.ts";

export const DEFAULT_PAGE_LIMIT = 50;

export const layer = HttpApiBuilder.group(
  Api,
  "operations",
  Effect.fn("Operations.handlers")(function* (handlers) {
    const operationRunner = yield* OperationRunner;
    const compressions = yield* FileCompressions;
    const gate = yield* EngineGate.make;
    const changes = yield* UnitChanges;
    const { call, page, snapshot, provide } = yield* HandlerContext.make;

    return handlers
      .handle("listOperations", ({ query }) =>
        page("operations", OperationQueries.list, {
          scope: query.scope,
          state: query.state,
          before: query.before,
          limit: query.limit ?? DEFAULT_PAGE_LIMIT,
        }),
      )
      .handle("getOperation", ({ params }) =>
        Effect.zipWith(
          snapshot("operation", OperationQueries.get, params.operationId),
          compressions.progressOf(params.operationId),
          (read, progress) =>
            Option.isNone(progress) || read.operation.state !== "running"
              ? read
              : { ...read, operation: { ...read.operation, progress: progress.value } },
        ).pipe(concealed(params.operationId)),
      )
      .handle("readOperationLog", ({ params, query }) =>
        call(OperationQueries.log, params.operationId, query.after).pipe(
          Effect.map(({ cursor, value }) => ({
            cursor,
            ...value,
            entries: Arr.map(value.entries, (entry) => ({
              ...entry,
              output: shownOutput(entry.output),
            })),
          })),
          concealed(params.operationId),
        ),
      )
      .handle("recoverOperation", ({ params, payload }) =>
        // Check visibility first so an invisible operation returns 404 rather than leaking required permissions.
        asCaller((principal) =>
          provide(
            problems(OperationQueries.get(principal, params.operationId)).pipe(
              Effect.andThen(
                problems(
                  operationRunner.recover(
                    principal,
                    params.operationId,
                    payload.decision,
                    payload.decision === "retry" ? gate.ready : Effect.void,
                  ),
                ),
              ),
              Effect.flatMap((recovered) =>
                Effect.map(
                  problems(OperationQueries.get(principal, recovered.id)),
                  (seen) => seen.value,
                ),
              ),
              concealed(params.operationId),
            ),
          ),
        ),
      )
      .handle("cancelOperation", ({ params }) =>
        asCaller((principal) =>
          provide(
            problems(OperationQueries.get(principal, params.operationId)).pipe(
              Effect.tap(({ value }) =>
                value.kind === OperationSteps.DEPLOY_KIND
                  ? problems(changes.cancelDeploy(principal, value))
                  : problems(compressions.stop(principal, value)),
              ),
              Effect.map(({ value }) => value),
              concealed(params.operationId),
            ),
          ),
        ),
      );
  }),
);
