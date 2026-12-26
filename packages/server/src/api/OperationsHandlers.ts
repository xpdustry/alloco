import { Api, OperationSteps } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";

import { OperationQueries } from "#ops/OperationQueries.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { Compressions, shownOutput } from "#storage/files/FileCompressions.ts";
import { UnitChanges } from "#units/UnitChanges.ts";

import * as EngineGate from "./EngineGate.ts";
import { asCaller, call, snapshot } from "./HandlerContext.ts";
import { concealed, problems } from "./ProblemMap.ts";

export const DEFAULT_PAGE_LIMIT = 50;

export const layer = HttpApiBuilder.group(
  Api,
  "operations",
  Effect.fn("Operations.handlers")(function* (handlers) {
    const operationRunner = yield* OperationRunner;
    const queries = yield* OperationQueries;
    const compressions = yield* Compressions;
    const gate = yield* EngineGate.make;
    const changes = yield* UnitChanges;

    return handlers
      .handle("listOperations", ({ query }) =>
        call(queries.list, {
          scope: query.scope,
          state: query.state,
          before: query.before,
          limit: query.limit ?? DEFAULT_PAGE_LIMIT,
        }).pipe(
          Effect.map(({ cursor, value }) => ({
            cursor,
            operations: value.items,
            nextBefore: value.nextBefore,
          })),
        ),
      )
      .handle("getOperation", ({ params }) =>
        Effect.zipWith(
          snapshot("operation", queries.get, params.operationId),
          compressions.progressOf(params.operationId),
          (read, progress) =>
            Option.isNone(progress) || read.operation.state !== "running"
              ? read
              : { ...read, operation: { ...read.operation, progress: progress.value } },
        ).pipe(concealed(params.operationId)),
      )
      .handle("readOperationLog", ({ params, query }) =>
        call(queries.log, params.operationId, query.after).pipe(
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
          problems(queries.get(principal, params.operationId)).pipe(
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
              Effect.map(problems(queries.get(principal, recovered.id)), (seen) => seen.value),
            ),
            concealed(params.operationId),
          ),
        ),
      )
      .handle("cancelOperation", ({ params }) =>
        asCaller((principal) =>
          problems(queries.get(principal, params.operationId)).pipe(
            Effect.tap(({ value }) =>
              value.kind === OperationSteps.DEPLOY_KIND
                ? problems(changes.cancelDeploy(principal, value))
                : problems(compressions.stop(principal, value)),
            ),
            Effect.map(({ value }) => value),
            concealed(params.operationId),
          ),
        ),
      );
  }),
);
