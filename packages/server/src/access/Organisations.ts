import { Access, Ids } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Authorizer, rightsChanged, type Viewer } from "./Authorizer.ts";
import { actorKey, type Principal } from "./PrincipalLoader.ts";
import { endAccess } from "./Shares.ts";
import * as Writes from "./Writes.ts";

export interface Options {
  /** The port alloco listens on. */
  readonly allocoPort?: number | undefined;
  readonly gatewayPorts?: ReadonlyArray<number> | undefined;
}

const GATEWAY_PORTS: ReadonlyArray<number> = [80, 443];

/** Host ports the node keeps for itself: the gateway's and alloco's own. */
export const NodePorts = Context.Reference<ReadonlyArray<number>>("alloco/access/NodePorts", {
  defaultValue: () => GATEWAY_PORTS,
});

const OrganisationRow = Schema.Struct({
  ...Access.Organisation.fields,
  budget: Schema.fromJsonString(Access.Budget),
  recipePolicy: Schema.fromJsonString(
    Schema.Struct({ ...Access.RecipePolicy.fields, recipesOnly: Schema.BooleanFromBit }),
  ),
  portRanges: Schema.fromJsonString(Schema.Array(Access.PortRange)),
  createdAt: Schema.DateTimeUtcFromMillis,
});

const fetch = (ids: "all" | ReadonlySet<Ids.OrgId>) =>
  ReadSql.use(
    (sql) => sql`
      SELECT o.id, o.name, o.revision, o.created_at AS createdAt,
        json_object('cpuMillis', o.budget_cpu_millis,
          'memoryMiB', o.budget_memory_bytes / 1048576,
          'diskMiB', o.budget_disk_bytes / 1048576) AS budget,
        json_object('recipesOnly', o.recipes_only,
          'allowedRecipeIds', json(CASE WHEN o.allowed_recipe_ids_json IS NOT NULL THEN (
            SELECT json_group_array(value) FROM json_each(o.allowed_recipe_ids_json)
            WHERE value IN (SELECT id FROM recipe WHERE deleted_at IS NULL)
          ) END)) AS recipePolicy,
        (SELECT json_group_array(json_object('id', r.id, 'organisationId', r.organisation_id,
            'fromPort', r.from_port, 'toPort', r.to_port) ORDER BY r.from_port)
          FROM port_range r WHERE r.organisation_id = o.id AND r.released_at IS NULL) AS portRanges
      FROM organisation o
      WHERE o.deleted_at IS NULL AND ${ids === "all" ? sql`1 = 1` : sql.in("o.id", [...ids])}
      ORDER BY o.name
    `,
  ).pipe(Rows.all(OrganisationRow));

const fetchOne = (org: Ids.OrgId) =>
  Effect.flatMap(
    fetch(new Set([org])),
    Rows.firstOr(() => NotFound.make({ resource: org })),
  );

export const visibleOrganisations = ({ organisationsSeen }: Viewer) => fetch(organisationsSeen);

const recipePolicyOf = (org: Ids.OrgId) =>
  Effect.map(fetch(new Set([org])), ([found]) => found?.recipePolicy ?? Access.OPEN_RECIPE_POLICY);

/** Refuses a server of `recipe` in an organisation that does not allow it. Runs in its commit. */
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

/** Refuses a process no recipe declares where only recipes run. Runs in its commit. */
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

export const insert = Effect.fn("Organisations.insert")(function* (organisation: {
  readonly id: Ids.OrgId;
  readonly name: string;
  readonly budget: Access.Budget;
}) {
  const sql = yield* WriteSql;
  const { id, name } = organisation;
  const now = yield* Clock.currentTimeMillis;
  const budget = Access.budgetToBytes(organisation.budget);
  yield* sql`
    INSERT INTO organisation
      (id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, created_at, updated_at)
    VALUES (${id}, ${name}, ${budget.cpuMillis}, ${budget.memoryBytes}, ${budget.diskBytes},
      ${now}, ${now})
  `.pipe(Writes.orTaken(`${name} already exists.`));
});

