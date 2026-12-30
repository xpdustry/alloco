import { Access, Catalog, Ids } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer, type Viewer } from "#access/Authorizer.ts";
import { actorKey, type Principal } from "#access/PrincipalLoader.ts";
import { endAccess } from "#access/Shares.ts";
import * as Writes from "#access/Writes.ts";
import { iconsOf } from "#recipes/Recipes.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AddressPool from "./AddressPool.ts";
import * as Environment from "./Environment.ts";
import { ProjectNetworks } from "./ProjectNetworks.ts";
import { fleetUnits } from "./UnitRows.ts";

const LookJson = Schema.fromJsonString(Catalog.ProjectLook);
const encodeLook = Schema.encodeEffect(LookJson);

const ProjectRow = Schema.Struct({
  ...Catalog.Project.fields,
  look: Schema.NullOr(LookJson),
  createdAt: Schema.DateTimeUtcFromMillis,
});

const selectProjects = (where: ReturnType<Query["and"]>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, organisation_id AS organisationId, name, look_json AS look, subnet, revision,
        created_at AS createdAt
      FROM project WHERE deleted_at IS NULL AND ${where} ORDER BY name
    `.pipe(Rows.all(ProjectRow)),
  );

export const fetchProject = (id: Ids.ProjectId) =>
  ReadSql.use((sql) => selectProjects(sql.and([sql`id = ${id}`]))).pipe(
    Effect.flatMap(Rows.firstOr(() => NotFound.make({ resource: id }))),
  );

const FencedRow = Schema.Struct({ value: Schema.String });

/** Addresses starting with `network` that a gateway route may still lead to, until Caddy drops it. */
export const fencedAddresses = (network: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT value FROM gateway_fence WHERE kind = 'address' AND value GLOB ${`${network}.*`}
    `.pipe(Rows.all(FencedRow), Effect.map(Arr.map(({ value }) => value))),
  );

export const waitingOnGateway = (count: number) =>
  count === 0
    ? ""
    : ` ${count} ${count === 1 ? "waits" : "wait"} for old gateway routes to be removed. Ask your node admin to check the gateway.`;

const SubnetRow = Schema.Struct({ subnet: Schema.String, live: Schema.BooleanFromBit });

/** The first `/24` of `pool` no project has, no route leads into and no bridge holds. */
const freeSubnet = Effect.fn("Projects.freeSubnet")(function* (
  pool: AddressPool.Pool,
  /** None while the engine does not answer: then every deleted project may still hold its own. */
  bridged: Option.Option<ReadonlySet<string>>,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`SELECT subnet, deleted_at IS NULL AS live FROM project`.pipe(
    Rows.all(SubnetRow),
  );
  const subnetsOf = (live: boolean) =>
    new Set(rows.filter((row) => row.live === live).map(({ subnet }) => subnet));
  const addresses = yield* fencedAddresses(AddressPool.networkOf(pool));
  const fenced = new Set(addresses.map((address) => address.replace(/\d+$/u, "0/24")));
  const held = Option.getOrElse(bridged, () => subnetsOf(false));
  const taken = subnetsOf(true);
  const slots = Arr.range(AddressPool.FIRST_SLOT, AddressPool.LAST_SLOT);
  const left = slots
    .map((slot) => AddressPool.subnetOf(pool, slot))
    .filter((subnet) => !taken.has(subnet));
  const free = left.find((subnet) => !fenced.has(subnet) && !held.has(subnet));
  if (free !== undefined) return free;
  const waiting = left.filter((subnet) => fenced.has(subnet)).length;
  const inUse = left.length - waiting;
  const holders = Option.isNone(bridged)
    ? ` The engine is not answering, so ${inUse} from deleted projects cannot be checked.`
    : ` Containers of deleted projects still use ${inUse}.`;
  return yield* Conflict.make({
    code: "subnet_exhausted",
    detail: `No network is available on this node.${waitingOnGateway(waiting)}${inUse === 0 ? "" : holders}`,
  });
});

const LeftRow = Schema.Struct({
  servers: Schema.Int,
  volumes: Schema.Int,
  backups: Schema.Int,
  operations: Schema.Int,
});

