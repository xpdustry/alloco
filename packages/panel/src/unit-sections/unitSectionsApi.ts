import {
  AccessGroup,
  Catalog,
  CatalogGroup,
  Ids,
  OperationsGroup,
  RuntimeGroup,
  Undeclared,
} from "@alloco/contract";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

import { lasting } from "../api/Mutations.ts";
import { GetUnit, ListUnits } from "../api/queries.ts";
import { CheckAccess, GetProject, ListShares } from "../api/sharedQueries.ts";
import { Problem, problemOf, sentenceOf } from "../ui/problem.ts";

class UnitSectionsApi extends HttpApi.make("alloco")
  .add(CatalogGroup)
  .add(AccessGroup)
  .add(RuntimeGroup)
  .add(OperationsGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class UnitSectionsClient extends Context.Service<
  UnitSectionsClient,
  HttpApiClient.ForApi<typeof UnitSectionsApi>
>()("panel/UnitSectionsClient") {
  static readonly layer = Layer.effect(UnitSectionsClient, HttpApiClient.make(UnitSectionsApi));
}

export const unitSectionsContract = { api: UnitSectionsApi, client: UnitSectionsClient } as const;

export const CodedProblem = Schema.Struct({
  ...Problem.fields,
  code: Schema.NullOr(Schema.String),
});
export type CodedProblem = typeof CodedProblem.Type;

const decodeCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

export const codedProblemOf = (error: unknown): CodedProblem => ({
  ...problemOf(error),
  code: Option.match(decodeCode(error), { onNone: () => null, onSome: ({ code }) => code }),
});

export const isStale = ({ code }: CodedProblem) => code === "stale_revision";

const isPassing = (error: unknown) => {
  const { status } = problemOf(error);
  return status === null || (status >= 502 && status <= 504);
};

const POLL = Duration.millis(250);
const PATIENCE = Duration.minutes(1);

const followOperation = Effect.fn("followOperation")(function* (operationId: Ids.OperationId) {
  const { operations } = yield* UnitSectionsClient;
  const { operation } = yield* operations.getOperation({ params: { operationId } }).pipe(
    Effect.retry({
      while: isPassing,
      schedule: Schedule.exponential(POLL).pipe(Schedule.upTo({ duration: PATIENCE })),
    }),
    Effect.repeat({
      until: ({ operation: { finishedAt, state } }) =>
        finishedAt !== null || state === "needs_attention",
      schedule: Schedule.spaced(POLL),
    }),
    Effect.mapError(codedProblemOf),
  );
  if (operation.state === "done") return;
  return yield* Effect.fail(
    operation.problem === null
      ? {
          title: operation.error ?? `The operation ended ${operation.state.replaceAll("_", " ")}.`,
          detail: null,
          requestId: null,
          status: null,
          code: null,
        }
      : codedProblemOf(operation.problem),
  );
});

export const UnitRef = {
  unitId: Ids.UnitId,
  projectId: Ids.ProjectId,
  name: Schema.String,
};

export const unitEntries = ({
  unitId,
  projectId,
}: {
  readonly unitId: Ids.UnitId;
  readonly projectId: Ids.ProjectId;
}) => [GetUnit.entry({ params: { unitId } }), ListUnits.entry({ params: { projectId } })];

const UnitPatch = Schema.Struct({
  limits: Catalog.UnitUpdate.fields.limits,
  process: Catalog.UnitUpdate.fields.process,
  startsAfter: Catalog.UnitUpdate.fields.startsAfter,
  mounts: Catalog.UnitUpdate.fields.mounts,
  recipeRevisionId: Catalog.UnitUpdate.fields.recipeRevisionId,
  mods: Catalog.UnitUpdate.fields.mods,
  values: Schema.Record(Schema.String, Schema.Redacted(Schema.String)).pipe(Schema.optionalKey),
});
export type UnitPatch = typeof UnitPatch.Type;

export const SaveStep = Schema.Literals(["save", "restart"]);
export type SaveStep = typeof SaveStep.Type;

const RESTART_FAILED = "restart_failed";

export const isSaved = ({ code }: CodedProblem) => code === RESTART_FAILED;

export class SaveUnit extends Command.Service<SaveUnit>()("panel/SaveUnit", {
  args: {
    ...UnitRef,
    revision: Catalog.Unit.fields.revision,
    patch: UnitPatch,
    step: SaveStep,
  },
  success: Schema.Void,
  error: CodedProblem,
  invalidates: unitEntries,
}) {
  static readonly layer = SaveUnit.toLayer(
    Effect.gen(function* () {
      const client = yield* UnitSectionsClient;
      const { catalog, runtime } = client;
      return Effect.fnUntraced(
        function* ({ unitId, revision, patch, step }) {
          const { values, ...rest } = patch;
          const payload = {
            ...rest,
            revision,
            ...(values === undefined
              ? {}
              : { values: Record.map(values, (value) => Redacted.value(value)) }),
          };
          const { operationId } = yield* catalog
            .updateUnit({ params: { unitId }, payload })
            .pipe(Effect.mapError(codedProblemOf));
          if (operationId !== null) yield* followOperation(operationId);
          if (step === "restart")
            yield* runtime.restartUnit({ params: { unitId } }).pipe(
              Effect.mapError((error) => {
                const problem = codedProblemOf(error);
                return {
                  ...problem,
                  title: "Saved, but the server did not restart",
                  detail: sentenceOf(problem),
                  code: RESTART_FAILED,
                };
              }),
            );
        },
        Effect.provideService(UnitSectionsClient, client),
      );
    }),
  );
  static readonly layerLasting = lasting(SaveUnit, ({ name, step }) => ({
    done: step === "restart" ? `${name} saved and restarting` : `${name} saved`,
    refused: step === "restart" ? `Could not save and restart ${name}` : `Could not save ${name}`,
  })).pipe(Layer.provide(SaveUnit.layer));
}

export const UnitContextLive = Layer.mergeAll(
  GetProject.layerLive,
  ListShares.layerLive,
  CheckAccess.layerLive,
);
