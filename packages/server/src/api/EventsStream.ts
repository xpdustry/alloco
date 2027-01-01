/**
 * Serves `GET /api/events`: everything the caller may hear of, over one connection.
 *
 * An event only says that something changed, and its reader fetches it again. So each one is
 * weighed as it is sent, by the rights that reading it would take at that moment: a right lost
 * since the event was published hides it, and there is no standing to keep up to date.
 */
import { Access, Events, Ids } from "@alloco/contract";
import { EventBus, type Signal } from "@alloco/core/events/EventBus.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Authorizer, type Viewer } from "#access/Authorizer.ts";
import { hasPins } from "#access/Pins.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { readOf } from "#access/ResourceReads.ts";
import { readsKeyAlert } from "#ops/AlertQueries.ts";
import * as Recipes from "#recipes/Recipes.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NodeBuild } from "#system/NodeBuild.ts";

import { authenticate, queryOf, untilExpiry } from "./Admission.ts";
import { problemResponse } from "./HttpSecurity.ts";
import { problems } from "./ProblemMap.ts";
import { EVENTS_PATH } from "./RouteNames.ts";

const HEARTBEAT = "15 seconds";

const isUnitId = Schema.is(Ids.UnitId);
const isProjectId = Schema.is(Ids.ProjectId);
const isOrgId = Schema.is(Ids.OrgId);
const isVolumeId = Schema.is(Ids.VolumeId);
const isRecipeId = Schema.is(Ids.RecipeId);
const isInviteId = Schema.is(Ids.InviteId);
const isScope = Schema.is(Access.TenantScope);
const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(Events.Event));

const allows = (viewer: Viewer, check: Access.Check) =>
  Effect.map(viewer.decide(check), ({ status }) => status === "allow");

/** `viewer`, who asks each check once: in one snapshot, its answer stays the same. */
const remembering = (viewer: Viewer): Viewer => {
  const decided = MutableHashMap.empty<Access.Check, Access.CapabilityDecision>();
  return {
    ...viewer,
    decide: (check) =>
      Option.match(MutableHashMap.get(decided, check), {
        onSome: Effect.succeed,
        onNone: () =>
          Effect.tap(viewer.decide(check), (decision) =>
            Effect.sync(() => MutableHashMap.set(decided, check, decision)),
          ),
      }),
  };
};

/** Reading a server, project or organisation itself. */
const reading = (scope: Access.TenantScope): Access.Check => {
  const place = Access.parseScope(scope);
  if (place.kind === "unit") return { action: "power.read", targets: { unit: place.id } };
  return place.kind === "org"
    ? { action: "org.read", targets: { org: place.id } }
    : { action: "config.read", targets: { scope } };
};

/** The right that lists what `event` is about, as the REST read of it asks. */
const listing = (event: Events.CommittedEvent, scope: Access.TenantScope): Access.Check => {
  const { resourceId, type } = event;
  const kind = type === "resource.changed" ? event.data.kind : undefined;
  if (kind === "variables") return { action: "config.read", targets: { scope } };
  if (kind === "invites" || isInviteId(resourceId)) {
    return { action: "member.list", targets: { scope } };
  }
  if (isUnitId(resourceId)) return reading(Access.unitScope(resourceId));
  if (type === "resource.deleted") {
    // The row of a deleted backup is gone, so the volume it held decides.
    if (event.data.volumeId !== undefined) {
      return { action: "backup.list", targets: { volume: event.data.volumeId } };
    }
    if (isVolumeId(resourceId)) return { action: "config.read", targets: { scope } };
  }
  const isRecord =
    type === "operation.changed" || type === "alert.changed" || type === "history.appended";
  if (isRecord && Access.parseScope(scope).kind === "org") {
    return { action: "config.read", targets: { scope } };
  }
  return (
    (resourceId === null || isOrgId(resourceId) || isProjectId(resourceId)
      ? undefined
      : readOf(resourceId, scope)) ?? reading(scope)
  );
};

const VerbRow = Schema.Struct({ verb: Schema.String });

/** `/api/history` shows changes of grants and accounts only to those who may list the members. */
const hearsHistory = Effect.fnUntraced(function* (
  viewer: Viewer,
  entry: string | null,
  scope: Access.TenantScope,
) {
  const sql = yield* ReadSql;
  const row = yield* sql`SELECT verb FROM history_entry WHERE id = ${entry}`.pipe(
    Rows.oneOption(VerbRow),
  );
  if (Option.exists(row, ({ verb }) => !/^(?:access|person)\./u.test(verb))) return true;
  return yield* allows(viewer, { action: "member.list", targets: { scope } });
});

