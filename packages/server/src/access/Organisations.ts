import { Access, type Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { resourceChanged, resourceDeleted } from "#events/Drafts.ts";
import * as EndedAlerts from "#events/EndedAlerts.ts";
import { NotFound, Conflict, Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import {
  type Authorized,
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type Seen,
  rightsChanged,
} from "./Authorizer.ts";
import { type Forbidden } from "./Errors.ts";
import { actorKey, type Principal } from "./PrincipalLoader.ts";
import * as ShareHistory from "./ShareHistory.ts";
import type { ActionTargets } from "./Targets.ts";

interface Shape {
  /** Node admin only; creates an organisation with the given resource budget. */
  readonly create: (
    principal: Principal,
    input: { readonly name: string; readonly budget: Access.Budget },
  ) => Effect.Effect<Access.Organisation, RunFailure<Conflict>>;
  readonly update: (
    principal: Principal,
    org: Ids.OrgId,
    input: { readonly name: string; readonly revision: number },
  ) => Effect.Effect<Access.Organisation, RunFailure<Conflict | NotFound>>;
  /** Soft-deletes an organisation; fails with `Conflict` if it still has projects, backup policies, or integrations. */
  readonly delete: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
  readonly setBudget: (
    principal: Principal,
    org: Ids.OrgId,
    budget: Access.BudgetUpdate,
  ) => Effect.Effect<Access.Organisation, RunFailure<NotFound | Conflict>>;
  /** Node admin only; fails with `Invalid` if a listed recipe does not exist. */
  readonly setRecipePolicy: (
    principal: Principal,
    org: Ids.OrgId,
    policy: Access.RecipePolicyUpdate,
  ) => Effect.Effect<Access.Organisation, RunFailure<NotFound | Conflict | Invalid>>;
  /**
   * Assigns a host port range to `org`; rejects overlaps with other organisations, gateway ports
   * (80, 443), and alloco's own listen port.
   */
  readonly addPortRange: (
    principal: Principal,
    org: Ids.OrgId,
    range: { readonly fromPort: number; readonly toPort: number },
  ) => Effect.Effect<Access.PortRange, RunFailure<Conflict>>;
  readonly releasePortRange: (
    principal: Principal,
    org: Ids.OrgId,
    range: Ids.PortRangeId,
  ) => Effect.Effect<void, RunFailure<NotFound | Conflict>>;
  /**
   * Replaces all port ranges for `org` under `addPortRange` rules; unchanged ranges keep their
   * IDs. Fails with `Conflict` if any published server port falls outside the new ranges.
   */
  readonly setPortRanges: (
    principal: Principal,
    org: Ids.OrgId,
    input: Access.PortRangesSet,
  ) => Effect.Effect<Access.Organisation, RunFailure<NotFound | Conflict>>;
  /** Lists organisations visible to the caller (all organisations for a node admin). */
  readonly list: (
    principal: Principal,
  ) => Effect.Effect<Seen<ReadonlyArray<Access.Organisation>>, ReadFailure>;
  readonly get: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<Access.Organisation>, ReadFailure<NotFound | Forbidden>>;
}

export class Organisations extends Context.Service<Organisations, Shape>()(
  "alloco/access/Organisations",
) {}

export interface Options {
  /** Port alloco listens on; reserved alongside gateway ports 80 and 443. */
  readonly allocoPort?: number | undefined;
}

const GATEWAY_PORTS: ReadonlyArray<number> = [80, 443];

/**
 * Host ports reserved by the node itself (gateway ports plus alloco's listen port).
 * Excluded from organisation port ranges and blocked from unit port publishing.
 */
export const NodePorts = Context.Reference<ReadonlyArray<number>>("alloco/access/NodePorts", {
  defaultValue: () => GATEWAY_PORTS,
});

const ShareOrgRow = Schema.Struct({
  id: Ids.ShareId,
  source_organisation_id: Ids.OrgId,
  receiving_organisation_id: Ids.OrgId,
});

const OrganisationRow = Schema.Struct({
  id: Ids.OrgId,
  name: Schema.String,
  budget_cpu_millis: Schema.NullOr(Schema.Int),
  budget_memory_bytes: Schema.NullOr(Schema.Int),
  budget_disk_bytes: Schema.NullOr(Schema.Int),
  recipes_only: Schema.Literals([0, 1]),
  allowed_recipe_ids_json: Schema.NullOr(Schema.fromJsonString(Schema.Array(Ids.RecipeId))),
  revision: Schema.Int,
  created_at: Schema.Int,
});
const PolicyRow = Schema.Struct({
  recipes_only: OrganisationRow.fields.recipes_only,
  allowed_recipe_ids_json: OrganisationRow.fields.allowed_recipe_ids_json,
});
const encodeRecipeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Ids.RecipeId)));