/** Backups outlive their volumes, and an unfinished operation may still write to the project. */
const refuseNotEmpty = Effect.fn("Projects.refuseNotEmpty")(function* (id: Ids.ProjectId) {
  const sql = yield* ReadSql;
  const left = yield* sql`
    SELECT
      (SELECT count(*) FROM unit WHERE project_id = ${id} AND deleted_at IS NULL) AS servers,
      (SELECT count(*) FROM volume WHERE project_id = ${id} AND deleted_at IS NULL) AS volumes,
      (SELECT count(*) FROM backup WHERE project_id = ${id}) AS backups,
      (SELECT count(*) FROM operation WHERE scope = ${Access.projectScope(id)}
        AND finished_at IS NULL AND kind IN ('volume.backup', 'volume.restore', 'build'))
        AS operations
  `.pipe(Rows.one(LeftRow));
  const counted = (count: number, what: string) =>
    count === 0 ? [] : [`${count} ${what}${count === 1 ? "" : "s"}`];
  const still = [
    ...counted(left.servers, "server"),
    ...counted(left.volumes, "volume"),
    ...counted(left.backups, "backup"),
    ...counted(left.operations, "unfinished backup, restore or build operation"),
  ];
  if (still.length === 0) return;
  return yield* Conflict.make({
    code: "project_not_empty",
    detail: `This project still has ${still.join(", ")}. Delete them, or let them finish, first.`,
  });
});

const isTaken = (name: string) =>
  Writes.orTaken(
    `A project named ${name} already exists in this organisation. Choose another name.`,
    "name_taken",
  );

/** Projects of `orgs` the caller reaches, if only through one of their servers. */
const visibleProjects = Effect.fn("Projects.visibleProjects")(function* (
  viewer: Viewer,
  orgs: ReadonlyArray<Ids.OrgId>,
) {
  const sql = yield* ReadSql;
  const projects = yield* selectProjects(sql.and([sql.in("organisation_id", orgs)]));
  const reached = yield* viewer.reachable(Arr.map(projects, ({ id }) => Access.projectScope(id)));
  return projects.filter(({ id }) => reached.has(Access.projectScope(id)));
});

/** Every project and server of `orgs` the caller sees, with what they may do there. */
const fleetsOf = Effect.fn("Projects.fleetsOf")(function* (
  viewer: Viewer,
  orgs: ReadonlyArray<Ids.OrgId>,
) {
  const visible = yield* visibleProjects(viewer, orgs);
  const all = yield* fleetUnits(orgs);
  const readable = yield* viewer.allowedUnits(
    "power.read",
    Arr.map(all, ({ id }) => id),
  );
  const units = all.filter(({ id }) => readable.has(id));
  const recipes = units.flatMap(({ recipeId }) => (recipeId === null ? [] : [recipeId]));
  const icons = yield* iconsOf(viewer, Arr.dedupe(recipes));
  const unitsAt = Arr.groupBy(units, ({ projectId }) => projectId);
  const scopes = Arr.map(visible, ({ id }) => Access.projectScope(id));
  const creatable = yield* viewer.allowedOn("unit.create", scopes);
  const customizable = yield* viewer.allowedOn("project.update", scopes);
  const deletable = yield* viewer.allowedOn("project.delete", scopes);
  const extensible = yield* viewer.allowedOn("project.create", orgs.map(Access.orgScope));
  return orgs.map((organisationId) => ({
    organisationId,
    canCreateProject: extensible.has(Access.orgScope(organisationId)),
    projects: visible
      .filter((project) => project.organisationId === organisationId)
      .map((project) => ({
        project,
        canCreate: creatable.has(Access.projectScope(project.id)),
        canCustomize: customizable.has(Access.projectScope(project.id)),
        canDelete: deletable.has(Access.projectScope(project.id)),
        units: (unitsAt[project.id] ?? []).map((unit) => ({
          ...unit,
          icon: unit.recipeId === null ? null : (icons.get(unit.recipeId) ?? null),
        })),
      })),
  }));
});

