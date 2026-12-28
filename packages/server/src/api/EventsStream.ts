/**
 * Serves `GET /v1/events` as a scoped Server-Sent Events stream.
 * Subscribes to the event bus before authorizing so no rights change slips in before the first
 * event. Each transport pull waits for in-flight commits to publish, drains queued signals, and
 * rechecks standing if the batch contains a `rights.changed` or overflow signal. Guarded event
 * families (backups, volumes, network, non-unit operations) are filtered to match REST
 * permissions, and credential expiry terminates the stream immediately regardless of pending waits.
 * A volume's or a backup's event the caller cannot read where it is filed is decided as it is
 * delivered, by the rule that lists them: whoever holds every server using a volume reaches it.
 */
import { Access, Events, IdPrefixes, Ids } from "@alloco/contract";
import { EventBus, type Signal } from "@alloco/core/events/EventBus.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { type Check, Authorizer, type Viewer } from "#access/Authorizer.ts";
import { hasPins } from "#access/PinService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { readsKeyAlert, readsPersonal } from "#ops/AlertQueries.ts";
import * as Recipes from "#recipes/RecipeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NodeBuild } from "#system/NodeBuild.ts";

import { problemResponse } from "./HttpSecurity.ts";
import { problems } from "./ProblemMap.ts";
import { EVENTS_PATH } from "./RouteNames.ts";
import { authenticate, queryOf, untilExpiry } from "./StreamAdmission.ts";
import { strayKeys } from "./UndeclaredFields.ts";

const HEARTBEAT = Duration.seconds(15);
/**
 * A stream outlives any trace a collector accepts, so nothing done per batch may join its request's:
 * rights checks start their own trace, and plain deliveries have no span.
 */
const OWN_TRACE = { root: true };
const SSE_HEADERS = { "cache-control": "no-store", "x-accel-buffering": "no" };

type StreamScope =
  | { readonly kind: "node" }
  | { readonly kind: "me" }
  | { readonly kind: "all" }
  | Access.ScopeRef;

interface StreamTarget {
  readonly scope: Events.EventScope;
  readonly resourceId: Ids.AnyId | null;
}

interface Standing {
  readonly scopes: ReadonlySet<string>;
  /** The stream's projects the caller holds something in, whose volumes they may reach. */
  readonly touched: ReadonlySet<string>;
  /** Parent scopes whose full descendant tree the caller can see, including deleted children. */
  readonly covered: ReadonlySet<string>;
  readonly target: StreamTarget;
  /** When the stream's credential ends by the clock; `null` for never. */
  readonly expiresAt: number | null;
  readonly personId: Ids.PersonId;
  /** `"all"` for a caller holding something on the node, or the organisations where it holds any access. */
  readonly organisations: "all" | ReadonlySet<Ids.OrgId>;
  readonly streamOrg: Ids.OrgId | null;
  /** `<family>@<scope>` keys for guarded event families the caller may read. */
  readonly reads: ReadonlySet<string>;
}

/** A project or unit a batch deletes, which the recheck its `rights.changed` sets off finds gone. */
interface Deletion {
  readonly commit: number;
  /** The scope its `resource.deleted` is filed under. */
  readonly parent: string;
  /**
   * Whether the caller held it until then. The standing a batch starts from is the one held just
   * before its first commit to change rights, and no later one: that may follow a revocation.
   */
  readonly held: boolean;
}

interface Ended {
  readonly deletions: ReadonlyMap<string, Deletion>;
  /** `reads` from the standing the batch starts from. */
  readonly reads: ReadonlySet<string>;
}

type Family = "backups" | "volumes" | "network" | "operations" | "builds" | "variables" | "members";

const checkOf = (family: Family, scope: Access.TenantScope): Check | undefined => {
  switch (family) {
    case "backups":
      return { action: "backup.list", targets: { scope } };
    case "network":
      return { action: "network.read", targets: { scope } };
    case "operations":
    case "volumes":
    case "variables":
      return { action: "config.read", targets: { scope } };
    case "builds": {
      const place = Access.parseScope(scope);
      return place.kind === "project"
        ? { action: "build.list", targets: { project: place.id } }
        : undefined;
    }
    case "members":
      return { action: "member.list", targets: { scope } };
  }
};

const familiesOn = (scope: Access.TenantScope): ReadonlyArray<Family> => {
  switch (Access.parseScope(scope).kind) {
    case "node":
      return [];
    case "project":
      return ["backups", "operations", "volumes", "builds", "variables"];
    case "unit":
      return ["network", "backups", "variables"];
    case "org":
      return ["network", "operations", "members"];
  }
};