const hearsOnNode = (viewer: Viewer, event: Events.CommittedEvent) => {
  const { resourceId } = event;
  if (isRecipeId(resourceId)) return Recipes.reads(viewer, resourceId);
  if (event.type === "resource.changed") {
    // Every signed-in caller reads /node. A new organisation is filed on the node, as nobody
    // belongs to it yet.
    if (event.data.kind === "node_identity") return Effect.succeed(true);
    if (event.data.kind === "organisation" && isOrgId(resourceId)) {
      return allows(viewer, reading(Access.orgScope(resourceId)));
    }
  }
  if (event.type === "alert.changed" && event.data.kind === "master_key_not_backed_up") {
    return readsKeyAlert(viewer);
  }
  return allows(
    viewer,
    isInviteId(resourceId) || (event.type === "resource.changed" && event.data.kind === "invites")
      ? { action: "member.list", targets: { scope: Access.NODE_SCOPE } }
      : { action: "node.health.read", targets: {} },
  );
};

const hearsPersonal = Effect.fnUntraced(function* (viewer: Viewer, event: Events.CommittedEvent) {
  if (event.scope !== `person:${viewer.actor.personId}`) return false;
  if (event.type === "unit.start.failed") {
    return (
      isUnitId(event.resourceId) &&
      (yield* allows(viewer, reading(Access.unitScope(event.resourceId))))
    );
  }
  return event.type === "resource.changed" && event.data.kind === "pins"
    ? hasPins(viewer.actor)
    : viewer.actor.kind === "person" && viewer.viewing === null;
});

const hears = Effect.fnUntraced(function* (viewer: Viewer, event: Events.CommittedEvent) {
  const { scope, resourceId, type } = event;
  if (scope === Access.NODE_SCOPE) return yield* hearsOnNode(viewer, event);
  if (!isScope(scope)) return yield* hearsPersonal(viewer, event);
  if (type === "resource.deleted" && (isUnitId(resourceId) || isProjectId(resourceId))) {
    // Nobody reads it any more, so what held it decides. Whoever held it alone lost a right.
    return (yield* viewer.reach(scope)) === "covers";
  }
  if (type === "resource.changed" && event.data.kind === "project") {
    const project = isProjectId(resourceId) ? Access.projectScope(resourceId) : scope;
    return (yield* viewer.reach(project)) !== "none";
  }
  if (!(yield* allows(viewer, listing(event, scope)))) return false;
  return type === "history.appended" && Access.parseScope(scope).kind === "org"
    ? yield* hearsHistory(viewer, resourceId, scope)
    : true;
});

const frame = (event: Events.Event, id = "id" in event ? event.id : undefined) =>
  Effect.map(
    Effect.orDie(encodeEvent(event)),
    (json) => `${id === undefined ? "" : `id: ${id}\n`}event: ${event.type}\ndata: ${json}\n\n`,
  );

type Organisations = Viewer["organisations"];

/** What a stream keeps of its last look at the credential, whose end can come closer. */
const heldBy = ({ organisations, expiresAt }: Viewer) => ({ organisations, expiresAt });
type Held = ReturnType<typeof heldBy>;

const OrganisationRow = Schema.Struct({ organisation_id: Ids.OrgId });

/**
 * Whether a change of rights on `scope` may be the caller's, or that of whoever sees the node as
 * them. `held` are the organisations it held until now, as the change may have taken one away.
 */
const concerns = Effect.fnUntraced(function* (viewer: Viewer, held: Organisations, scope: string) {
  if (scope === Access.NODE_SCOPE) return held === "all" || viewer.organisations === "all";
  if (!isScope(scope)) {
    return scope === `person:${viewer.actor.personId}` || scope === `person:${viewer.viewing?.by}`;
  }
  if (held === "all" || viewer.organisations === "all") return true;
  const id = scope.slice(scope.indexOf(":") + 1);
  const sql = yield* ReadSql;
  // Deleted ones too: that is when their members lose their rights.
  const rows = yield* sql`
    SELECT ${id} AS organisation_id WHERE ${id} LIKE 'org_%'
    UNION ALL SELECT organisation_id FROM project WHERE id = ${id}
    UNION ALL SELECT p.organisation_id FROM unit u JOIN project p ON p.id = u.project_id
    WHERE u.id = ${id}
  `.pipe(Rows.all(OrganisationRow));
  const { organisations } = viewer;
  return rows.some(({ organisation_id: org }) => held.has(org) || organisations.has(org));
});

