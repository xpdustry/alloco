import { Access, type Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
  type Seen,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { resourceChanged, resourceDeleted } from "#events/Drafts.ts";
import { NotFound, Conflict, type StoreFailure } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import { ProjectNetworks } from "./ProjectNetworks.ts";
import { endScope } from "./Scopes.ts";

interface Shape {
  /** Lists projects in `org` reachable by the caller (directly or via a child unit). */
  readonly list: (
    principal: Principal,
    org: Ids.OrgId,
  ) => Effect.Effect<Seen<ReadonlyArray<Catalog.Project>>, ReadFailure<Forbidden | NotFound>>;
  readonly get: (
    principal: Principal,
    project: Ids.ProjectId,
  ) => Effect.Effect<Seen<Catalog.Project>, ReadFailure<Forbidden | NotFound>>;
  /** Allocates the first `/24` subnet free in SQLite, unfenced by Caddy, and unused by Docker bridges. */
  readonly create: (
    principal: Principal,
    org: Ids.OrgId,
    input: { readonly name: string },
    options?: RunOptions,
  ) => Effect.Effect<Catalog.Project, RunFailure<Conflict | NotFound>>;
  readonly update: (
    principal: Principal,
    project: Ids.ProjectId,
    input: { readonly name: string; readonly revision: number },
    options?: RunOptions,
  ) => Effect.Effect<Catalog.Project, RunFailure<Conflict | NotFound>>;
  /** Soft-deletes a project; fails with `Conflict` if units, volumes, backups, or active backup/restore/build ops remain. */
  readonly delete: (
    principal: Principal,
    project: Ids.ProjectId,
    options?: RunOptions,
  ) => Effect.Effect<void, RunFailure<Conflict | NotFound>>;
}

export class Projects extends Context.Service<Projects, Shape>()("alloco/catalog/Projects") {}

/** Allocates `10.42.<1..254>.0/24` (0 and 255 reserved). */
const POOL_PREFIX = "10.42";
const FIRST_SLOT = 1;
const LAST_SLOT = 254;

const subnetOf = (slot: number) => `${POOL_PREFIX}.${slot}.0/24`;
const POOL_SUBNET = /^10\.42\.(?<slot>\d{1,3})\.0\/24$/u;

export const networkOf = (subnet: string) => Str.replace(/\.0\/24$/u, "")(subnet);

/**
 * Derives the companion ULA IPv6 `/64` (`fd0a:42:0:<slot>::/64`) from a project's IPv4 `/24`.
 * Project bridges are node-local; published ports use Docker DNAT and outbound traffic masquerades.
 */
export const ipv6NetworkOf = (subnet: string) =>
  Option.map(Option.fromNullishOr(POOL_SUBNET.exec(subnet)?.groups?.["slot"]), (slot) => {
    const prefix = `fd0a:42:0:${Number(slot).toString(16)}`;
    return { subnet: `${prefix}::/64`, gateway: `${prefix}::1` };
  });

const ProjectRow = Schema.Struct({
  id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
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
  subnet: row.subnet,
  revision: row.revision,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

const selectProjects = (where: ReturnType<SqlClient.SqlClient["and"]>) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT id, organisation_id, name, subnet, revision, created_at FROM projects
      WHERE deleted_at IS NULL AND ${where} ORDER BY name
    `.pipe(Rows.all(ProjectRow), Effect.map(Arr.map(projectOf))),
  );

export const fetchProject = (id: Ids.ProjectId) =>
  SqlClient.SqlClient.use((sql) => selectProjects(sql.and([sql`id = ${id}`]))).pipe(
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
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT value FROM gateway_fences WHERE kind = 'address'
      AND ${network === null ? sql`1 = 1` : sql`value GLOB ${`${network}.*`}`}
  `.pipe(Rows.all(ValueRow));
  return Arr.map(rows, (row) => row.value);
});

export const waitingOnGateway = (count: number) =>
  count === 0
    ? ""
    : ` ${count} ${count === 1 ? "waits" : "wait"} for old gateway routes to be removed. Ask your node admin to check the gateway.`;

type Held = Option.Option<ReadonlySet<string>>;

const freeSlot = Effect.fn("Projects.freeSlot")(function* (held: Held) {
  const sql = yield* SqlClient.SqlClient;
  const live = yield* sql`SELECT subnet FROM projects WHERE deleted_at IS NULL`.pipe(
    Rows.all(SubnetRow),
  );
  const fencedRows = yield* fencedAddresses(null);
  const fenced = new Set(Arr.map(fencedRows, slotOf));
  // If Docker is offline, conservatively treat all deleted projects' subnets as still bridged.
  const bridged = Option.isSome(held)
    ? held.value
    : yield* sql`SELECT subnet FROM projects WHERE deleted_at IS NOT NULL`.pipe(
        Rows.all(SubnetRow),
        Effect.map((rows) => new Set(Arr.map(rows, (row) => row.subnet))),
      );
  const taken = new Set(Arr.map(live, (row) => row.subnet));
  const free = (n: number) =>
    !taken.has(subnetOf(n)) && !fenced.has(n) && !bridged.has(subnetOf(n));
  const slot = Arr.findFirst(Arr.range(FIRST_SLOT, LAST_SLOT), free);
  if (slot._tag === "None") {
    const others = Arr.filter(Arr.range(FIRST_SLOT, LAST_SLOT), (n) => !taken.has(subnetOf(n)));
    const docker = Arr.filter(others, (n) => !fenced.has(n) && bridged.has(subnetOf(n))).length;
    const unread = Option.isNone(held) && docker > 0;
    return yield* Conflict.make({
      code: "subnet_exhausted",
      detail:
        `No network is available on this node.` +
        waitingOnGateway(Arr.filter(others, (n) => fenced.has(n)).length) +
        (docker === 0
          ? ""
          : unread
            ? ` Docker isn't answering, so ${docker} from deleted projects can't be checked.`
            : ` Docker still has ${docker} in use by containers of deleted projects.`),
    });
  }
  return slot.value;
});

const refuseTakenName = Effect.fn("Projects.refuseTakenName")(function* (
  org: Ids.OrgId,
  name: string,
  except: Ids.ProjectId | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const taken = yield* sql`
    SELECT id FROM projects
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

  /** Removes idle bridges belonging to deleted projects and returns the remaining bridged subnets. */
  const bridgedSubnets: Effect.Effect<Held, StoreFailure> = Effect.gen(function* () {
    const listed = yield* networks.list;
    if (Option.isNone(listed)) return Option.none();
    const projects = Arr.dedupe(Arr.map(listed.value, (bridge) => bridge.project));
    const live = new Set(
      projects.length === 0
        ? []
        : yield* readDb.read(
            SqlClient.SqlClient.use((sql) =>
              sql`
                SELECT id FROM projects WHERE deleted_at IS NULL AND ${sql.in("id", projects)}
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

  const list: Shape["list"] = (principal, org) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* viewer.require("org.read", { org });
        const projects = yield* selectProjects(sql.and([sql`organisation_id = ${org}`]));
        return yield* Effect.filter(projects, (project) =>
          Effect.map(viewer.reach(Access.projectScope(project.id)), (reach) => reach !== "none"),
        );
      }),
    );

  const get: Shape["get"] = (principal, project) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(viewer.reached(Access.projectScope(project)), fetchProject(project)),
    );

  const create: Shape["create"] = (principal, org, input, options) =>
    Effect.flatMap(bridgedSubnets, (held) =>
      authorizer.run(
        principal,
        "project.create",
        { org },
        input,
        Effect.fn("Projects.create")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const target = proof.targets.org;
          yield* refuseTakenName(target, input.name, null);
          const id = yield* Ids.make("prj");
          const now = yield* Clock.currentTimeMillis;
          const slot = yield* freeSlot(held);
          const subnet = subnetOf(slot);
          yield* sql`
          INSERT INTO projects (id, organisation_id, name, subnet, created_at, updated_at)
          VALUES (${id}, ${target}, ${input.name}, ${subnet}, ${now}, ${now})
        `;
          const created = yield* fetchProject(id);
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
            ],
          };
        }),
        options,
      ),
    );

  const update: Shape["update"] = (principal, project, input, options) =>
    authorizer.run(
      principal,
      "project.update",
      { project },
      input,
      Effect.fn("Projects.update")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const current = yield* fetchProject(proof.targets.project);
        if (input.revision !== current.revision) {
          return yield* Conflict.make({
            code: "stale_revision",
            detail: `The project changed (revision ${current.revision}, requested ${input.revision}). Reload and retry.`,
          });
        }
        yield* refuseTakenName(current.organisationId, input.name, current.id);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE projects SET name = ${input.name}, revision = revision + 1, updated_at = ${now}
          WHERE id = ${current.id}
        `;
        const updated = yield* fetchProject(current.id);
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
          ],
        };
      }),
      options,
    );

  const remove: Shape["delete"] = (principal, project, options) =>
    authorizer.run(
      principal,
      "project.delete",
      { project },
      {},
      Effect.fn("Projects.delete")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const target = yield* fetchProject(proof.targets.project);
        const units = yield* sql`
          SELECT count(*) AS count FROM units WHERE project_id = ${target.id} AND deleted_at IS NULL
        `.pipe(Rows.count);
        const volumes = yield* sql`
          SELECT count(*) AS count FROM volumes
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
          SELECT count(*) AS count FROM backups WHERE project_id = ${target.id}
        `.pipe(Rows.count);
        const unfinished = yield* sql`
          SELECT count(*) AS count FROM operations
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
        yield* sql`UPDATE projects SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${target.id}`;
        // Mark succeeded build images eligible for cleanup now that no unit in the project remains.
        yield* sql`
          UPDATE builds SET image_removed_at = ${now}
          WHERE project_id = ${target.id} AND outcome = 'succeeded' AND image_removed_at IS NULL
        `;
        const rights = yield* endScope(
          authorizer,
          { scope: Access.projectScope(target.id), id: target.id },
          now,
        );
        return {
          result: undefined,
          events: [
            ...rights,
            resourceDeleted({
              scope: Access.orgScope(target.organisationId),
              resourceId: target.id,
              now,
            }),
          ],
        };
      }),
      options,
    );

  return Projects.of({ list, get, create, update, delete: remove });
});

export const layer = Layer.effect(Projects, make);
