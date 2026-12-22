import { Access, Catalog, Events, Ids, Runtime } from "@alloco/contract";
import { Toolkit } from "effect/ai";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  CHANGES,
  CREATES,
  MAX_TEXT_CHARS,
  OrgId,
  READS,
  RecipeId,
  type V1,
  bare,
  call,
  change,
  changed,
  ifReadable,
  needsNode,
  tool,
} from "./Shared.ts";

const OverviewUnit = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  kind: Catalog.UnitKind,
  wantedState: Catalog.WantedState,
  observedState: Schema.NullOr(Events.UnitState),
  cause: Schema.NullOr(Schema.String),
});

const Overview = Schema.Struct({
  organisations: Schema.Array(
    Schema.Struct({
      id: Ids.OrgId,
      name: Schema.String,
      revision: Access.Organisation.fields.revision,
      budget: Access.Budget,
      recipePolicy: Access.RecipePolicy,
      dnsIntegrations: Schema.Struct({
        id: Ids.IntegrationId,
        name: Schema.String,
        zone: Schema.String,
      }).pipe(Schema.Array, Schema.NullOr),
      projects: Schema.Array(
        Schema.Struct({
          id: Ids.ProjectId,
          name: Schema.String,
          units: Schema.Array(OverviewUnit),
        }),
      ),
    }),
  ),
  needsAttention: Schema.Array(Runtime.Operation),
  running: Schema.Array(Runtime.Operation),
  openAlerts: Schema.NullOr(
    Schema.Struct({
      count: Schema.Int,
      critical: Schema.Int,
      more: Schema.Boolean.annotate({ description: "`count` is a floor: more are open." }),
    }),
  ),
});

const RecipeSummary = Schema.Struct({
  ...Catalog.Recipe.fields,
  latestRevision: Catalog.RecipeRevisionSummary,
});

export const definitions = [
  bare("alloco_overview", READS, {
    description:
      "Find IDs, wanted and observed server states, and operations in `running` or `needs_attention`. Check each organisation's `recipePolicy`. If `recipesOnly` is true, use a recipe. A null `allowedRecipeIds` allows all recipes. Pass a Cloudflare integration ID from `dnsIntegrations` as `dnsIntegrationId` when configuring domains. For details on `openAlerts`, including the `critical` count, call alloco_alerts_list. Unreadable integrations and alert counts are null.",
    success: Overview,
  }),
  tool("alloco_recipes_list", READS, {
    description:
      "List recipes without YAML. Pass `orgId` to see which ones the organisation allows. Check variables, ports and volumes with alloco_recipe_get, then pass `latestRevision.id` as `recipeRevisionId` to alloco_unit_create.",
    parameters: Schema.Struct({ orgId: Schema.optionalKey(OrgId) }),
    success: Schema.Struct({ recipes: Schema.Array(RecipeSummary) }),
  }),
  tool("alloco_recipe_get", READS, {
    description: `Get a recipe and the YAML of its latest revision, or of \`revisionId\`. YAML longer than ${MAX_TEXT_CHARS} characters is cut (\`truncated\`).`,
    parameters: Schema.Struct({
      recipeId: RecipeId,
      revisionId: Schema.optionalKey(
        Ids.RecipeRevisionId.annotate({ description: "Revision ID (rcv_...); latest if omitted." }),
      ),
    }),
    success: Schema.Struct({
      recipe: RecipeSummary,
      revision: Catalog.RecipeRevision,
      truncated: Schema.Boolean,
    }),
  }),
  tool("alloco_project_create", CREATES, {
    description: `Create an empty project in an organisation; add volumes with alloco_volume_edit and units with alloco_unit_create. Returns the project.`,
    parameters: Schema.Struct({ orgId: OrgId, ...Catalog.ProjectCreate.fields }),
    success: changed(Catalog.Project),
  }),
  tool("alloco_org_create", CREATES, {
    description: `Create an organisation with its budget (what its servers may hold together; null leaves a resource unlimited). Returns the organisation. ${needsNode("node.orgs")}`,
    parameters: Schema.Struct(Access.OrganisationCreate.fields),
    success: changed(Access.Organisation),
  }),
  tool("alloco_org_budget", CHANGES, {
    description: `Replace an organisation's budget: all three of \`cpuMillis\`, \`memoryMiB\` and \`diskMiB\`, null for unlimited. Send the organisation's \`revision\` from alloco_overview. Returns the organisation. ${needsNode("node.orgs")}`,
    parameters: Schema.Struct({ orgId: OrgId, ...Access.BudgetUpdate.fields }),
    success: changed(Access.Organisation),
  }),
  tool("alloco_port_ranges_list", READS, {
    description:
      "List the public port ranges an organisation may publish on, with the `revision` alloco_port_ranges_set takes.",
    parameters: Schema.Struct({ orgId: OrgId }),
    success: Schema.Struct({
      ranges: Access.Organisation.fields.portRanges,
      revision: Access.Organisation.fields.revision,
    }),
  }),
  tool("alloco_port_ranges_set", CHANGES, {
    description: `Replace all of an organisation's port ranges: send every range it keeps, since one left out is released. Refused if a published port would fall outside them. Returns the organisation. ${needsNode("node.orgs")}`,
    parameters: Schema.Struct({ orgId: OrgId, ...Access.PortRangesSet.fields }),
    success: changed(Access.Organisation),
  }),
] as const;

