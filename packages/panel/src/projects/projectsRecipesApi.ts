import {
  AccessGroup,
  Builds,
  BuildsGroup,
  Catalog,
  CatalogGroup,
  GatewayGroup,
  Ids,
  OperationsGroup,
  RuntimeGroup,
  StorageGroup,
  Undeclared,
} from "@alloco/contract";
import * as Context from "effect/Context";
import { SecureRandom } from "effect/crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Query, UiHttpApi } from "effect/ui";

import { CursorSync } from "../api/CursorSync.ts";
import { lasting } from "../api/Mutations.ts";
import { GetFleet, ListProjects, ListRecipes, ListUnits } from "../api/queries.ts";
import {
  CheckAccess,
  GetOperation,
  GetOrganisationUsage,
  GetProject,
  GetRecipe,
  GetRecipeRevision,
  ListIntegrations,
  ListPorts,
  ListRecipeRevisions,
  ListVolumes,
  SetRecipePolicy,
} from "../api/sharedQueries.ts";
import { live, tracked } from "../api/tracked.ts";
import { AskToLeave } from "../navigation/Navigation.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { appendBuildLog, BuildLogBuffer, EMPTY_BUILD_LOG } from "./buildLogBuffer.ts";
import { isActiveBuild } from "./buildStates.ts";