const DELETED_FAMILIES: Readonly<Record<Ids.Prefix, Family | null>> = {
  alr: null,
  aud: null,
  bak: "backups",
  bld: null,
  bpl: null,
  dnr: null,
  dom: "network",
  ins: null,
  int: "network",
  inv: "members",
  mem: null,
  mfl: null,
  op: null,
  org: null,
  per: null,
  prj: null,
  prt: null,
  rcp: null,
  rcv: null,
  rng: null,
  rol: null,
  run: null,
  sbk: null,
  scv: null,
  ses: null,
  shr: null,
  spc: null,
  tok: null,
  unt: null,
  upl: null,
  val: null,
  var: null,
  vol: "volumes",
};

const isIdPrefix = (prefix: string): prefix is Ids.Prefix =>
  Object.hasOwn(DELETED_FAMILIES, prefix);

const deletedFamilyOf = (id: string | null): Family | null => {
  if (id === null) return null;
  const prefix = IdPrefixes.prefixOf(id);
  return isIdPrefix(prefix) ? DELETED_FAMILIES[prefix] : null;
};

const operationsOn = (scope: string): Family | null =>
  isScope(scope) && Access.parseScope(scope).kind !== "unit" ? "operations" : null;

const CHANGED_FAMILIES: Readonly<Record<Events.ResourceKind, Family | null>> = {
  organisation: null,
  project: null,
  unit: null,
  port: null,
  variables: "variables",
  recipe: null,
  node_health: null,
  node_identity: null,
  master_key: null,
  volume: "volumes",
  integration: "network",
  backup_policy: null,
  build: "builds",
  domain: null,
  pins: null,
  invites: "members",
};

const familyOf = (event: Events.CommittedEvent): Family | null => {
  switch (event.type) {
    case "operation.changed":
    case "alert.changed":
    case "history.appended":
      return operationsOn(event.scope);
    case "resource.changed":
      return CHANGED_FAMILIES[event.data.kind];
    case "resource.deleted":
      return deletedFamilyOf(event.resourceId);
    case "backup.changed":
      return "backups";
    case "domain.changed":
      return "network";
    case "unit.state":
    case "unit.start.failed":
    case "capabilities.invalidated":
    case "rights.changed":
      return null;
  }
};

const reads = (granted: ReadonlySet<string>, event: Events.CommittedEvent) => {
  if (event.type === "alert.changed" && event.data.kind === "master_key_not_backed_up") {
    return granted.has("masterKey@node");
  }
  const family = familyOf(event);
  return family === null || granted.has(`${family}@${event.scope}`);
};

const checksOf = (scope: string): ReadonlyArray<readonly [string, Check]> => {
  if (scope === Access.NODE_SCOPE) {
    return [["members@node", { action: "member.list", targets: { scope: Access.NODE_SCOPE } }]];
  }
  return isScope(scope)
    ? Arr.flatMap(familiesOn(scope), (family) => {
        const check = checkOf(family, scope);
        return check === undefined ? [] : [[`${family}@${scope}`, check] as const];
      })
    : [];
};

const readsOf = Effect.fnUntraced(function* (viewer: Viewer, scopes: ReadonlyArray<string>) {
  const granted = new Set<string>();
  for (const [key, check] of Arr.flatMap(scopes, checksOf)) {
    if ((yield* viewer.decide(check)).status === "allow") granted.add(key);
  }
  if (scopes.includes("node") && (yield* readsKeyAlert(viewer))) granted.add("masterKey@node");
  return granted;
});

const isScope = Schema.is(Access.TenantScope);
const IdRow = Schema.Struct({ id: Schema.String });
const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });
const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(Events.Event));

const scopeOf = (raw: string | undefined): StreamScope | undefined => {
  if (raw === "node" || raw === "me" || raw === "all") return { kind: raw };
  return raw !== undefined && isScope(raw) ? Access.parseScope(raw) : undefined;
};

/** Resolves the organisation for an event scope, including deleted resources whose rights changes still matter. */
const orgOfScope = (scope: string) =>
  ReadSql.use((sql) => {
    if (!isScope(scope)) return Effect.succeed(null);
    const ref = Access.parseScope(scope);
    switch (ref.kind) {
      case "node":
        return Effect.succeed(null);
      case "org":
        return Effect.succeed(ref.id);
      case "project":
        return sql`SELECT organisation_id FROM project WHERE id = ${ref.id}`.pipe(
          Rows.oneOption(OrgRow),
          Effect.map((row) => Option.getOrNull(Option.map(row, (found) => found.organisation_id))),
        );
      case "unit":
        return sql`
        SELECT p.organisation_id FROM unit u JOIN project p ON p.id = u.project_id
        WHERE u.id = ${ref.id}
      `.pipe(
          Rows.oneOption(OrgRow),
          Effect.map((row) => Option.getOrNull(Option.map(row, (found) => found.organisation_id))),
        );
    }
  });

const holdsIn = (organisations: Standing["organisations"], org: Ids.OrgId | null) =>
  org !== null && (organisations === "all" || organisations.has(org));