const liveRecipes = SqlClient.SqlClient.use((sql) =>
  sql`SELECT id FROM recipe WHERE deleted_at IS NULL`.pipe(
    Rows.ids,
    Effect.map((rows) => new Set<string>(Arr.map(rows, (row) => row.id))),
  ),
);

const policyOf = (row: typeof PolicyRow.Type, live: ReadonlySet<string>): Access.RecipePolicy => ({
  recipesOnly: row.recipes_only === 1,
  allowedRecipeIds:
    row.allowed_recipe_ids_json === null
      ? null
      : Arr.filter(row.allowed_recipe_ids_json, (id) => live.has(id)),
});

/** Reads `org`'s recipe policy; recipes deleted since it was set have dropped out. */
const recipePolicyOf = Effect.fn("Organisations.recipePolicyOf")(function* (org: Ids.OrgId) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql`
    SELECT recipes_only, allowed_recipe_ids_json FROM organisation WHERE id = ${org}
  `.pipe(Rows.oneOption(PolicyRow));
  if (Option.isNone(row)) return Access.OPEN_RECIPE_POLICY;
  const live = yield* liveRecipes;
  return policyOf(row.value, live);
});

/**
 * Refuses a server in `org` running `recipe` unless the organisation allows it; runs in the
 * committing transaction so a policy change cannot race it.
 */
export const refuseUnallowedRecipe = Effect.fn("Organisations.refuseUnallowedRecipe")(function* (
  org: Ids.OrgId,
  recipe: Ids.RecipeId,
) {
  const { allowedRecipeIds } = yield* recipePolicyOf(org);
  if (allowedRecipeIds !== null && !allowedRecipeIds.includes(recipe)) {
    return yield* Conflict.make({
      code: "recipe_not_allowed",
      detail: "This organisation does not run this recipe. Ask the node admin to allow it.",
    });
  }
});

/**
 * Refuses writing a process no recipe declares for a server in `org` once it runs only recipes;
 * runs in the committing transaction so a policy change cannot race it.
 */
export const refuseCustomProcess = Effect.fn("Organisations.refuseCustomProcess")(function* (
  org: Ids.OrgId,
) {
  const { recipesOnly } = yield* recipePolicyOf(org);
  if (recipesOnly) {
    return yield* Conflict.make({
      code: "recipe_not_allowed",
      detail: "This organisation only runs recipes.",
    });
  }
});
const RangeRow = Schema.Struct({
  id: Ids.PortRangeId,
  organisation_id: Ids.OrgId,
  from_port: Schema.Int,
  to_port: Schema.Int,
});

const ClaimRow = Schema.Struct({ host_port: Schema.Int });
const RevisionRow = Schema.Struct({ revision: Schema.Int });

interface Span {
  readonly fromPort: number;
  readonly toPort: number;
}

const spanWords = (span: Span) =>
  span.fromPort === span.toPort ? `Port ${span.fromPort}` : `Ports ${span.fromPort}-${span.toPort}`;