class ProjectsRecipesApi extends HttpApi.make("alloco")
  .add(CatalogGroup)
  .add(BuildsGroup)
  .add(AccessGroup)
  .add(StorageGroup)
  .add(GatewayGroup)
  .add(RuntimeGroup)
  .add(OperationsGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

export class ProjectsRecipesClient extends Context.Service<
  ProjectsRecipesClient,
  HttpApiClient.ForApi<typeof ProjectsRecipesApi>
>()("panel/ProjectsRecipesClient") {
  static readonly layer = Layer.effect(
    ProjectsRecipesClient,
    HttpApiClient.make(ProjectsRecipesApi),
  );
}

const contract = { api: ProjectsRecipesApi, client: ProjectsRecipesClient } as const;

const ACTIVE_POLL = Duration.seconds(2);
const LOG_POLL = Duration.seconds(1);
const LOG_CATCH_UP = Duration.millis(100);
const LOG_RETRY = Schedule.min([
  Schedule.exponential(Duration.seconds(1)),
  Schedule.spaced(Duration.seconds(15)),
]);
export const PAGE = 25;
const DEPLOYABLE_PAGE = 50;
const CHECK_PAUSE = Duration.millis(400);
const CHECK_DEADLINE = Duration.seconds(10);

const REFUSED: ReadonlySet<number | null> = new Set([401, 403, 404]);

export class GetBuild extends UiHttpApi.QueryService<GetBuild>()("panel/GetBuild", {
  ...contract,
  group: "builds",
  endpoint: "getBuild",
  ...live,
  refetchInterval: (result) =>
    Option.match(result._tag === "Success" ? Option.some(result.value) : Option.none(), {
      onNone: () => undefined,
      onSome: ({ build }) => (isActiveBuild(build.state) ? ACTIVE_POLL : undefined),
    }),
}) {
  static readonly layerLive = tracked(GetBuild, {
    shape: "one",
    topics: ["build"],
    ids: ({ build }, { params }) => [params.buildId, build.projectId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(GetBuild.layer));
}

export class ListBuilds extends Query.InfiniteService<ListBuilds>()("panel/ListBuilds", {
  args: { projectId: Ids.ProjectId, deployable: Schema.Boolean },
  page: Schema.toType(Builds.BuildList),
  items: (page) => page.builds,
  key: (build) => build.id,
  error: Problem,
  cursor: Ids.BuildId,
  next: ({ nextBefore }) => Option.fromNullishOr(nextBefore),
  ...live,
  refetchInterval: (result) =>
    result._tag === "Success" &&
    result.value.some(({ builds }) => builds.some(({ state }) => isActiveBuild(state)))
      ? ACTIVE_POLL
      : undefined,
}) {
  static readonly layerLive = ListBuilds.toLayer(
    Effect.gen(function* () {
      const client = yield* ProjectsRecipesClient;
      const sync = yield* CursorSync;
      return (args, before) => {
        const { projectId, deployable } = args;
        return sync.track(
          {
            shape: "partition",
            group: ListBuilds.key,
            topics: ["build"],
            asked: [projectId],
            ids: ({ builds }) => [projectId, ...builds.map(({ id }) => id)],
            cursor: ({ cursor }) => cursor,
            key: `${ListBuilds.key}/${projectId}/${deployable}/${Option.getOrElse(before, () => "")}`,
            target: ListBuilds.entry(args),
          },
          client.builds
            .listBuilds({
              params: { projectId },
              query: {
                limit: deployable ? DEPLOYABLE_PAGE : PAGE,
                ...(deployable ? { deployable } : {}),
                ...(Option.isSome(before) ? { before: before.value } : {}),
              },
            })
            .pipe(Effect.mapError(problemOf)),
        );
      };
    }),
  );
}

export class WatchBuildLog extends Query.StreamService<WatchBuildLog>()("panel/WatchBuildLog", {
  args: { buildId: Ids.BuildId },
  success: BuildLogBuffer,
  error: Problem,
  idleTimeToLive: "10 seconds",
}) {
  static readonly layer = WatchBuildLog.toLayer(
    Effect.map(ProjectsRecipesClient, ({ builds }) => ({ buildId }) => {
      const read = (held: BuildLogBuffer) =>
        builds
          .readBuildLog({
            params: { buildId },
            query: held.epoch === null ? {} : { after: held.next, epoch: held.epoch },
          })
          .pipe(
            Effect.mapBoth({
              onSuccess: (page) => appendBuildLog(held, page),
              onFailure: problemOf,
            }),
            Effect.tapError(() => Query.reconnecting),
            Effect.retry({
              schedule: LOG_RETRY,
              while: ({ status }) => !REFUSED.has(status),
            }),
          );
      return Stream.paginate(EMPTY_BUILD_LOG, (held) =>
        read(held).pipe(
          Effect.delay(held.epoch === null ? Duration.zero : held.behind ? LOG_CATCH_UP : LOG_POLL),
          Effect.map((next) => [[next], next.done ? Option.none() : Option.some(next)] as const),
        ),
      );
    }),
  );
}

export class DraftUnitRecipe extends UiHttpApi.QueryService<DraftUnitRecipe>()(
  "panel/DraftUnitRecipe",
  { ...contract, group: "catalog", endpoint: "draftUnitRecipe", staleTime: 0 },
) {}

export class CreateProject extends UiHttpApi.CommandService<CreateProject>()(
  "panel/CreateProject",
  {
    ...contract,
    group: "catalog",
    endpoint: "createProject",
    invalidates: ({ params }) => [GetFleet.entry({ params }), ListProjects.entry({ params })],
  },
) {
  static readonly layerLasting = lasting(CreateProject, ({ params, payload }) => ({
    done: `${payload.name} created`,
    refused: `Could not create ${payload.name}`,
    invalidates: [GetFleet.entry({ params }), ListProjects.entry({ params })],
  })).pipe(Layer.provide(CreateProject.layer));
}

const ProjectRef = { projectId: Ids.ProjectId, orgId: Ids.OrgId };

export class UpdateProject extends UiHttpApi.CommandService<UpdateProject>()(
  "panel/UpdateProject",
  {
    ...contract,
    group: "catalog",
    endpoint: "updateProject",
    args: {
      ...ProjectRef,
      name: Schema.String,
      look: Schema.NullOr(Catalog.ProjectLook),
      revision: Catalog.Project.fields.revision,
    },
    request: ({ projectId, name, look, revision }) => ({
      params: { projectId },
      payload: { name, look, revision },
    }),
    invalidates: ({ projectId, orgId }) => [
      GetProject.entry({ params: { projectId } }),
      GetFleet.entry({ params: { orgId } }),
      ListProjects.entry({ params: { orgId } }),
    ],
  },
) {
  static readonly layerLasting = lasting(UpdateProject, ({ name, projectId, orgId }) => ({
    done: `${name} saved`,
    refused: `Could not save ${name}`,
    invalidates: [
      GetProject.entry({ params: { projectId } }),
      GetFleet.entry({ params: { orgId } }),
      ListProjects.entry({ params: { orgId } }),
    ],
  })).pipe(Layer.provide(UpdateProject.layer));
}

class DeleteProject extends UiHttpApi.CommandService<DeleteProject>()("panel/DeleteProject", {
  ...contract,
  group: "catalog",
  endpoint: "deleteProject",
  args: { ...ProjectRef, name: Schema.String },
  request: ({ projectId }) => ({ params: { projectId } }),
  invalidates: ({ orgId }) => [
    GetFleet.entry({ params: { orgId } }),
    ListProjects.entry({ params: { orgId } }),
  ],
}) {
  static readonly layerLasting = lasting(DeleteProject, ({ name, orgId }) => ({
    done: `${name} deleted`,
    refused: `Could not delete ${name}`,
    invalidates: [GetFleet.entry({ params: { orgId } }), ListProjects.entry({ params: { orgId } })],
  })).pipe(Layer.provide(DeleteProject.layer));
}

export class CreateServer extends Command.Service<CreateServer>()("panel/CreateServer", {
  args: {
    projectId: Ids.ProjectId,
    name: Schema.String,
    server: Schema.Redacted(Schema.toType(Catalog.UnitCreate)),
  },
  success: Schema.toType(Catalog.UnitChange),
  error: Problem,
}) {
  static readonly layer = CreateServer.toLayer(
    Effect.map(
      ProjectsRecipesClient,
      ({ catalog }) =>
        ({ projectId, server }) =>
          catalog
            .createUnit({ params: { projectId }, payload: Redacted.value(server) })
            .pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(CreateServer, ({ name, projectId }) => ({
    done: `${name} created`,
    refused: `Could not create ${name}`,
    invalidates: [GetFleet, ListUnits.entry({ params: { projectId } })],
  })).pipe(Layer.provide(CreateServer.layer));
}

export class StartBuild extends Command.Service<StartBuild>()("panel/StartBuild", {
  args: {
    projectId: Ids.ProjectId,
    build: Schema.Redacted(Schema.toType(Builds.BuildCreate)),
  },
  success: Schema.toType(Builds.BuildAccepted),
  error: Problem,
}) {
  static readonly layer = StartBuild.toLayer(
    Effect.map(
      ProjectsRecipesClient,
      ({ builds }) =>
        ({ projectId, build }) =>
          builds
            .createBuild({ params: { projectId }, payload: Redacted.value(build) })
            .pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(StartBuild, () => ({
    done: "Build started",
    refused: "Could not start the build",
    invalidates: [ListBuilds],
  })).pipe(Layer.provide(StartBuild.layer));
}

/** Stops the build of a server's deploy, which its operators may do without a right to its builds. */
export class CancelDeploy extends UiHttpApi.CommandService<CancelDeploy>()("panel/CancelDeploy", {
  ...contract,
  group: "operations",
  endpoint: "cancelOperation",
}) {
  static readonly layerLasting = lasting(CancelDeploy, () => ({
    done: "Cancellation requested",
    refused: "Could not cancel the deploy",
  })).pipe(Layer.provide(CancelDeploy.layer));
}

export class CancelBuild extends UiHttpApi.CommandService<CancelBuild>()("panel/CancelBuild", {
  ...contract,
  group: "builds",
  endpoint: "cancelBuild",
  invalidates: ({ params }) => [GetBuild.entry({ params }), ListBuilds],
}) {
  static readonly layerLasting = lasting(CancelBuild, ({ params }) => ({
    done: "Cancellation requested",
    refused: "Could not cancel the build",
    invalidates: [GetBuild.entry({ params }), ListBuilds],
  })).pipe(Layer.provide(CancelBuild.layer));
}

export class CreateRecipe extends UiHttpApi.CommandService<CreateRecipe>()("panel/CreateRecipe", {
  ...contract,
  group: "catalog",
  endpoint: "createRecipe",
  invalidates: () => [ListRecipes],
}) {
  static readonly layerLasting = lasting(CreateRecipe, ({ payload }) => ({
    done: `${payload.name} created`,
    refused: `Could not create ${payload.name}`,
    invalidates: [ListRecipes],
  })).pipe(Layer.provide(CreateRecipe.layer));
}

export class UpdateRecipe extends UiHttpApi.CommandService<UpdateRecipe>()("panel/UpdateRecipe", {
  ...contract,
  group: "catalog",
  endpoint: "updateRecipe",
  args: {
    recipeId: Ids.RecipeId,
    title: Schema.String,
    update: Schema.toType(Catalog.RecipeUpdate),
  },
  request: ({ recipeId, update }) => ({ params: { recipeId }, payload: update }),
  invalidates: ({ recipeId }) => [
    GetRecipe.entry({ params: { recipeId } }),
    ListRecipeRevisions.entry({ recipeId }),
    ListRecipes,
  ],
}) {
  static readonly layerLasting = lasting(UpdateRecipe, ({ recipeId, title }) => ({
    done: `${title} saved`,
    refused: `Could not save ${title}`,
    invalidates: [
      GetRecipe.entry({ params: { recipeId } }),
      ListRecipeRevisions.entry({ recipeId }),
      ListRecipes,
    ],
  })).pipe(Layer.provide(UpdateRecipe.layer));
}

export class DeleteRecipe extends UiHttpApi.CommandService<DeleteRecipe>()("panel/DeleteRecipe", {
  ...contract,
  group: "catalog",
  endpoint: "deleteRecipe",
  args: { recipeId: Ids.RecipeId, name: Schema.String },
  request: ({ recipeId }) => ({ params: { recipeId } }),
  invalidates: () => [ListRecipes],
}) {
  static readonly layerLasting = lasting(DeleteRecipe, ({ name }) => ({
    done: `${name} deleted`,
    refused: `Could not delete ${name}`,
    invalidates: [ListRecipes],
  })).pipe(Layer.provide(DeleteRecipe.layer));
}

export class CheckRecipeYaml extends Command.Service<CheckRecipeYaml>()("panel/CheckRecipeYaml", {
  args: { yaml: Schema.String },
  success: Schema.toType(Catalog.RecipeChecked),
  error: Problem,
  mode: "switch",
}) {
  static readonly layer = CheckRecipeYaml.toLayer(
    Effect.map(
      ProjectsRecipesClient,
      ({ catalog }) =>
        ({ yaml }) =>
          catalog
            .checkRecipe({ payload: { yaml } })
            .pipe(
              Effect.timeout(CHECK_DEADLINE),
              Effect.mapError(problemOf),
              Effect.delay(CHECK_PAUSE),
            ),
    ),
  );
}

const SECRET_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";

export class GenerateSecret extends Command.Service<GenerateSecret>()("panel/GenerateSecret", {
  args: {},
  success: Schema.Redacted(Schema.String),
  error: Schema.Never,
}) {
  static readonly layer = GenerateSecret.toLayer(
    Effect.map(SecureRandom.SecureRandom, ({ randomBytes }) => {
      const letter = randomBytes(1).pipe(
        Effect.map(([byte = 255]) => byte),
        Effect.repeat({ until: (byte) => byte < SECRET_LETTERS.length * 4 }),
        Effect.map((byte) => SECRET_LETTERS.charAt(byte % SECRET_LETTERS.length)),
      );
      return () =>
        Effect.map(Effect.replicateEffect(letter, 24), (letters) =>
          Redacted.make(letters.join("")),
        );
    }),
  ).pipe(Layer.provide(SecureRandom.layerWebCrypto));
}

const Queries = Layer.mergeAll(
  GetProject.layerLive,
  GetBuild.layerLive,
  ListBuilds.layerLive,
  WatchBuildLog.layer,
  CheckAccess.layerLive,
  GetOrganisationUsage.layerLive,
  ListIntegrations.layerLive,
  ListVolumes.layerLive,
  ListPorts.layerLive,
  GetOperation.layerLive,
  GetRecipe.layerLive,
  GetRecipeRevision.layerLive,
  ListRecipeRevisions.layerLive,
  DraftUnitRecipe.layer,
);

const Commands = Layer.mergeAll(
  CreateProject.layerLasting,
  UpdateProject.layerLasting,
  DeleteProject.layerLasting,
  CreateServer.layerLasting,
  StartBuild.layerLasting,
  CancelBuild.layerLasting,
  CancelDeploy.layerLasting,
  CreateRecipe.layerLasting,
  UpdateRecipe.layerLasting,
  DeleteRecipe.layerLasting,
  SetRecipePolicy.layerLasting,
  CheckRecipeYaml.layer,
  GenerateSecret.layer,
  OpenPath.layer,
  AskToLeave.layer,
);

export const projectsRecipesLayer = Layer.merge(Queries, Commands).pipe(
  Layer.provide(ProjectsRecipesClient.layer),
);