/**
 * Returns true when a rights change could affect this caller (who they see the node as, their own person, an organisation
 * they held or hold access in, or the stream's organisation), preventing cross-tenant leakage.
 * A node change concerns whoever holds every organisation: a token of theirs may follow a node
 * role without them holding it. Who stops holding every organisation lost a node membership, and
 * hears of it on their own person scope.
 */
const concerns = (
  before: Standing,
  after: Standing,
  eventScope: string,
  eventOrg: Ids.OrgId | null,
) =>
  before.personId !== after.personId ||
  eventScope === `person:${after.personId}` ||
  (eventScope === "node" && (after.target.scope === "node" || after.organisations === "all")) ||
  holdsIn(before.organisations, eventOrg) ||
  holdsIn(after.organisations, eventOrg) ||
  (eventOrg !== null && eventOrg === after.streamOrg);

const CHILD_KINDS: Readonly<Record<Ids.Prefix, "project" | "unit" | null>> = {
  alr: null,
  aud: null,
  bak: null,
  bld: null,
  bpl: null,
  dnr: null,
  dom: null,
  ins: null,
  int: null,
  inv: null,
  mem: null,
  mfl: null,
  op: null,
  org: null,
  per: null,
  prj: "project",
  prt: null,
  rcp: null,
  rcv: null,
  rng: null,
  rol: null,
  run: null,
  sbk: null,
  scv: null,
  ses: null,
  shr: null,
  spc: null,
  tok: null,
  unt: "unit",
  upl: null,
  val: null,
  var: null,
  vol: null,
};

const childOf = (id: string | null) => {
  if (id === null) return undefined;
  const prefix = IdPrefixes.prefixOf(id);
  const kind = isIdPrefix(prefix) ? CHILD_KINDS[prefix] : null;
  return kind === null ? undefined : `${kind}:${id}`;
};

/** Hides child deletion events under a parent stream unless the caller held that child until then or covers its parent. */
const hiddenDeletion = (event: Events.CommittedEvent, standing: Standing, ended: Ended) => {
  if (event.type !== "resource.deleted") return false;
  const child = childOf(event.resourceId);
  if (child === undefined) return false;
  return ended.deletions.get(child)?.held !== true && !standing.covered.has(event.scope);
};

/**
 * An alert ends with what it is filed on, in the commit that deletes it: whoever read it there
 * until then, or still covers its parent, is told, though the scope is theirs no longer.
 */
const endedWith = (
  event: Events.CommittedEvent,
  commit: number,
  standing: Standing,
  ended: Ended,
) => {
  if (event.type !== "alert.changed" || event.data.state !== "resolved") return false;
  const deletion = ended.deletions.get(event.scope);
  if (deletion?.commit !== commit) return false;
  const family = familyOf(event);
  return (
    (deletion.held && reads(ended.reads, event)) ||
    (standing.covered.has(deletion.parent) &&
      (family === null || standing.reads.has(`${family}@${deletion.parent}`)))
  );
};

const rightsCommitOf = (signal: Signal): ReadonlyArray<number> =>
  signal._tag === "event" && signal.event.type === "rights.changed" ? [signal.commit] : [];

const endedIn = (pending: ReadonlyArray<Signal>, before: Standing): Ended => {
  const first = Arr.flatMap(pending, rightsCommitOf)[0];
  const deletions = Arr.flatMap(pending, (signal): ReadonlyArray<readonly [string, Deletion]> => {
    if (signal._tag !== "event" || signal.event.type !== "resource.deleted") return [];
    const child = childOf(signal.event.resourceId);
    if (child === undefined) return [];
    const { commit } = signal;
    const held = commit === first && before.scopes.has(child);
    return [[child, { commit, parent: signal.event.scope, held }]];
  });
  return { deletions: new Map(deletions), reads: before.reads };
};

const readsChild = (viewer: Viewer, child: Access.TenantScope) => {
  const ref = Access.parseScope(child);
  const decision =
    ref.kind === "unit"
      ? viewer.decide({ action: "power.read", targets: { unit: ref.id } })
      : viewer.decide({ action: "config.read", targets: { scope: child } });
  return Effect.map(decision, ({ status }) => status === "allow");
};

const childScopes = (scope: Extract<StreamScope, { readonly kind: "org" | "project" }>) =>
  ReadSql.use((sql) =>
    (scope.kind === "org"
      ? sql`
        SELECT 'project:' || id AS id FROM project
        WHERE organisation_id = ${scope.id} AND deleted_at IS NULL
        UNION ALL
        SELECT 'unit:' || u.id FROM unit u
        JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
        WHERE p.organisation_id = ${scope.id} AND u.deleted_at IS NULL
      `
      : sql`SELECT 'unit:' || id AS id FROM unit WHERE project_id = ${scope.id} AND deleted_at IS NULL`
    ).pipe(
      Rows.all(IdRow),
      Effect.map((rows) =>
        Arr.filter(
          Arr.map(rows, (row) => row.id),
          isScope,
        ),
      ),
    ),
  );