const rangeProblem = (range: Span, nodePorts: ReadonlyArray<number>): string | null => {
  if (range.fromPort > range.toPort) return "The range ends before it starts.";
  const held = Arr.filter(nodePorts, (port) => range.fromPort <= port && port <= range.toPort);
  if (held.length === 0) return null;
  const ports = Arr.join(Arr.map(held, String), ", ");
  return held.length === 1
    ? `Port ${ports} belongs to the node.`
    : `Ports ${ports} belong to the node.`;
};

const overlaps = (a: Span, b: Span) => a.fromPort <= b.toPort && b.fromPort <= a.toPort;

const claimedBy = (org: Ids.OrgId) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT DISTINCT c.host_port FROM port_claim c
      JOIN unit_port p ON p.id = c.port_id
      JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
      JOIN project j ON j.id = u.project_id AND j.organisation_id = ${org}
      ORDER BY c.host_port
    `,
  ).pipe(Rows.all(ClaimRow), Effect.map(Arr.map((row) => row.host_port)));

const rangeOf = (row: typeof RangeRow.Type): Access.PortRange => ({
  id: row.id,
  organisationId: row.organisation_id,
  fromPort: row.from_port,
  toPort: row.to_port,
});

const fetch = Effect.fn("Organisations.fetch")(function* (ids: "all" | ReadonlyArray<Ids.OrgId>) {
  const sql = yield* SqlClient.SqlClient;
  const wanted = ids === "all" ? sql`1 = 1` : sql.in("id", ids);
  const rows = yield* sql`
    SELECT id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, recipes_only,
      allowed_recipe_ids_json, revision, created_at
    FROM organisation WHERE deleted_at IS NULL AND ${wanted} ORDER BY name
  `.pipe(Rows.all(OrganisationRow));
  const ranges = yield* sql`
    SELECT id, organisation_id, from_port, to_port FROM port_range
    WHERE released_at IS NULL ORDER BY from_port
  `.pipe(Rows.all(RangeRow));
  const live = yield* liveRecipes;
  return Arr.map(rows, (row): Access.Organisation => ({
    id: row.id,
    name: row.name,
    budget: Access.budgetFromBytes({
      cpuMillis: row.budget_cpu_millis,
      memoryBytes: row.budget_memory_bytes,
      diskBytes: row.budget_disk_bytes,
    }),
    recipePolicy: policyOf(row, live),
    portRanges: Arr.map(
      Arr.filter(ranges, (range) => range.organisation_id === row.id),
      rangeOf,
    ),
    revision: row.revision,
    createdAt: DateTime.makeUnsafe(row.created_at),
  }));
});

const fetchOne = (org: Ids.OrgId) =>
  Effect.flatMap(
    fetch([org]),
    Rows.firstOr(() => NotFound.make({ resource: org })),
  );

const refuseTakenName = Effect.fn("Organisations.refuseTakenName")(function* (
  name: string,
  except: Ids.OrgId | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const taken = yield* sql`
    SELECT id FROM organisation
    WHERE name = ${name} AND deleted_at IS NULL AND id IS NOT ${except}
  `.pipe(Rows.ids);
  if (taken.length > 0) {
    return yield* Conflict.make({ code: "already_exists", detail: `${name} already exists.` });
  }
});

/** Inserts an organisation row directly; also called by bootstrap before any caller exists. */
export const insert = Effect.fn("Organisations.insert")(function* (organisation: {
  readonly id: Ids.OrgId;
  readonly name: string;
  readonly budget: Access.Budget;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* refuseTakenName(organisation.name, null);
  const { id, name, now } = organisation;
  const budget = Access.budgetToBytes(organisation.budget);
  yield* sql`
    INSERT INTO organisation
      (id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, created_at, updated_at)
    VALUES (${id}, ${name}, ${budget.cpuMillis}, ${budget.memoryBytes}, ${budget.diskBytes},
      ${now}, ${now})
  `;
});

const changed = (
  scope: Events.EventScope,
  org: Ids.OrgId,
  revision: number | null,
  now: number,
): Events.EventDraft =>
  resourceChanged({ scope, resourceId: org, revision, kind: "organisation", now });

const rangesRefusal = (
  wanted: ReadonlyArray<Span>,
  node: {
    readonly nodePorts: ReadonlyArray<number>;
    readonly others: ReadonlyArray<Span>;
    readonly claimed: ReadonlyArray<number>;
  },
): {
  readonly code: "port_range_overlap" | "port_range_in_use";
  readonly detail: string;
} | null => {
  for (const [index, range] of wanted.entries()) {
    const problem = rangeProblem(range, node.nodePorts);
    if (problem !== null) return { code: "port_range_overlap", detail: problem };
    const previous = wanted[index - 1];
    if (previous !== undefined && overlaps(previous, range)) {
      return {
        code: "port_range_overlap",
        detail: `${spanWords(previous)} and ${Str.uncapitalize(spanWords(range))} overlap.`,
      };
    }
  }
  const taken = wanted.find((range) => node.others.some((other) => overlaps(other, range)));
  if (taken !== undefined) {
    return {
      code: "port_range_overlap",
      detail: `${spanWords(taken)} overlap another organisation's range.`,
    };
  }
  const stranded = node.claimed.filter(
    (port) => !wanted.some((range) => range.fromPort <= port && port <= range.toPort),
  );
  if (stranded.length === 0) return null;
  const ports = Arr.join(Arr.map(stranded, String), ", ");
  return {
    code: "port_range_in_use",
    detail:
      stranded.length === 1
        ? `Servers still publish port ${ports}, outside the new ranges.`
        : `Servers still publish ports ${ports}, outside the new ranges.`,
  };
};