const toolkit = Toolkit.make(...definitions);

const overview = Effect.fn("Handlers.overview")(function* (api: V1) {
  const orgs = yield* api.access.listOrganisations();
  const organisations = yield* Effect.forEach(
    orgs.organisations,
    Effect.fnUntraced(function* (org) {
      const listed = yield* api.catalog.listProjects({ params: { orgId: org.id } });
      const projects = yield* Effect.forEach(
        listed.projects,
        (project) =>
          Effect.map(api.catalog.listUnits({ params: { projectId: project.id } }), (units) => ({
            id: project.id,
            name: project.name,
            units: Arr.map(units.units, (unit) => ({
              id: unit.id,
              name: unit.name,
              kind: unit.kind,
              wantedState: unit.wantedState,
              observedState: unit.observedState,
              cause: unit.runtime.cause,
            })),
          })),
        { concurrency: 4 },
      );
      const integrations = yield* ifReadable(
        api.gateway.listIntegrations({ params: { orgId: org.id } }),
      );
      return {
        id: org.id,
        name: org.name,
        revision: org.revision,
        budget: org.budget,
        recipePolicy: org.recipePolicy,
        dnsIntegrations: Option.getOrNull(
          Option.map(integrations, (list) =>
            Arr.filterMap(list.integrations, (integration) =>
              integration.kind === "cloudflare"
                ? Result.succeed({
                    id: integration.id,
                    name: integration.name,
                    zone: integration.address,
                  })
                : Result.failVoid,
            ),
          ),
        ),
        projects,
      };
    }),
    { concurrency: 4 },
  );
  const needsAttention = yield* api.operations.listOperations({
    query: { state: "needs_attention" },
  });
  const running = yield* api.operations.listOperations({ query: { state: "running" } });
  const open = yield* ifReadable(
    api.alerts.listAlerts({ query: { state: "open", limit: Runtime.MAX_PAGE_LIMIT } }),
  );
  return {
    organisations,
    needsAttention: needsAttention.operations,
    running: running.operations,
    openAlerts: Option.getOrNull(
      Option.map(open, (list) => ({
        count: list.alerts.length,
        critical: Arr.filter(list.alerts, (alert) => alert.severity === "critical").length,
        more: list.nextBefore !== null,
      })),
    ),
  };
});

const recipeSummary = (recipe: Catalog.Recipe) => ({
  ...recipe,
  latestRevision: Struct.omit(recipe.latestRevision, ["yaml"]),
});

const recipeDetail = Effect.fn("Handlers.recipeDetail")(function* (
  api: V1,
  recipeId: Ids.RecipeId,
  revisionId: Ids.RecipeRevisionId | undefined,
) {
  const { recipe } = yield* api.catalog.getRecipe({ params: { recipeId } });
  const revision =
    revisionId === undefined
      ? recipe.latestRevision
      : (yield* api.catalog.getRecipeRevision({ params: { recipeId, revisionId } })).revision;
  const truncated = revision.yaml.length > MAX_TEXT_CHARS;
  return {
    recipe: recipeSummary(recipe),
    revision: truncated ? { ...revision, yaml: revision.yaml.slice(0, MAX_TEXT_CHARS) } : revision,
    truncated,
  };
});

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_overview: () => call(overview(api)),
    alloco_recipes_list: ({ orgId }) =>
      call(
        Effect.map(
          api.catalog.listRecipes({ query: orgId === undefined ? {} : { organisationId: orgId } }),
          (list) => ({ recipes: Arr.map(list.recipes, recipeSummary) }),
        ),
      ),
    alloco_recipe_get: ({ recipeId, revisionId }) => call(recipeDetail(api, recipeId, revisionId)),
    alloco_project_create: ({ orgId, ...payload }) =>
      change(api.catalog.createProject({ params: { orgId }, payload })),
    alloco_org_create: (payload) => change(api.access.createOrganisation({ payload })),
    alloco_org_budget: ({ orgId, ...payload }) =>
      change(api.access.setBudget({ params: { orgId }, payload })),
    alloco_port_ranges_list: ({ orgId }) =>
      call(
        Effect.map(api.access.getOrganisation({ params: { orgId } }), ({ organisation }) => ({
          ranges: organisation.portRanges,
          revision: organisation.revision,
        })),
      ),
    alloco_port_ranges_set: ({ orgId, ...payload }) =>
      change(api.access.setPortRanges({ params: { orgId }, payload })),
  });
