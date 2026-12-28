import { Access, Catalog, type Events, type HistoryVerbs, Ids } from "@alloco/contract";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import type { Forbidden } from "#access/AccessErrors.ts";
import type { Check, Viewer } from "#access/AccessPolicy.ts";
import { Authorizer, type ReadFailure, type RunFailure, type Seen } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { iconsOf } from "#recipes/RecipeService.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict, type StoreFailure } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AddressPool from "./AddressPool.ts";
import * as Environment from "./Environment.ts";
import { ProjectNetworks } from "./ProjectNetworks.ts";
import { endScope } from "./ScopeLookup.ts";
import { fleetUnits } from "./UnitRows.ts";

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const LookJson = Schema.fromJsonString(Catalog.ProjectLook);
const encodeLook = Schema.encodeEffect(LookJson);

/** Files a History entry under the project, announced on `scope`. */
const appendHistory = Effect.fn("Projects.appendHistory")(function* (entry: {
  readonly project: Pick<Catalog.Project, "id" | "organisationId">;
  readonly actor: PrincipalLoader.Actor;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: Readonly<Record<string, string>>;
  readonly scope: Events.EventScope;
  readonly at: number;
}) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeDetail(entry.detail));
  yield* sql`
    INSERT INTO history_entry (id, at, organisation_id, project_id, actor, verb, detail_json)
    VALUES (${id}, ${entry.at}, ${entry.project.organisationId}, ${entry.project.id},
      ${PrincipalLoader.actorKey(entry.actor)}, ${entry.verb}, ${detail})
  `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(entry.at),
    scope: entry.scope,
    resourceId: id,
    revision: null,
    data: { entryId: id },
  };
  return appended;
});