const replaceRanges = Effect.fn("Organisations.replaceRanges")(function* (
  org: Ids.OrgId,
  mine: ReadonlyArray<Access.PortRange>,
  wanted: ReadonlyArray<Span>,
  claimed: ReadonlyArray<number>,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const same = (a: Span, b: Span) => a.fromPort === b.fromPort && a.toPort === b.toPort;
  const dropped = Arr.filter(mine, (range) => !Arr.some(wanted, (kept) => same(kept, range)));
  const added = Arr.filter(wanted, (range) => !Arr.some(mine, (kept) => same(kept, range)));
  for (const range of dropped) {
    const carries = Arr.some(claimed, (port) => range.fromPort <= port && port <= range.toPort);
    // The `port_ranges_release_in_use` trigger rejects setting `released_at` when a published
    // port falls in the range, even if a replacement range still covers it; delete the row instead.
    yield* carries
      ? sql`DELETE FROM port_range WHERE id = ${range.id}`
      : sql`UPDATE port_range SET released_at = ${now} WHERE id = ${range.id}`;
  }
  for (const range of added) {
    const id = yield* Ids.make("rng");
    yield* sql`
      INSERT INTO port_range (id, organisation_id, from_port, to_port, created_at)
      VALUES (${id}, ${org}, ${range.fromPort}, ${range.toPort}, ${now})
    `;
  }
  return { dropped, added };
});