/** That someone's rights changed, without saying whose: the reader asks for its own again. */
const invalidated = (viewer: Viewer, { id, at }: Events.CommittedEvent): Events.CommittedEvent => ({
  id,
  type: "capabilities.invalidated",
  at,
  scope: `person:${viewer.actor.personId}`,
  resourceId: viewer.actor.personId,
  revision: null,
  data: {},
});

export const layer = HttpRouter.use(
  Effect.fn("EventsStream.route")(function* (router) {
    const authorizer = yield* Authorizer;
    const bus = yield* EventBus;
    const { buildId } = yield* NodeBuild;

    const framesOf = Effect.fnUntraced(function* (
      viewer: Viewer,
      held: Organisations,
      measured: ReadonlySet<Ids.UnitId>,
      signal: Signal,
    ) {
      switch (signal._tag) {
        case "overflow":
        case "reset": {
          const reason = signal._tag === "reset" ? signal.reason : signal._tag;
          // Resuming here replays nothing that the reader fetches again anyway.
          const cursor = Events.formatCursor(bus.bootEpoch, signal.resumeSeq);
          return [yield* frame({ type: "reset", data: { reason, buildId } }, cursor)];
        }
        case "updating":
          return [yield* frame(signal.event)];
        case "metrics":
          return measured.has(signal.event.resourceId) ? [yield* frame(signal.event)] : [];
        case "event": {
          const { event } = signal;
          if (event.type === "rights.changed") {
            return (yield* concerns(viewer, held, event.scope))
              ? [yield* frame(invalidated(viewer, event))]
              : [];
          }
          return (yield* hears(viewer, event)) ? [yield* frame(event)] : [];
        }
      }
    });

    // A stream outlives any trace a collector accepts, so each batch starts its own.
    const batch = (principal: Principal, held: Organisations, pending: ReadonlyArray<Signal>) =>
      authorizer
        .read(
          principal,
          Effect.fnUntraced(function* (loaded) {
            const viewer = remembering(loaded);
            const measured = yield* viewer.allowedUnits(
              "power.read",
              pending.flatMap((signal) =>
                signal._tag === "metrics" ? [signal.event.resourceId] : [],
              ),
            );
            const frames = yield* Effect.forEach(
              pending,
              (signal) => framesOf(viewer, held, measured, signal),
              { concurrency: 1 },
            );
            return { frames: Arr.flatten(frames), held: heldBy(viewer) };
          }),
        )
        .pipe(Spans.ownTrace("EventsStream.batch"));

    const pull = Effect.fnUntraced(function* (
      principal: Principal,
      held: Ref.Ref<Held>,
      signals: Queue.Dequeue<Signal, Cause.Done>,
    ) {
      for (;;) {
        const before = yield* Ref.get(held);
        const pending = yield* Effect.raceFirst(
          Effect.timeoutOption(Queue.takeAll(signals), HEARTBEAT),
          Effect.andThen(untilExpiry(before.expiresAt), Cause.done()),
        );
        if (Option.isNone(pending)) return Arr.of(": ping\n\n");
        // It fails once the credential no longer works, which ends the stream.
        const { value } = yield* Effect.mapError(
          batch(principal, before.organisations, pending.value),
          () => Cause.Done(),
        );
        yield* Ref.set(held, value.held);
        if (Arr.isArrayNonEmpty(value.frames)) return value.frames;
      }
    });

    const handle = Effect.fn("EventsStream.handle")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const query = queryOf(request);
      const principal = yield* authenticate();
      if (
        query.get("scope") !== "all" ||
        [...query.keys()].some((key) => !/^(?:scope|after)$/u.test(key))
      ) {
        return problemResponse(
          400,
          "bad-request",
          "Invalid query",
          "Pass `scope=all`, and `after` with the cursor to resume from.",
        );
      }
      const signals = yield* bus.subscribe({
        lastEventId: request.headers["last-event-id"],
        after: query.get("after") ?? undefined,
      });
      const { value: viewer } = yield* problems(authorizer.read(principal, Effect.succeed));
      const held = yield* Ref.make(heldBy(viewer));

      const body = Stream.make(": open\n\n").pipe(
        Stream.concat(Stream.fromPull(Effect.succeed(pull(principal, held, signals)))),
        Stream.encodeText,
      );
      return HttpServerResponse.stream(body, {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
      });
    });

    yield* router.add("GET", EVENTS_PATH, handle());
  }),
);
