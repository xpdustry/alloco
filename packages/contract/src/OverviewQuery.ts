import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Access from "./Access.ts";
import type { Api } from "./Api.ts";
import * as Catalog from "./Catalog.ts";
import * as Events from "./Events.ts";
import * as Ids from "./Ids.ts";
import * as Runtime from "./Runtime.ts";

const ifReadable = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    Effect.asSome(request),
    (error) => Predicate.isTagged(error, "Forbidden") || Predicate.isTagged(error, "NotFound"),
    () => Effect.succeedNone,
  );

const OverviewUnit = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  kind: Catalog.UnitKind,
  wantedState: Catalog.WantedState,
  observedState: Schema.NullOr(Events.UnitState),
  cause: Schema.NullOr(Schema.String),
});

export const Overview = Schema.Struct({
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
      more: Schema.Boolean.annotate({
        description: "True when more open alerts exist beyond the returned `count`.",
      }),
    }),
  ),
}).annotate({ identifier: "Overview" });

export const overview = Effect.fn("OverviewQuery.overview")(function* (
  api: HttpApiClient.ForApi<typeof Api>,
) {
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