export const Projects = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const networks = yield* ProjectNetworks;
  const pool = yield* AddressPool.AddressPool;

  /** The subnets bridges hold, once those of deleted projects that nothing uses are removed. */
  const bridgedSubnets = Effect.gen(function* () {
    const listed = yield* networks.list;
    if (Option.isNone(listed)) return Option.none<ReadonlySet<string>>();
    const projects = yield* readDb.read(ReadSql.use((sql) => selectProjects(sql`1 = 1`)));
    const kept = yield* Effect.filter(
      listed.value,
      ({ id, project }) =>
        projects.some((live) => live.id === project)
          ? Effect.succeed(true)
          : Effect.map(networks.remove(id), (removed) => !removed),
      { concurrency: 1 },
    );
    return Option.some<ReadonlySet<string>>(new Set(kept.flatMap(({ subnets }) => subnets)));
  });

  const list = (principal: Principal, org: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.require("org.read", { org }), visibleProjects(viewer, [org])),
    );

  const fleet = (principal: Principal, org: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("org.read", { org }),
        Effect.flatMap(
          fleetsOf(viewer, [org]),
          Rows.firstOr(() => NotFound.make({ resource: org })),
        ),
      ),
    );

  const fleets = (principal: Principal, orgs: ReadonlyArray<Ids.OrgId>) =>
    authorizer.read(principal, (viewer) =>
      Effect.flatMap(viewer.allowedOn("org.read", orgs.map(Access.orgScope)), (seen) =>
        fleetsOf(
          viewer,
          Arr.dedupe(orgs).filter((org) => seen.has(Access.orgScope(org))),
        ),
      ),
    );

  const get = (principal: Principal, project: Ids.ProjectId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.reached(Access.projectScope(project)), fetchProject(project)),
    );

  const create = (principal: Principal, org: Ids.OrgId, { name }: { readonly name: string }) =>
    Effect.flatMap(bridgedSubnets, (bridged) =>
      authorizer.run(
        principal,
        "project.create",
        { org },
        Effect.fn("Projects.create")(function* ({ actor }) {
          const sql = yield* WriteSql;
          const id = yield* Ids.make("prj");
          const now = yield* Clock.currentTimeMillis;
          const subnet = yield* freeSubnet(pool, bridged);
          yield* sql`
            INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
            VALUES (${id}, ${org}, ${name}, ${subnet}, ${now}, ${now})
          `.pipe(isTaken(name));
          const created = yield* fetchProject(id);
          const { revision } = created;
          const changed = yield* Writes.changed("project", Access.orgScope(org), id, revision);
          const filed = yield* Writes.file({
            actor: actorKey(actor),
            home: org,
            project: id,
            verb: "project.created",
            detail: { name },
          });
          return { result: created, events: [changed, filed] };
        }),
      ),
    );

  const update = (
    principal: Principal,
    project: Ids.ProjectId,
    input: {
      readonly name: string;
      /** Left out to keep it; `null` clears it. */
      readonly look?: Catalog.ProjectLook | null;
      readonly revision: number;
    },
  ) =>
    authorizer.run(
      principal,
      "project.update",
      { project },
      Effect.fn("Projects.update")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const { look: before, name: from, ...current } = yield* fetchProject(project);
        if (input.revision !== current.revision) {
          return yield* Writes.stale("The project", input.revision);
        }
        const look = input.look === undefined ? before : input.look;
        const json = look === null ? null : yield* Effect.orDie(encodeLook(look));
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE project SET name = ${input.name}, look_json = ${json}, revision = revision + 1,
            updated_at = ${now}
          WHERE id = ${project}
        `.pipe(isTaken(input.name));
        const updated = yield* fetchProject(project);
        const scope = Access.projectScope(project);
        const changed = yield* Writes.changed("project", scope, project, updated.revision);
        if (updated.name === from) return { result: updated, events: [changed] };
        const filed = yield* Writes.file({
          actor: actorKey(actor),
          home: current.organisationId,
          project,
          verb: "project.renamed",
          detail: { from, to: updated.name },
          scope,
        });
        // Its servers' `ALLOCO_PROJECT` changes with it.
        const renamed = yield* Environment.projectChanges(project);
        return { result: updated, events: [changed, ...renamed, filed] };
      }),
    );

  const remove = (principal: Principal, project: Ids.ProjectId) =>
    authorizer.run(
      principal,
      "project.delete",
      { project },
      Effect.fn("Projects.delete")(function* ({ actor }) {
        const sql = yield* WriteSql;
        const { name, organisationId: org } = yield* fetchProject(project);
        yield* refuseNotEmpty(project);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`DELETE FROM pin WHERE project_id = ${project}`;
        const [rights, alerts] = yield* EndedAlerts.during(
          Effect.andThen(
            sql`UPDATE project SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${project}`,
            endAccess(
              { scope: Access.projectScope(project), id: project },
              { actor: actorKey(actor), org },
            ),
          ),
        );
        // No server is left to run its build images: the next cleanup takes them.
        yield* sql`
          UPDATE build SET image_removed_at = ${now}
          WHERE project_id = ${project} AND outcome = 'succeeded' AND image_removed_at IS NULL
        `;
        const deleted = resourceDeleted({
          scope: Access.orgScope(org),
          resourceId: project,
          now,
        });
        const filed = yield* Writes.file({
          actor: actorKey(actor),
          home: org,
          project,
          verb: "project.deleted",
          detail: { name },
        });
        return { result: undefined, events: [...rights, ...alerts, deleted, filed] };
      }),
    );

  return { fleet, fleets, list, get, create, update, delete: remove };
});