const withChildren = Effect.fnUntraced(function* (
  viewer: Viewer,
  scope: Extract<StreamScope, { readonly kind: "org" | "project" }>,
  own: Access.TenantScope,
) {
  const candidates = yield* childScopes(scope);
  const children = yield* Effect.filter(candidates, (child) => readsChild(viewer, child));
  const parents = [own, ...Arr.filter(children, Str.startsWith("project:"))];
  const covered = yield* Effect.filter(parents, (parent) =>
    Effect.map(viewer.reach(parent), (reach) => reach === "covers"),
  );
  const projects = Arr.filter([own, ...candidates], Str.startsWith("project:"));
  const touched = yield* Effect.filter(projects, (project) =>
    Effect.map(viewer.reach(project), (reach) => reach !== "none"),
  );
  return view([own, ...children], { scope: own, resourceId: scope.id }, covered, touched);
});

const view = (
  scopes: ReadonlyArray<string>,
  target: StreamTarget,
  covered: ReadonlyArray<string> = [],
  touched: ReadonlyArray<string> = [],
) => ({ scopes, target, covered, touched });

const organisationsSeen = (viewer: Viewer) =>
  ReadSql.use((sql) => {
    const seen = viewer.organisationsSeen;
    const wanted = seen === "all" ? sql`1 = 1` : sql.in("id", Arr.fromIterable(seen));
    return sql`SELECT id FROM organisation WHERE deleted_at IS NULL AND ${wanted}`.pipe(
      Rows.all(Schema.Struct({ id: Ids.OrgId })),
      Effect.flatMap(
        Effect.filter(({ id }) =>
          Effect.map(
            viewer.decide({ action: "org.read", targets: { org: id } }),
            ({ status }) => status === "allow",
          ),
        ),
      ),
    );
  });

const visible = Effect.fnUntraced(function* (viewer: Viewer, scope: StreamScope) {
  switch (scope.kind) {
    case "node":
      yield* viewer.require("node.health.read", {});
      return view(["node"], { scope: "node", resourceId: null });
    case "me": {
      const own: Events.EventScope = `person:${viewer.actor.personId}`;
      return view([own], { scope: own, resourceId: viewer.actor.personId });
    }
    case "all": {
      const own: Events.EventScope = `person:${viewer.actor.personId}`;
      const node = yield* viewer.decide({ action: "node.health.read", targets: {} });
      const organisations = yield* organisationsSeen(viewer);
      const views = yield* Effect.forEach(
        organisations,
        ({ id }) => withChildren(viewer, { kind: "org", id }, Access.orgScope(id)),
        { concurrency: 1 },
      );
      return view(
        [
          own,
          ...(node.status === "allow" ? ["node"] : []),
          ...Arr.flatMap(views, ({ scopes }) => scopes),
        ],
        { scope: own, resourceId: viewer.actor.personId },
        Arr.flatMap(views, ({ covered }) => covered),
        Arr.flatMap(views, ({ touched }) => touched),
      );
    }
    case "unit": {
      const own = Access.unitScope(scope.id);
      yield* viewer.require("power.read", { unit: scope.id });
      return view([own], { scope: own, resourceId: scope.id });
    }
    case "project": {
      const own = Access.projectScope(scope.id);
      yield* viewer.reached(own);
      return yield* withChildren(viewer, scope, own);
    }
    case "org": {
      yield* viewer.require("org.read", { org: scope.id });
      return yield* withChildren(viewer, scope, Access.orgScope(scope.id));
    }
  }
});

const isPersonal = Str.startsWith("person:");
const isUnitId = Schema.is(Ids.UnitId);
const SubjectRow = Schema.Struct({ subject: Schema.String });

/**
 * Whether `viewer` reads an event filed on a person's own account as the REST reads answer it: an
 * alert as `/v1/alerts` lists it, pins as `/v1/me/pins` gives them, and a failed start of a server
 * it may read now. Anything else there is the person's own, signed in as themselves.
 */
const readsPersonalEvent = Effect.fn("EventsStream.readsPersonalEvent")(function* (
  viewer: Viewer,
  event: Events.CommittedEvent,
) {
  const sql = yield* ReadSql;
  if (event.type === "alert.changed") {
    const alert = yield* sql`SELECT subject FROM alert WHERE id = ${event.resourceId}`.pipe(
      Rows.oneOption(SubjectRow),
    );
    return Option.isSome(alert) && readsPersonal(viewer, event.scope, alert.value.subject);
  }
  if (event.type === "unit.start.failed") {
    if (!isUnitId(event.resourceId)) return false;
    const read = yield* viewer.decide({
      action: "power.read",
      targets: { unit: event.resourceId },
    });
    return read.status === "allow";
  }
  return event.type === "resource.changed" && event.data.kind === "pins"
    ? hasPins(viewer.actor)
    : viewer.actor.kind === "person" && viewer.viewing === null;
});