/** Writes `set` over `org`, unless it changed since the caller read `revision`. */
const change = Effect.fn("Organisations.change")(function* (
  org: Ids.OrgId,
  set: Statement.Fragment,
  revision?: number,
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const before = yield* fetchOne(org);
  if (revision !== undefined && before.revision !== revision) {
    return yield* Writes.stale(org, revision);
  }
  yield* sql`
    UPDATE organisation SET ${set}, revision = revision + 1, updated_at = ${now} WHERE id = ${org}
  `;
  const result = yield* fetchOne(org);
  const scope = Access.orgScope(org);
  return { result, events: [yield* Writes.changed("organisation", scope, org, result.revision)] };
});

interface Span {
  readonly fromPort: number;
  readonly toPort: number;
}

const overlaps = (a: Span, b: Span) => a.fromPort <= b.toPort && b.fromPort <= a.toPort;
const isSame = (a: Span, b: Span) => a.fromPort === b.fromPort && a.toPort === b.toPort;
const portSpan = (port: number): Span => ({ fromPort: port, toPort: port });

const portsOf = ({ fromPort, toPort }: Span) =>
  fromPort === toPort ? `Port ${fromPort}` : `Ports ${fromPort}-${toPort}`;

const ClaimRow = Schema.Struct({ port: Schema.Int });

/** The host ports servers of `org` publish. */
const publishedBy = (org: Ids.OrgId) =>
  ReadSql.use(
    (sql) => sql`
      SELECT DISTINCT c.host_port AS port FROM port_claim c
      JOIN unit_port p ON p.id = c.port_id
      JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
      JOIN project j ON j.id = u.project_id AND j.organisation_id = ${org}
      ORDER BY c.host_port
    `,
  ).pipe(Rows.all(ClaimRow), Effect.map(Arr.map(({ port }) => port)));

/** Makes `wanted` the ranges of `org`. One that stays as it was keeps its ID. */
const replaceRanges = Effect.fn("Organisations.replaceRanges")(function* (
  org: Access.Organisation,
  wanted: ReadonlyArray<Span>,
  nodePorts: ReadonlyArray<number>,
) {
  const sql = yield* WriteSql;
  const refuse = (detail: string, code: "port_range_overlap" | "port_range_in_use") =>
    Conflict.make({ code, detail });
  const others = (yield* fetch("all")).filter(({ id }) => id !== org.id);
  const taken = others.flatMap(({ portRanges }) => portRanges);
  const sorted = Arr.sort(
    wanted,
    Order.mapInput(Order.Number, (span: Span) => span.fromPort),
  );
  for (const [index, span] of sorted.entries()) {
    const words = portsOf(span);
    const next = sorted[index + 1];
    if (span.fromPort > span.toPort) {
      return yield* refuse("The range ends before it starts.", "port_range_overlap");
    }
    const own = nodePorts.filter((port) => overlaps(span, portSpan(port)));
    if (own.length > 0) {
      return yield* refuse(
        `${words}: the node itself uses ${own.join(", ")}.`,
        "port_range_overlap",
      );
    }
    if (next !== undefined && overlaps(span, next)) {
      return yield* refuse(
        `${words}: overlaps another of the organisation's ranges.`,
        "port_range_overlap",
      );
    }
    if (taken.some((other) => overlaps(other, span))) {
      return yield* refuse(
        `${words}: assigned to another organisation. Choose a different range.`,
        "port_range_overlap",
      );
    }
  }
  const published = yield* publishedBy(org.id);
  const stranded = published.filter((port) => !sorted.some((s) => overlaps(s, portSpan(port))));
  if (stranded.length > 0) {
    return yield* refuse(
      `Servers still publish these ports outside the new ranges: ${stranded.join(", ")}.`,
      "port_range_in_use",
    );
  }
  const now = yield* Clock.currentTimeMillis;
  for (const range of org.portRanges) {
    if (sorted.some((span) => isSame(span, range))) continue;
    // A trigger refuses to release a range with a published port, though a new range covers it.
    yield* published.some((port) => overlaps(range, portSpan(port)))
      ? sql`DELETE FROM port_range WHERE id = ${range.id}`
      : sql`UPDATE port_range SET released_at = ${now} WHERE id = ${range.id}`;
  }
  for (const span of sorted) {
    if (org.portRanges.some((range) => isSame(range, span))) continue;
    yield* sql`
      INSERT INTO port_range (id, organisation_id, from_port, to_port, created_at)
      VALUES (${yield* Ids.make("rng")}, ${org.id}, ${span.fromPort}, ${span.toPort}, ${now})
    `;
  }
});

const encodeRecipeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Ids.RecipeId)));

const LeftRow = Schema.Struct({
  projects: Schema.Int,
  policies: Schema.Int,
  integrations: Schema.Int,
});

export const Organisations = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const nodePorts = yield* NodePorts;

  const list = (principal: Principal) => authorizer.read(principal, visibleOrganisations);

  const get = (principal: Principal, org: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("org.read", { org }), fetchOne(org)),
    );

  const create = (
    principal: Principal,
    input: { readonly name: string; readonly budget: Access.Budget },
  ) =>
    authorizer.run(
      principal,
      "org.create",
      {},
      Effect.fn("Organisations.create")(function* () {
        const id = yield* Ids.make("org");
        yield* insert({ ...input, id });
        const created = yield* fetchOne(id);
        const { revision } = created;
        const changed = yield* Writes.changed("organisation", Access.NODE_SCOPE, id, revision);
        return { result: created, events: [changed] };
      }),
    );

  const update = (
    principal: Principal,
    org: Ids.OrgId,
    { name, revision }: { readonly name: string; readonly revision: number },
  ) =>
    authorizer.run(principal, "org.update", { org }, () =>
      ReadSql.use((sql) => change(org, sql`name = ${name}`, revision)).pipe(
        Writes.orTaken(`${name} already exists.`),
      ),
    );

  const setBudget = (principal: Principal, org: Ids.OrgId, budget: Access.BudgetUpdate) =>
    authorizer.run(principal, "org.setBudget", { org }, () =>
      ReadSql.use((sql) => {
        const { cpuMillis, diskBytes, memoryBytes } = Access.budgetToBytes(budget);
        return change(
          org,
          sql`budget_cpu_millis = ${cpuMillis}, budget_memory_bytes = ${memoryBytes},
            budget_disk_bytes = ${diskBytes}`,
          budget.revision,
        );
      }),
    );

  const setRecipePolicy = (
    principal: Principal,
    org: Ids.OrgId,
    { allowedRecipeIds, recipesOnly, revision }: Access.RecipePolicyUpdate,
  ) =>
    authorizer.run(
      principal,
      "org.setRecipePolicy",
      { org },
      Effect.fn("Organisations.setRecipePolicy")(function* () {
        const sql = yield* ReadSql;
        const allowed = allowedRecipeIds === null ? null : Arr.dedupe(allowedRecipeIds);
        const live = yield* sql`
          SELECT id FROM recipe WHERE deleted_at IS NULL AND ${sql.in("id", allowed ?? [])}
        `.pipe(Rows.ids);
        const unknown = allowed?.find((id) => !live.some((recipe) => recipe.id === id));
        if (unknown !== undefined) {
          return yield* Invalid.make({
            code: "invalid_recipe",
            detail: `${unknown} was not found.`,
          });
        }
        const json = allowed === null ? null : yield* Effect.orDie(encodeRecipeIds(allowed));
        const { events, result } = yield* change(
          org,
          sql`recipes_only = ${recipesOnly ? 1 : 0}, allowed_recipe_ids_json = ${json}`,
          revision,
        );
        const rights = yield* rightsChanged({ scope: Access.orgScope(org), resourceId: org });
        return { result, events: [...events, rights] };
      }),
    );

  /** Runs a change of ranges in the caller's commit, given those `org` has now. */
  const editRanges = Effect.fn("Organisations.editRanges")(function* (
    org: Ids.OrgId,
    edit: (held: ReadonlyArray<Access.PortRange>) => ReadonlyArray<Span>,
    revision?: number,
  ) {
    const sql = yield* ReadSql;
    const before = yield* fetchOne(org);
    if (revision !== undefined && before.revision !== revision) {
      return yield* Writes.stale(org, revision);
    }
    const wanted = edit(before.portRanges);
    yield* replaceRanges(before, wanted, nodePorts);
    const isUnchanged =
      wanted.length === before.portRanges.length &&
      wanted.every((span) => before.portRanges.some((range) => isSame(range, span)));
    return isUnchanged ? { result: before, events: [] } : yield* change(org, sql`name = name`);
  });

  /** Gives `org` host ports to publish on, that no one else and not the node itself has. */
  const addPortRange = (principal: Principal, org: Ids.OrgId, range: Span) =>
    authorizer.run(
      principal,
      "org.addPortRange",
      { org },
      Effect.fn("Organisations.addPortRange")(function* () {
        const { events, result } = yield* editRanges(org, (held) => [...held, range]);
        const added = result.portRanges.find((each) => isSame(each, range));
        if (added === undefined) return yield* Effect.die("an added port range is missing");
        return { result: added, events };
      }),
    );

  const releasePortRange = (principal: Principal, org: Ids.OrgId, range: Ids.PortRangeId) =>
    authorizer.run(
      principal,
      "org.releasePortRange",
      { org, resource: range },
      Effect.fn("Organisations.releasePortRange")(function* () {
        const { portRanges } = yield* fetchOne(org);
        if (!portRanges.some(({ id }) => id === range)) {
          return yield* NotFound.make({ resource: range });
        }
        const { events } = yield* editRanges(org, (held) => held.filter(({ id }) => id !== range));
        return { result: undefined, events };
      }),
    );

  const setPortRanges = (principal: Principal, org: Ids.OrgId, input: Access.PortRangesSet) =>
    authorizer.run(principal, "org.setPortRanges", { org }, () =>
      editRanges(org, () => input.ranges, input.revision),
    );

  /** Refuses an organisation that still has projects, backup policies or integrations. */
  const remove = (principal: Principal, org: Ids.OrgId) =>
    authorizer.run(
      principal,
      "org.delete",
      { org },
      Effect.fn("Organisations.delete")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const left = yield* sql`
          SELECT
            (SELECT count(*) FROM project
              WHERE organisation_id = ${org} AND deleted_at IS NULL) AS projects,
            (SELECT count(*) FROM backup_policy
              WHERE organisation_id = ${org} AND deleted_at IS NULL) AS policies,
            (SELECT count(*) FROM integration WHERE organisation_id = ${org}) AS integrations
        `.pipe(Rows.one(LeftRow));
        if (left.projects + left.policies + left.integrations > 0) {
          return yield* Conflict.make({
            code: "organisation_not_empty",
            detail: `This organisation is not empty. Projects: ${left.projects}, backup policies: ${left.policies}, integrations: ${left.integrations}. Delete them first.`,
          });
        }
        const scope = Access.orgScope(org);
        // Its own alerts end with it, and with its shares the waits of servers elsewhere on them.
        const [ended, alerts] = yield* EndedAlerts.during(
          Effect.andThen(
            sql`
              UPDATE organisation SET deleted_at = ${now}, updated_at = ${now}
              WHERE id = ${org} AND deleted_at IS NULL RETURNING id
            `.pipe(Rows.orNotFound(org)),
            endAccess({ scope, id: org }, { actor: actorKey(actor), org }),
          ),
        );
        yield* sql`UPDATE role SET deleted_at = ${now} WHERE organisation_id = ${org}`;
        yield* sql`
          UPDATE port_range SET released_at = ${now}
          WHERE organisation_id = ${org} AND released_at IS NULL
        `;
        const deleted = resourceDeleted({ scope, resourceId: org, now });
        return { result: undefined, events: [...ended, ...alerts, deleted] };
      }),
    );

  return {
    list,
    get,
    create,
    update,
    delete: remove,
    setBudget,
    setRecipePolicy,
    addPortRange,
    releasePortRange,
    setPortRanges,
  };
});

export const layer = ({ allocoPort, gatewayPorts = GATEWAY_PORTS }: Options = {}) =>
  Layer.succeed(NodePorts, [...gatewayPorts, ...(allocoPort === undefined ? [] : [allocoPort])]);
