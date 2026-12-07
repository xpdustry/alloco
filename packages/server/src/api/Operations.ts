import { Api, type Errors } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { OperationQueries } from "#ops/OperationQueries.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";

import { asCaller, approved } from "./Callers.ts";
import { concealed, problems, settled } from "./ProblemMap.ts";

const isPending = <A extends object>(
  answer: A | Errors.ApprovalPending,
): answer is Errors.ApprovalPending => "status" in answer;

export const DEFAULT_PAGE_LIMIT = 50;

export const layer = HttpApiBuilder.group(
  Api,
  "operations",
  Effect.fn("Operations.handlers")(function* (handlers) {
    const operationRunner = yield* OperationRunner;
    const queries = yield* OperationQueries;

    return handlers
      .handle("listOperations", ({ query }) =>
        asCaller((principal) =>
          problems(
            queries.list(principal, {
              scope: query.scope,
              state: query.state,
              before: query.before,
              limit: query.limit ?? DEFAULT_PAGE_LIMIT,
            }),
          ).pipe(
            Effect.map(({ cursor, value }) => ({
              cursor,
              operations: value.items,
              nextBefore: value.nextBefore,
            })),
          ),
        ),
      )
      .handle("getOperation", ({ params }) =>
        asCaller((principal) =>
          problems(queries.get(principal, params.operationId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, operation: value })),
            concealed(params.operationId),
          ),
        ),
      )
      .handle("readOperationLog", ({ params, query }) =>
        asCaller((principal) =>
          problems(queries.log(principal, params.operationId, query.after)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, ...value })),
            concealed(params.operationId),
          ),
        ),
      )
      .handle("recoverOperation", ({ headers, params, payload }) =>
        // Check visibility first so an invisible operation returns 404 rather than leaking required permissions.
        asCaller((principal) =>
          problems(queries.get(principal, params.operationId)).pipe(
            Effect.andThen(
              settled(
                operationRunner.recover(
                  principal,
                  params.operationId,
                  payload.decision,
                  approved(headers),
                ),
              ),
            ),
            Effect.filterOrElse(isPending, (recovered) =>
              Effect.map(problems(queries.get(principal, recovered.id)), (seen) => seen.value),
            ),
            concealed(params.operationId),
          ),
        ),
      );
  }),
);