const VerbRow = Schema.Struct({ verb: Schema.String });

/**
 * Whether `event` is history filed on an organisation that the caller cannot list the members of:
 * as `/v1/history` does, it hears of no change of grants or accounts there.
 */
const grantsUnread = (event: Events.CommittedEvent, standing: Standing) =>
  event.type === "history.appended" &&
  Str.startsWith("org:")(event.scope) &&
  !standing.reads.has(`members@${event.scope}`);

/** Whether the history entry `event` names is one of those that `grantsUnread` keeps back. */
const isGrantEntry = (event: Events.CommittedEvent) =>
  ReadSql.use((sql) =>
    sql`SELECT verb FROM history_entry WHERE id = ${event.resourceId}`.pipe(
      Rows.oneOption(VerbRow),
      Effect.map(
        (entry) =>
          Option.isNone(entry) ||
          Str.startsWith("access.")(entry.value.verb) ||
          Str.startsWith("person.")(entry.value.verb),
      ),
    ),
  );

const isVolumeId = Schema.is(Ids.VolumeId);
const isBackupId = Schema.is(Ids.BackupId);

/**
 * Whether `event` is a volume's or a backup's, filed on a project of the stream that the caller
 * holds something in but cannot read whole: whether they reach it is decided as it is delivered.
 */
const decidedOnDelivery = (event: Events.CommittedEvent, standing: Standing) => {
  const family = familyOf(event);
  return (
    (family === "volumes" || family === "backups") &&
    standing.touched.has(event.scope) &&
    !(standing.scopes.has(event.scope) && reads(standing.reads, event))
  );
};

/**
 * What lists the volume or backup `event` is about: reading the volume, or listing the backup. A
 * deleted backup's row is gone, so it is decided by the volume it held, which its event carries. A
 * volume is deleted only once nothing mounts it, when its project alone lists it: whoever reads
 * that has the event already.
 */
const listingOf = (event: Events.CommittedEvent): Check | undefined => {
  const { resourceId, scope } = event;
  if (event.type === "resource.deleted") {
    const volume = event.data.volumeId;
    return isBackupId(resourceId) && volume !== undefined
      ? { action: "backup.list", targets: { volume } }
      : undefined;
  }
  if (isVolumeId(resourceId)) return { action: "volume.read", targets: { volume: resourceId } };
  return isBackupId(resourceId) && isScope(scope)
    ? { action: "backup.list", targets: { scope, resource: resourceId } }
    : undefined;
};

/** The organisation `event` creates, which is filed on the node because nobody belongs to it yet. */
const createdOrganisation = (event: Events.CommittedEvent): string | undefined =>
  event.type === "resource.changed" && event.scope === "node" && event.data.kind === "organisation"
    ? `org:${event.resourceId}`
    : undefined;

const isRecipeId = Schema.is(Ids.RecipeId);

/** The recipe a node `event` is about. Members of organisations list recipes without reading the node. */
const recipeOf = ({ scope, resourceId }: Events.CommittedEvent) =>
  scope === "node" && isRecipeId(resourceId) ? resourceId : undefined;

const childScopeOf = (event: Events.CommittedEvent): string | undefined => {
  if (event.type !== "resource.changed" || event.resourceId === null) return undefined;
  if (event.data.kind === "project") return `project:${event.resourceId}`;
  if (event.data.kind === "unit") return `unit:${event.resourceId}`;
  return undefined;
};

const frame = (event: Events.Event) =>
  encodeEvent(event).pipe(
    Effect.map((json) =>
      "id" in event
        ? `id: ${event.id}\nevent: ${event.type}\ndata: ${json}\n\n`
        : `event: ${event.type}\ndata: ${json}\n\n`,
    ),
    Effect.catchTags({ SchemaError: Effect.die }),
  );

interface Step {
  readonly frames: ReadonlyArray<string>;
  readonly close: boolean;
}

const SILENT: Step = { frames: [], close: false };
const CLOSED: Step = { frames: [], close: true };

const send = (event: Events.Event, close = false) =>
  Effect.map(frame(event), (line): Step => ({ frames: [line], close }));

interface Settled {
  readonly before: Standing;
  readonly after: Standing;
  readonly eventOrgs: ReadonlyMap<string, Ids.OrgId | null>;
}

const rightsScopeOf = (signal: Signal): ReadonlyArray<string> =>
  signal._tag === "event" && signal.event.type === "rights.changed" ? [signal.event.scope] : [];

const unsettles = (signal: Signal) =>
  signal._tag === "overflow" || rightsScopeOf(signal).length > 0;

/** Maximum re-evaluation passes per pull before emitting an overflow reset. */
const REPLAYS = 4;