interface Shape {
  readonly fleet: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<Omit<Catalog.Fleet, "cursor">>, ReadFailure<Forbidden | NotFound>>;
  /** Lists projects in `org` reachable by the caller (directly or via a child unit). */
  readonly list: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<ReadonlyArray<Catalog.Project>>, ReadFailure<Forbidden | NotFound>>;
  readonly get: (
    principal: Principal,
    project: Ids.ProjectId,
  ) => Effect.Effect<Seen<Catalog.Project>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Allocates the first `/24` of the address pool free in SQLite, unfenced by Caddy, and unused by
   * a bridge.
   */
  readonly create: (
    principal: Principal,
    org: Ids.OrgId,
    input: { readonly name: string },
  ) => Effect.Effect<Catalog.Project, RunFailure<Conflict | NotFound>>;
  readonly update: (
    principal: Principal,
    project: Ids.ProjectId,
    input: {
      readonly name: string;
      /** Absent keeps the stored look; `null` clears it. */
      readonly look?: Catalog.ProjectLook | null;
      readonly revision: number;
    },
  ) => Effect.Effect<Catalog.Project, RunFailure<Conflict | NotFound>>;
  /** Soft-deletes a project; fails with `Conflict` if units, volumes, backups, or active backup/restore/build ops remain. */
  readonly delete: (
    principal: Principal,
    project: Ids.ProjectId,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
}

export class Projects extends Context.Service<Projects, Shape>()("alloco/catalog/Projects") {}

export const networkOf = (subnet: string) => Str.replace(/\.0\/24$/u, "")(subnet);

const ProjectRow = Schema.Struct({
  id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
  look_json: Schema.NullOr(LookJson),
  subnet: Schema.String,
  revision: Schema.Int,
  created_at: Schema.Int,
});
const SubnetRow = Schema.Struct({ subnet: Schema.String });
const ValueRow = Schema.Struct({ value: Schema.String });

const projectOf = (row: typeof ProjectRow.Type): Catalog.Project => ({
  id: row.id,
  organisationId: row.organisation_id,
  name: row.name,
  look: row.look_json,
  subnet: row.subnet,
  revision: row.revision,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

const selectProjects = (where: ReturnType<Query["and"]>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, organisation_id, name, look_json, subnet, revision, created_at FROM project
      WHERE deleted_at IS NULL AND ${where} ORDER BY name
    `.pipe(Rows.all(ProjectRow), Effect.map(Arr.map(projectOf))),
  );

export const fetchProject = (id: Ids.ProjectId) =>
  ReadSql.use((sql) => selectProjects(sql.and([sql`id = ${id}`]))).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );

const slotOf = (address: string) => {
  const [, , third] = Str.split(address, ".");
  return Number(third);
};

/** Returns fenced IP addresses (optionally filtered to `network`) still withheld until Caddy clears them. */
export const fencedAddresses = Effect.fn("Projects.fencedAddresses")(function* (
  network: string | null,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT value FROM gateway_fence WHERE kind = 'address'
      AND ${network === null ? sql`1 = 1` : sql`value GLOB ${`${network}.*`}`}
  `.pipe(Rows.all(ValueRow));
  return Arr.map(rows, (row) => row.value);
});

export const waitingOnGateway = (count: number) =>
  count === 0
    ? ""
    : ` ${count} ${count === 1 ? "waits" : "wait"} for old gateway routes to be removed. Ask your node admin to check the gateway.`;

type Held = Option.Option<ReadonlySet<string>>;

const freeSlot = Effect.fn("Projects.freeSlot")(function* (pool: AddressPool.Pool, held: Held) {
  const sql = yield* ReadSql;
  const live = yield* sql`SELECT subnet FROM project WHERE deleted_at IS NULL`.pipe(
    Rows.all(SubnetRow),
  );
  const subnetOf = (slot: number) => AddressPool.subnetOf(pool, slot);
  const fencedRows = yield* fencedAddresses(AddressPool.networkOf(pool));
  const fenced = new Set(Arr.map(fencedRows, slotOf));
  // If the engine is offline, conservatively treat all deleted projects' subnets as still bridged.
  const bridged = Option.isSome(held)
    ? held.value
    : yield* sql`SELECT subnet FROM project WHERE deleted_at IS NOT NULL`.pipe(
        Rows.all(SubnetRow),
        Effect.map((rows) => new Set(Arr.map(rows, (row) => row.subnet))),
      );
  const taken = new Set(Arr.map(live, (row) => row.subnet));
  const free = (n: number) =>
    !taken.has(subnetOf(n)) && !fenced.has(n) && !bridged.has(subnetOf(n));
  const slots = Arr.range(AddressPool.FIRST_SLOT, AddressPool.LAST_SLOT);
  const slot = Arr.findFirst(slots, free);
  if (slot._tag === "None") {
    const others = Arr.filter(slots, (n) => !taken.has(subnetOf(n)));
    const inUse = Arr.filter(others, (n) => !fenced.has(n) && bridged.has(subnetOf(n))).length;
    const unread = Option.isNone(held) && inUse > 0;
    return yield* Conflict.make({
      code: "subnet_exhausted",
      detail:
        `No network is available on this node.` +
        waitingOnGateway(Arr.filter(others, (n) => fenced.has(n)).length) +
        (inUse === 0
          ? ""
          : unread
            ? ` The engine is not answering, so ${inUse} from deleted projects cannot be checked.`
            : ` Containers of deleted projects still use ${inUse}.`),
    });
  }
  return slot.value;
});

const refuseTakenName = Effect.fn("Projects.refuseTakenName")(function* (
  org: Ids.OrgId,
  name: string,
  except: Ids.ProjectId | null,
) {
  const sql = yield* ReadSql;
  const taken = yield* sql`
    SELECT id FROM project
    WHERE organisation_id = ${org} AND name = ${name} AND deleted_at IS NULL AND id IS NOT ${except}
  `.pipe(Rows.ids);
  if (taken.length > 0) {
    return yield* Conflict.make({
      code: "name_taken",
      detail: `A project named ${name} already exists in this organisation. Choose another name.`,
    });
  }
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const networks = yield* ProjectNetworks;
  const pool = yield* AddressPool.AddressPool;

  /** Removes idle bridges belonging to deleted projects and returns the remaining bridged subnets. */
  const bridgedSubnets: Effect.Effect<Held, StoreFailure> = Effect.gen(function* () {
    const listed = yield* networks.list;
    if (Option.isNone(listed)) return Option.none();
    const projects = Arr.dedupe(Arr.map(listed.value, (bridge) => bridge.project));
    const live = new Set(
      projects.length === 0
        ? []
        : yield* readDb.read(
            ReadSql.use((sql) =>
              sql`
                SELECT id FROM project WHERE deleted_at IS NULL AND ${sql.in("id", projects)}
              `.pipe(Rows.ids, Effect.map(Arr.map((row) => row.id))),
            ),
          ),
    );
    const kept = yield* Effect.filter(
      listed.value,
      (bridge) =>
        live.has(bridge.project)
          ? Effect.succeed(true)
          : Effect.map(networks.remove(bridge.id), (removed) => !removed),
      { concurrency: 1 },
    );
    return Option.some(new Set(Arr.flatMap(kept, (bridge) => bridge.subnets)));
  });

  const visibleProjects = Effect.fn("Projects.visibleProjects")(function* (
    viewer: Viewer,
    org: Ids.OrgId,
  ) {
    const sql = yield* ReadSql;
    yield* viewer.require("org.read", { org });
    const projects = yield* selectProjects(sql.and([sql`organisation_id = ${org}`]));
    return yield* Effect.filter(projects, (project) =>
      Effect.map(viewer.reach(Access.projectScope(project.id)), (reach) => reach !== "none"),
    );
  });

  const list: Shape["list"] = (principal, org) =>
    authorizer.read(principal, (viewer) => visibleProjects(viewer, org));

  const fleet: Shape["fleet"] = (principal, org) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const projects = yield* visibleProjects(viewer, org);
        const allows = (check: Check) =>
          Effect.map(viewer.decide(check), ({ status }) => status === "allow");
        const canCreateProject = yield* allows({ action: "project.create", targets: { org } });
        const units = yield* fleetUnits(org);
        const readable = yield* Effect.filter(units, ({ id }) =>
          allows({ action: "power.read", targets: { unit: id } }),
        );
        const icons = yield* iconsOf(
          viewer,
          Arr.dedupe(readable.flatMap(({ recipeId }) => (recipeId === null ? [] : [recipeId]))),
        );
        const grouped = Arr.groupBy(readable, ({ projectId }) => projectId);
        const entries = yield* Effect.forEach(
          projects,
          Effect.fnUntraced(function* (project) {
            const targets = { project: project.id };
            const canCreate = yield* allows({ action: "unit.create", targets });
            const canCustomize = yield* allows({ action: "project.update", targets });
            return {
              project,
              canCreate,
              canCustomize,
              units: (grouped[project.id] ?? []).map((unit) => ({
                ...unit,
                icon: unit.recipeId === null ? null : (icons.get(unit.recipeId) ?? null),
              })),
            };
          }),
          { concurrency: 1 },
        );
        return { canCreateProject, projects: entries };
      }),
    );