const bumpRevision = (org: Ids.OrgId, now: number) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      UPDATE organisation SET revision = revision + 1, updated_at = ${now}
      WHERE id = ${org} AND deleted_at IS NULL
      RETURNING revision
    `,
  ).pipe(
    Rows.all(RevisionRow),
    Effect.map((rows) => rows[0]?.revision ?? null),
  );

const staleRevision = (org: Ids.OrgId, expected: number) =>
  Conflict.make({
    code: "stale_revision",
    detail: `${org} changed since revision ${expected}. Reload and retry.`,
  });

const deleted = (org: Ids.OrgId, now: number): Events.EventDraft =>
  resourceDeleted({ scope: Access.orgScope(org), resourceId: org, now });

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const nodePorts = yield* NodePorts;

  const create: Shape["create"] = (principal, input) =>
    authorizer.run(
      principal,
      "org.create",
      {},
      Effect.fn("Organisations.create")(function* () {
        const id = yield* Ids.make("org");
        const now = yield* Clock.currentTimeMillis;
        yield* insert({ id, name: input.name, budget: input.budget, now });
        const created = yield* fetchOne(id);
        return {
          result: created,
          events: [changed("node", id, created.revision, now)],
        };
      }),
    );

  const change = Effect.fn("Organisations.change")(function* (
    org: Ids.OrgId,
    set: ReturnType<SqlClient.SqlClient["literal"]>,
    expected: number,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* Clock.currentTimeMillis;
    const updated = yield* sql`
      UPDATE organisation SET ${set}, revision = revision + 1, updated_at = ${now}
      WHERE id = ${org} AND deleted_at IS NULL AND revision = ${expected}
      RETURNING id
    `.pipe(Rows.ids);
    if (updated.length === 0) {
      yield* fetchOne(org);
      return yield* staleRevision(org, expected);
    }
    const current = yield* fetchOne(org);
    return {
      result: current,
      events: [changed(Access.orgScope(org), org, current.revision, now)],
    };
  });

  const update: Shape["update"] = (principal, org, input) =>
    authorizer.run(
      principal,
      "org.update",
      { org },
      Effect.fn("Organisations.update")(function* (
        proof: Authorized<"org.update", ActionTargets["org.update"]>,
      ) {
        const sql = yield* SqlClient.SqlClient;
        yield* refuseTakenName(input.name, proof.targets.org);
        return yield* change(proof.targets.org, sql`name = ${input.name}`, input.revision);
      }),
    );

  const setBudget: Shape["setBudget"] = (principal, org, budget) =>
    authorizer.run(principal, "org.setBudget", { org }, (proof) =>
      SqlClient.SqlClient.use((sql) => {
        const stored = Access.budgetToBytes(budget);
        return change(
          proof.targets.org,
          sql`budget_cpu_millis = ${stored.cpuMillis},
              budget_memory_bytes = ${stored.memoryBytes}, budget_disk_bytes = ${stored.diskBytes}`,
          budget.revision,
        );
      }),
    );

  const setRecipePolicy: Shape["setRecipePolicy"] = (principal, org, policy) =>
    authorizer.run(
      principal,
      "org.setRecipePolicy",
      { org },
      Effect.fn("Organisations.setRecipePolicy")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = proof.targets.org;
        const allowed =
          policy.allowedRecipeIds === null ? null : Arr.dedupe(policy.allowedRecipeIds);
        if (allowed !== null) {
          const live = yield* liveRecipes;
          const unknown = Arr.findFirst(allowed, (id) => !live.has(id));
          if (Option.isSome(unknown)) {
            return yield* Invalid.make({
              code: "invalid_recipe",
              detail: `${unknown.value} was not found.`,
            });
          }
        }
        const json = allowed === null ? null : yield* Effect.orDie(encodeRecipeIds(allowed));
        const changed = yield* change(
          target,
          sql`recipes_only = ${policy.recipesOnly ? 1 : 0}, allowed_recipe_ids_json = ${json}`,
          policy.revision,
        );
        const rights = [
          yield* rightsChanged({
            scope: Access.orgScope(target),
            resourceId: target,
          }),
        ];
        return { result: changed.result, events: [...changed.events, ...rights] };
      }),
    );

  const remove: Shape["delete"] = (principal, org) =>
    authorizer.run(
      principal,
      "org.delete",
      { org },
      Effect.fn("Organisations.delete")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = proof.targets.org;
        const scope = Access.orgScope(target);
        const now = yield* Clock.currentTimeMillis;
        const projects = yield* sql`
          SELECT count(*) AS count FROM project
          WHERE organisation_id = ${target} AND deleted_at IS NULL
        `.pipe(Rows.count);
        const policies = yield* sql`
          SELECT count(*) AS count FROM backup_policy
          WHERE organisation_id = ${target} AND deleted_at IS NULL
        `.pipe(Rows.count);
        const integrations = yield* sql`
          SELECT count(*) AS count FROM integration WHERE organisation_id = ${target}
        `.pipe(Rows.count);
        if (projects + policies + integrations > 0) {
          const left = [
            ...(projects === 0 ? [] : [`${projects} ${projects === 1 ? "project" : "projects"}`]),
            ...(policies === 0
              ? []
              : [`${policies} ${policies === 1 ? "backup policy" : "backup policies"}`]),
            ...(integrations === 0
              ? []
              : [`${integrations} ${integrations === 1 ? "integration" : "integrations"}`]),
          ];
          return yield* Conflict.make({
            code: "organisation_not_empty",
            detail: `This organisation contains ${left.join(", ")}. Delete them first.`,
          });
        }
        // Its own alerts end with it, and with its shares the waits of servers elsewhere on them.
        const [revokedShares, alerts] = yield* EndedAlerts.during(
          Effect.andThen(
            sql`
              UPDATE organisation SET deleted_at = ${now}, updated_at = ${now}
              WHERE id = ${target} AND deleted_at IS NULL
              RETURNING id
            `.pipe(Rows.orNotFound(target)),
            sql`
              UPDATE share SET revoked_at = ${now}
              WHERE (source_organisation_id = ${target} OR receiving_organisation_id = ${target})
                AND revoked_at IS NULL
              RETURNING id, source_organisation_id, receiving_organisation_id
            `.pipe(Rows.all(ShareOrgRow)),
          ),
        );
        yield* sql`DELETE FROM membership WHERE scope = ${scope}`;
        yield* sql`DELETE FROM token_grant WHERE scope = ${scope}`;
        yield* sql`
          UPDATE invite SET withdrawn_at = ${now}
          WHERE organisation_id = ${target} AND used_at IS NULL AND withdrawn_at IS NULL
        `;
        yield* sql`UPDATE role SET deleted_at = ${now} WHERE organisation_id = ${target}`;
        yield* sql`
          UPDATE port_range SET released_at = ${now}
          WHERE organisation_id = ${target} AND released_at IS NULL
        `;
        const rights = [yield* rightsChanged({ scope, resourceId: target })];
        const counterparts = [
          ...new Set(
            revokedShares.map((row) =>
              row.source_organisation_id === target
                ? row.receiving_organisation_id
                : row.source_organisation_id,
            ),
          ),
        ];
        const counterpartRights: ReadonlyArray<Events.EventDraft> = counterparts.map((other) => ({
          type: "rights.changed",
          at: DateTime.makeUnsafe(now),
          scope: Access.orgScope(other),
          resourceId: null,
          revision: null,
          data: {},
        }));
        const filed = yield* Effect.forEach(
          revokedShares,
          ({ id }) =>
            ShareHistory.file({
              share: id,
              actor: actorKey(proof.actor),
              at: now,
              because: "organisation_deleted",
            }),
          { concurrency: 1 },
        );
        return {
          result: undefined,
          events: [
            ...rights,
            ...counterpartRights,
            ...Arr.flatten(filed),
            ...alerts,
            deleted(target, now),
          ],
        };
      }),
    );

  const addPortRange: Shape["addPortRange"] = (principal, org, range) =>
    authorizer.run(
      principal,
      "org.addPortRange",
      { org },
      Effect.fn("Organisations.addPortRange")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const { fromPort, toPort } = range;
        const refused = (reason: string) =>
          Conflict.make({ code: "port_range_overlap", detail: reason });
        const problem = rangeProblem(range, nodePorts);
        if (problem !== null) return yield* refused(problem);
        const overlapping = yield* sql`
          SELECT id FROM port_range
          WHERE released_at IS NULL AND from_port <= ${toPort} AND to_port >= ${fromPort}
        `.pipe(Rows.ids);
        if (overlapping.length > 0) {
          return yield* refused(
            "Some ports are assigned to another organisation. Choose a different range.",
          );
        }
        const id = yield* Ids.make("rng");
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO port_range (id, organisation_id, from_port, to_port, created_at)
          VALUES (${id}, ${proof.targets.org}, ${fromPort}, ${toPort}, ${now})
        `;
        const added: Access.PortRange = {
          id,
          organisationId: proof.targets.org,
          fromPort,
          toPort,
        };
        const revision = yield* bumpRevision(proof.targets.org, now);
        return {
          result: added,
          events: [changed(Access.orgScope(proof.targets.org), proof.targets.org, revision, now)],
        };
      }),
    );

  const releasePortRange: Shape["releasePortRange"] = (principal, org, range) =>
    authorizer.run(
      principal,
      "org.releasePortRange",
      { org, resource: range },
      Effect.fn("Organisations.releasePortRange")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const { org, resource } = proof.targets;
        const claimed = yield* sql`
          SELECT count(*) AS count FROM port_range r
          JOIN port_claim c ON c.host_port BETWEEN r.from_port AND r.to_port
          JOIN unit_port p ON p.id = c.port_id
          JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
          JOIN project j ON j.id = u.project_id AND j.organisation_id = ${org}
          WHERE r.id = ${resource} AND r.organisation_id = ${org} AND r.released_at IS NULL
        `.pipe(Rows.count);
        if (claimed > 0) {
          return yield* Conflict.make({
            code: "port_range_in_use",
            detail: `Servers still publish ${claimed} ports from this range.`,
          });
        }
        yield* sql`
          UPDATE port_range SET released_at = ${now}
          WHERE id = ${resource} AND organisation_id = ${org} AND released_at IS NULL
          RETURNING id
        `.pipe(Rows.orNotFound(resource));
        const revision = yield* bumpRevision(org, now);
        return {
          result: undefined,
          events: [changed(Access.orgScope(org), org, revision, now)],
        };
      }),
    );

  const setPortRanges: Shape["setPortRanges"] = (principal, org, input) =>
    authorizer.run(
      principal,
      "org.setPortRanges",
      { org },
      Effect.fn("Organisations.setPortRanges")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = proof.targets.org;
        const before = yield* fetchOne(target);
        if (input.revision !== before.revision) {
          return yield* staleRevision(target, input.revision);
        }
        const wanted = Arr.sort(
          input.ranges,
          Order.mapInput(Order.Number, (range: Span) => range.fromPort),
        );
        const held = yield* sql`
          SELECT id, organisation_id, from_port, to_port FROM port_range WHERE released_at IS NULL
        `.pipe(Rows.all(RangeRow), Effect.map(Arr.map(rangeOf)));
        const mine = Arr.filter(held, (range) => range.organisationId === target);
        const others = Arr.filter(held, (range) => range.organisationId !== target);
        const claimed = yield* claimedBy(target);
        const refusal = rangesRefusal(wanted, { nodePorts, others, claimed });
        if (refusal !== null) return yield* Conflict.make(refusal);
        const now = yield* Clock.currentTimeMillis;
        const { dropped, added } = yield* replaceRanges(target, mine, wanted, claimed, now);
        if (dropped.length === 0 && added.length === 0) return { result: before, events: [] };
        yield* bumpRevision(target, now);
        const current = yield* fetchOne(target);
        return {
          result: current,
          events: [changed(Access.orgScope(target), target, current.revision, now)],
        };
      }),
    );

  const list: Shape["list"] = (principal) =>
    authorizer.read(principal, (viewer) =>
      fetch(
        viewer.organisationsSeen === "all" ? "all" : Arr.fromIterable(viewer.organisationsSeen),
      ),
    );

  const get: Shape["get"] = (principal, org) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("org.read", { org }), fetchOne(org)),
    );

  return Organisations.of({
    create,
    update,
    delete: remove,
    setBudget,
    setRecipePolicy,
    addPortRange,
    releasePortRange,
    setPortRanges,
    list,
    get,
  });
});

export const layer = (options: Options = {}) =>
  Layer.effect(Organisations, make).pipe(
    Layer.provideMerge(
      Layer.succeed(
        NodePorts,
        options.allocoPort === undefined ? GATEWAY_PORTS : [...GATEWAY_PORTS, options.allocoPort],
      ),
    ),
  );