const untilClose = (steps: ReadonlyArray<Step>) => {
  const end = steps.findIndex((step) => step.close);
  const kept = end === -1 ? steps : steps.slice(0, end + 1);
  return { frames: Arr.flatMap(kept, (step) => step.frames), close: end !== -1 };
};

const drainUnsafe = (queue: Queue.Dequeue<Signal, Cause.Done>) => {
  const taken: Array<Signal> = [];
  let next = Queue.takeUnsafe(queue);
  while (next !== undefined && Exit.isSuccess(next)) {
    taken.push(next.value);
    next = Queue.takeUnsafe(queue);
  }
  return taken;
};

export const layer = HttpRouter.use(
  Effect.fn("EventsStream.route")(function* (router) {
    const authorizer = yield* Authorizer;
    const bus = yield* EventBus;
    const commits = yield* CommitCoordinator;
    const { buildId } = yield* NodeBuild;

    /**
     * With `resumeSeq`, the frame carries the cursor to resume from as its SSE id. Browsers send it
     * back as Last-Event-ID when they reconnect on their own, so a stream that overflowed on replay
     * resumes past the backlog instead of replaying, overflowing, and resetting every reconnect.
     */
    const resetFrame = (reason: Events.ResetReason, resumeSeq?: number) =>
      Effect.map(frame({ type: "reset", data: { reason, buildId } }), (line) =>
        resumeSeq === undefined
          ? line
          : `id: ${Events.formatCursor(bus.bootEpoch, resumeSeq)}\n${line}`,
      );
    const reset = (reason: Events.ResetReason, resumeSeq: number, close: boolean) =>
      Effect.map(resetFrame(reason, resumeSeq), (line): Step => ({ frames: [line], close }));

    const standWith = (
      principal: Principal,
      scope: StreamScope,
      eventScopes: ReadonlyArray<string> = [],
    ) =>
      Effect.map(
        authorizer.watch(principal, (viewer) =>
          Effect.all(
            {
              // An all-events stream checks several rights per project and unit. Trace each
              // pass once so the number of spans stays independent of the size of the node.
              view: visible(viewer, scope).pipe(
                Effect.withTracerEnabled(false),
                Effect.withSpan("EventsStream.visible"),
                Effect.flatMap((seen) =>
                  readsOf(viewer, seen.scopes).pipe(
                    Effect.withTracerEnabled(false),
                    Effect.withSpan("EventsStream.readsOf", {
                      attributes: { "alloco.scopes": seen.scopes.length },
                    }),
                    Effect.map((granted) => ({ ...seen, granted })),
                  ),
                ),
              ),
              streamOrg:
                scope.kind === "node" || scope.kind === "me" || scope.kind === "all"
                  ? Effect.succeed(null)
                  : orgOfScope(`${scope.kind}:${scope.id}`),
              eventOrgs: Effect.forEach(
                Arr.dedupe(eventScopes),
                (eventScope) =>
                  Effect.map(orgOfScope(eventScope), (org) => [eventScope, org] as const),
                { concurrency: 1 },
              ),
              viewer: Effect.succeed(viewer),
            },
            { concurrency: 1 },
          ),
        ),
        ({ expiresAt, value }) => {
          const standing: Standing = {
            scopes: new Set(value.view.scopes),
            touched: new Set(value.view.touched),
            covered: new Set(value.view.covered),
            target: value.view.target,
            expiresAt,
            personId: value.viewer.actor.personId,
            organisations: value.viewer.organisations,
            streamOrg: value.streamOrg,
            reads: value.view.granted,
          };
          return { standing, eventOrgs: new Map(value.eventOrgs) };
        },
      );

    const stand = (principal: Principal, scope: StreamScope) =>
      Effect.map(standWith(principal, scope), ({ standing }) => standing);

    // Pulls execute serially on the SSE stream, so `standing` does not require a lock.
    const body = (
      principal: Principal,
      scope: StreamScope,
      signals: Queue.Dequeue<Signal, Cause.Done>,
      first: Standing,
    ) => {
      let standing = first;

      /** Rechecks standing once per batch before emitting frames. */
      const settle = Effect.fn(
        "EventsStream.settle",
        OWN_TRACE,
      )(function* (pending: ReadonlyArray<Signal>) {
        const before = standing;
        const fresh = yield* Effect.option(
          standWith(principal, scope, Arr.flatMap(pending, rightsScopeOf)),
        );
        if (Option.isNone(fresh)) return Option.none<Settled>();
        standing = fresh.value.standing;
        return Option.some<Settled>({ before, after: standing, eventOrgs: fresh.value.eventOrgs });
      });

      /** Emits `capabilities.invalidated` under the subscriber's own target so cross-tenant IDs never leak. */
      const announce = (settled: Settled, event: Events.CommittedEvent) =>
        concerns(
          settled.before,
          settled.after,
          event.scope,
          settled.eventOrgs.get(event.scope) ?? null,
        )
          ? send({
              id: event.id,
              type: "capabilities.invalidated",
              at: event.at,
              scope: settled.after.target.scope,
              resourceId: settled.after.target.resourceId,
              revision: null,
              data: {},
            })
          : Effect.succeed(SILENT);

      const adoptChild = (event: Events.CommittedEvent, child: string) =>
        stand(principal, scope).pipe(
          Effect.flatMap((fresh) => {
            standing = fresh;
            return fresh.scopes.has(child) ? send(event) : Effect.succeed(SILENT);
          }),
          Effect.orElseSucceed(() => CLOSED),
          Effect.withSpan("EventsStream.adoptChild", OWN_TRACE),
        );

      /**
       * Sends `event` if the caller reaches its volume or backup now. A caller who can no longer be
       * asked, their session ended, has the stream closed, as a standing that fails does.
       */
      const reachedNow = (event: Events.CommittedEvent) => {
        const listing = listingOf(event);
        if (listing === undefined) return Effect.succeed(SILENT);
        return authorizer
          .read(principal, (viewer) => viewer.decide(listing))
          .pipe(
            Effect.flatMap(({ value }) =>
              value.status === "allow" ? send(event) : Effect.succeed(SILENT),
            ),
            Effect.orElseSucceed(() => CLOSED),
            Effect.withSpan("EventsStream.reachedNow", OWN_TRACE),
          );
      };

      /** Sends a personal `event` if the REST reads would give it to the caller now. */
      const personalNow = (event: Events.CommittedEvent) =>
        authorizer
          .read(principal, (viewer) => readsPersonalEvent(viewer, event))
          .pipe(
            Effect.flatMap(({ value }) => (value ? send(event) : Effect.succeed(SILENT))),
            Effect.orElseSucceed(() => CLOSED),
            Effect.withSpan("EventsStream.personalNow", OWN_TRACE),
          );

      const recipeNow = (event: Events.CommittedEvent, recipe: Ids.RecipeId) =>
        authorizer
          .read(principal, (viewer) => Recipes.reads(viewer, recipe))
          .pipe(
            Effect.flatMap(({ value }) => (value ? send(event) : Effect.succeed(SILENT))),
            Effect.orElseSucceed(() => CLOSED),
            Effect.withSpan("EventsStream.recipeNow", OWN_TRACE),
          );

      /** Sends history `event` unless it is a change of grants or accounts. */
      const unlessGrant = (event: Events.CommittedEvent) =>
        authorizer
          .read(principal, () => isGrantEntry(event))
          .pipe(
            Effect.flatMap(({ value }) => (value ? Effect.succeed(SILENT) : send(event))),
            Effect.orElseSucceed(() => CLOSED),
            Effect.withSpan("EventsStream.unlessGrant", OWN_TRACE),
          );

      const committed = (event: Events.CommittedEvent, commit: number, ended: Ended) => {
        if (isPersonal(event.scope)) {
          return standing.scopes.has(event.scope) ? personalNow(event) : Effect.succeed(SILENT);
        }
        // Every signed-in caller sees /node, even without access to node health.
        if (
          scope.kind === "all" &&
          event.scope === "node" &&
          event.type === "resource.changed" &&
          event.data.kind === "node_identity"
        )
          return send(event);
        const created = scope.kind === "all" ? createdOrganisation(event) : undefined;
        if (created !== undefined) return adoptChild(event, created);
        const recipe = scope.kind === "all" ? recipeOf(event) : undefined;
        if (recipe !== undefined) return recipeNow(event, recipe);
        if (endedWith(event, commit, standing, ended)) return send(event);
        if (decidedOnDelivery(event, standing)) return reachedNow(event);
        if (!standing.scopes.has(event.scope) || hiddenDeletion(event, standing, ended)) {
          return Effect.succeed(SILENT);
        }
        if (!reads(standing.reads, event)) return Effect.succeed(SILENT);
        if (grantsUnread(event, standing)) return unlessGrant(event);
        const child = childScopeOf(event);
        return child !== undefined && !standing.scopes.has(child)
          ? adoptChild(event, child)
          : send(event);
      };

      const stepOf =
        (settled: Settled | undefined, ended: Ended) =>
        (signal: Signal): Effect.Effect<Step> => {
          switch (signal._tag) {
            case "overflow":
              return reset("overflow", signal.resumeSeq, true);
            case "reset":
              return reset(signal.reason, signal.resumeSeq, false);
            case "metrics":
              return standing.scopes.has(signal.event.scope)
                ? send(signal.event)
                : Effect.succeed(SILENT);
            // Every signed-in stream: that the node is about to stop is no one's secret.
            case "updating":
              return send(signal.event);
            case "event":
              if (signal.event.type !== "rights.changed") {
                return committed(signal.event, signal.commit, ended);
              }
              return settled === undefined
                ? Effect.succeed(CLOSED)
                : announce(settled, signal.event);
          }
        };

      const batch = Effect.fnUntraced(function* (pending: ReadonlyArray<Signal>) {
        const ended = endedIn(pending, standing);
        const settled = pending.some(unsettles) ? yield* settle(pending) : Option.some(undefined);
        if (Option.isNone(settled)) return [CLOSED];
        const step = stepOf(settled.value, ended);
        // Evaluate lazily so each step sees the standing updated by preceding steps.
        return yield* Effect.forEach(pending, (signal) => Effect.suspend(() => step(signal)), {
          concurrency: 1,
        });
      });

      /**
       * Evaluates `initial`, then waits for any durable-but-unpublished commit and drains newly
       * queued signals. If those signals contain a rights change or overflow, discards the batch
       * and replays from the pull's starting standing (up to `REPLAYS` times before resetting).
       */
      const deliver = Effect.fnUntraced(function* (initial: ReadonlyArray<Signal>) {
        const start = standing;
        const pending = [...initial];
        for (let pass = 0; pass <= REPLAYS; pass++) {
          const steps = yield* batch(pending);
          const arrived = yield* commits.whenPublished(() => drainUnsafe(signals));
          if (!arrived.some(unsettles)) return Option.some({ steps, carried: arrived });
          standing = start;
          pending.push(...arrived);
        }
        return Option.none();
      });

      return Stream.fromPull(
        Effect.map(Clock.currentTimeMillis, (opened) => {
          let carried: ReadonlyArray<Signal> = [];
          let closed = false;
          let beatAt = opened + Duration.toMillis(HEARTBEAT);
          const expired = Effect.map(
            Clock.currentTimeMillis,
            (now) => standing.expiresAt !== null && now >= standing.expiresAt,
          );
          const wake = Effect.flatMap(Clock.currentTimeMillis, (now) =>
            carried.length > 0
              ? Effect.succeed("signals" as const)
              : Effect.raceAll([
                  Queue.peek(signals).pipe(
                    Effect.as("signals" as const),
                    Effect.orElseSucceed(() => "ended" as const),
                  ),
                  Effect.as(
                    Effect.sleep(Duration.millis(Math.max(0, beatAt - now))),
                    "beat" as const,
                  ),
                ]),
          );
          const pull = Effect.gen(function* () {
            while (!closed && !(yield* expired)) {
              const woke = yield* wake;
              if (woke === "beat") {
                beatAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(HEARTBEAT);
                return [": ping\n\n"] as const;
              }
              const pending = [...carried, ...drainUnsafe(signals)];
              carried = [];
              if (pending.length === 0) {
                if (woke === "ended") break;
                continue;
              }
              const delivery = yield* deliver(pending);
              if (Option.isNone(delivery)) {
                closed = true;
                return [yield* resetFrame("overflow")] as const;
              }
              carried = delivery.value.carried;
              const out = untilClose(delivery.value.steps);
              closed = out.close;
              if (yield* expired) break;
              if (Arr.isArrayNonEmpty(out.frames)) return out.frames;
            }
            return yield* Cause.done();
          });
          return Effect.suspend(() =>
            Effect.raceFirst(pull, Effect.andThen(untilExpiry(standing.expiresAt), Cause.done())),
          );
        }),
      );
    };

    const handle = Effect.fn("EventsStream.handle")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const query = queryOf(request);
      const principal = yield* authenticate(request);
      const strays = strayKeys(request, ["scope", "after"]);
      if (strays.length > 0) {
        return problemResponse(
          400,
          "bad-request",
          "Invalid query",
          "Only the scope and after query parameters are supported.",
        );
      }
      const raw = query.get("scope") ?? undefined;
      const scope = scopeOf(raw);
      if (scope === undefined || raw === undefined) {
        return problemResponse(
          400,
          "bad-request",
          "Invalid scope.",
          "scope must be all, node, me, org:…, project:… or unit:…",
        );
      }
      if (request.method === "HEAD") {
        yield* problems(stand(principal, scope));
        return HttpServerResponse.empty({
          status: 200,
          headers: { "content-type": "text/event-stream", ...SSE_HEADERS },
        });
      }
      // Subscribe in the request scope so Effect closes it on failure or transfers it to the response stream.
      const signals = yield* bus.subscribe({
        lastEventId: request.headers["last-event-id"],
        after: query.get("after") ?? undefined,
      });
      const first = yield* problems(stand(principal, scope));
      const stream = Stream.make(": open\n\n").pipe(
        Stream.concat(body(principal, scope, signals, first)),
        Stream.encodeText,
      );
      return HttpServerResponse.stream(stream, {
        contentType: "text/event-stream",
        headers: SSE_HEADERS,
      });
    });

    yield* router.add("GET", EVENTS_PATH, handle());
  }),
);