  const get: Shape["get"] = (principal, project) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.reached(Access.projectScope(project)), fetchProject(project)),
    );

  const create: Shape["create"] = (principal, org, input) =>
    Effect.flatMap(bridgedSubnets, (held) =>
      authorizer.run(
        principal,
        "project.create",
        { org },
        Effect.fn("Projects.create")(function* (proof) {
          const sql = yield* WriteSql;
          const target = proof.targets.org;
          yield* refuseTakenName(target, input.name, null);
          const id = yield* Ids.make("prj");
          const now = yield* Clock.currentTimeMillis;
          const slot = yield* freeSlot(pool, held);
          const subnet = AddressPool.subnetOf(pool, slot);
          yield* sql`
          INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
          VALUES (${id}, ${target}, ${input.name}, ${subnet}, ${now}, ${now})
        `;
          const created = yield* fetchProject(id);
          const filed = yield* appendHistory({
            project: created,
            actor: proof.actor,
            verb: "project.created",
            detail: { name: created.name },
            scope: Access.orgScope(target),
            at: now,
          });
          return {
            result: created,
            events: [
              resourceChanged({
                scope: Access.orgScope(target),
                resourceId: id,
                revision: created.revision,
                kind: "project",
                now,
              }),
              filed,
            ],
          };
        }),
      ),
    );

  const update: Shape["update"] = (principal, project, input) =>
    authorizer.run(
      principal,
      "project.update",
      { project },
      Effect.fn("Projects.update")(function* (proof) {
        const sql = yield* WriteSql;
        const current = yield* fetchProject(proof.targets.project);
        if (input.revision !== current.revision) {
          return yield* Conflict.make({
            code: "stale_revision",
            detail: `The project changed (revision ${current.revision}, requested ${input.revision}). Reload and retry.`,
          });
        }
        yield* refuseTakenName(current.organisationId, input.name, current.id);
        const look = input.look === undefined ? current.look : input.look;
        const lookJson = look === null ? null : yield* Effect.orDie(encodeLook(look));
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE project
          SET name = ${input.name}, look_json = ${lookJson}, revision = revision + 1, updated_at = ${now}
          WHERE id = ${current.id}
        `;
        const updated = yield* fetchProject(current.id);
        const filed =
          updated.name === current.name
            ? []
            : [
                yield* appendHistory({
                  project: current,
                  actor: proof.actor,
                  verb: "project.renamed",
                  detail: { from: current.name, to: updated.name },
                  scope: Access.projectScope(current.id),
                  at: now,
                }),
              ];
        const changes =
          updated.name === current.name ? [] : yield* Environment.projectChanges(current.id, now);
        return {
          result: updated,
          events: [
            resourceChanged({
              scope: Access.projectScope(current.id),
              resourceId: current.id,
              revision: updated.revision,
              kind: "project",
              now,
            }),
            ...changes,
            ...filed,
          ],
        };
      }),
    );

  const remove: Shape["delete"] = (principal, project) =>
    authorizer.run(
      principal,
      "project.delete",
      { project },
      Effect.fn("Projects.delete")(function* (proof) {
        const sql = yield* WriteSql;
        const target = yield* fetchProject(proof.targets.project);
        const units = yield* sql`
          SELECT count(*) AS count FROM unit WHERE project_id = ${target.id} AND deleted_at IS NULL
        `.pipe(Rows.count);
        const volumes = yield* sql`
          SELECT count(*) AS count FROM volume
          WHERE project_id = ${target.id} AND deleted_at IS NULL
        `.pipe(Rows.count);
        if (units > 0 || volumes > 0) {
          return yield* Conflict.make({
            code: "project_not_empty",
            detail: `This project contains ${units} servers and ${volumes} volumes. Delete them first.`,
          });
        }
        // Backups outlive their volumes, and unfinished ops may still write to the project.
        const backups = yield* sql`
          SELECT count(*) AS count FROM backup WHERE project_id = ${target.id}
        `.pipe(Rows.count);
        const unfinished = yield* sql`
          SELECT count(*) AS count FROM operation
          WHERE scope = ${Access.projectScope(target.id)} AND finished_at IS NULL
            AND kind IN ('volume.backup', 'volume.restore', 'build')
        `.pipe(Rows.count);
        if (backups > 0 || unfinished > 0) {
          const left = [
            ...(backups === 0 ? [] : [`${backups} ${backups === 1 ? "backup" : "backups"}`]),
            ...(unfinished === 0
              ? []
              : [
                  `${unfinished} unfinished backup, restore or build ${unfinished === 1 ? "operation" : "operations"}`,
                ]),
          ];
          return yield* Conflict.make({
            code: "project_not_empty",
            detail: `This project still has ${left.join(" and ")}. Delete its backups and let its operations finish first.`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* sql`DELETE FROM pin WHERE project_id = ${target.id}`;
        const [rights, alerts] = yield* EndedAlerts.during(
          Effect.andThen(
            sql`UPDATE project SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${target.id}`,
            endScope(
              { scope: Access.projectScope(target.id), id: target.id },
              { actor: PrincipalLoader.actorKey(proof.actor), org: target.organisationId },
              now,
            ),
          ),
        );
        // Mark succeeded build images eligible for cleanup now that no unit in the project remains.
        yield* sql`
          UPDATE build SET image_removed_at = ${now}
          WHERE project_id = ${target.id} AND outcome = 'succeeded' AND image_removed_at IS NULL
        `;
        const filed = yield* appendHistory({
          project: target,
          actor: proof.actor,
          verb: "project.deleted",
          detail: { name: target.name },
          scope: Access.orgScope(target.organisationId),
          at: now,
        });
        return {
          result: undefined,
          events: [
            ...rights,
            ...alerts,
            resourceDeleted({
              scope: Access.orgScope(target.organisationId),
              resourceId: target.id,
              now,
            }),
            filed,
          ],
        };
      }),
    );

  return Projects.of({ fleet, list, get, create, update, delete: remove });
});

export const layer = Layer.effect(Projects, make);
