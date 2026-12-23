/**
 * Wire schemas for the `/v1/events` SSE stream, discriminated by `type`. Committed events carry
 * a cursor `id`; `unit.metrics` and `reset` are stream-only and omit `id` so they never advance
 * a client's `Last-Event-ID`.
 */
import * as Schema from "effect/Schema";

import * as Ids from "./Ids.ts";
import { listingChoices } from "./Scalars.ts";

const CURSOR = /^(?<bootEpoch>[0-9a-z]{1,64}):(?<eventSeq>0|[1-9]\d{0,15})$/u;

export const Cursor = Schema.String.check(Schema.isPattern(CURSOR)).annotate({
  identifier: "Cursor",
  description:
    "Opaque `<bootEpoch>:<event_seq>` position: returned by every GET snapshot and as each committed event's id.",
});
export type Cursor = typeof Cursor.Type;

export const formatCursor = (bootEpoch: string, eventSeq: number): Cursor =>
  `${bootEpoch}:${eventSeq}`;

export const parseCursor = (
  cursor: string,
): { readonly bootEpoch: string; readonly eventSeq: number } | undefined => {
  const groups = CURSOR.exec(cursor)?.groups;
  const bootEpoch = groups?.["bootEpoch"];
  const eventSeq = groups?.["eventSeq"];
  return bootEpoch === undefined || eventSeq === undefined
    ? undefined
    : { bootEpoch, eventSeq: Number(eventSeq) };
};

/** Prefers a nonempty `Last-Event-ID` over `?after=` because `EventSource` keeps the original query string on reconnect. */
export const resolveCursor = (request: {
  readonly lastEventId?: string | undefined;
  readonly after?: string | undefined;
}): string | undefined => {
  if (request.lastEventId !== undefined && request.lastEventId !== "") {
    return request.lastEventId;
  }
  return request.after !== undefined && request.after !== "" ? request.after : undefined;
};

const scoped = (kind: string, prefix: Ids.Prefix) => `${kind}:${prefix}_${Ids.SUFFIX_PATTERN}`;

export const EventScope = Schema.String.check(
  Schema.isPattern(
    new RegExp(
      `^(?:node|${scoped("org", "org")}|${scoped("project", "prj")}|${scoped("unit", "unt")}|${scoped("person", "per")})$`,
      "u",
    ),
  ),
).annotate({
  identifier: "EventScope",
  description: "Where an event belongs: the node, an organisation, a project, a unit or a person.",
});
export type EventScope = typeof EventScope.Type;

const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const EventPath = Schema.Struct({
  orgId: Schema.NullOr(Ids.OrgId),
  projectId: Schema.NullOr(Ids.ProjectId),
  unitId: Schema.NullOr(Ids.UnitId),
}).annotate({
  identifier: "EventPath",
  description:
    "Where the event's scope sits: its organisation, project and unit, each null above the scope's own level. Read in the commit that made the change, so it names a resource deleted since.",
});
export type EventPath = typeof EventPath.Type;

const committed = <const Type extends string, const Data extends Schema.Struct.Fields>(
  type: Type,
  data: Data,
) =>
  Schema.Struct({
    id: Cursor,
    type: Schema.Literal(type),
    at: Schema.DateTimeUtcFromString,
    scope: EventScope,
    /** Absent on a node or person scope, and from a node older than this field. */
    path: Schema.optionalKey(EventPath),
    resourceId: Schema.NullOr(Ids.AnyId),
    revision: Schema.NullOr(Revision),
    data: Schema.Struct(data),
  });

export const UnitState = Schema.Literals([
  "new",
  "waiting",
  "installing",
  "building",
  "updating",
  "starting",
  "running",
  "stopping",
  "stopped",
  "halted",
]).annotate({ identifier: "UnitState" });
export type UnitState = typeof UnitState.Type;

export const OperationState = Schema.Literals([
  "running",
  "needs_attention",
  "done",
  "failed",
  "cancelled",
])
  .annotate({ identifier: "OperationState" })
  .pipe(listingChoices);
export type OperationState = typeof OperationState.Type;

export const StepState = Schema.Literals([
  "waiting",
  "running",
  "needs_attention",
  "done",
  "failed",
  "cancelled",
]).annotate({ identifier: "StepState" });
export type StepState = typeof StepState.Type;

export const UnitStateEvent = committed("unit.state", {
  state: UnitState,
  cause: Schema.NullOr(Schema.String),
}).annotate({ identifier: "UnitStateEvent" });

export const UnitStartFailedEvent = committed("unit.start.failed", {
  reason: Schema.String,
  /** Caller that initiated the start: `person:…`, `token:…`, or `system`. */
  actor: Schema.String,
}).annotate({
  identifier: "UnitStartFailedEvent",
  description:
    "A start that answered already ended without running the server: the unit is left stopped with `reason`.",
});

export const OperationChangedEvent = committed("operation.changed", {
  state: OperationState,
  currentStep: Schema.NullOr(Schema.String),
  steps: Schema.Array(Schema.Struct({ index: Count, state: StepState })),
}).annotate({ identifier: "OperationChangedEvent" });

export const HistoryAppendedEvent = committed("history.appended", {
  entryId: Ids.HistoryEntryId,
}).annotate({ identifier: "HistoryAppendedEvent" });

export const DomainChangedEvent = committed("domain.changed", {
  hostname: Schema.String,
  state: Schema.Literals(["waiting_for_dns", "active"]),
}).annotate({
  identifier: "DomainChangedEvent",
  description:
    "An `http` domain was claimed, verified, rerouted or had its DNS records move. A `direct` domain reports through `resource.changed` with kind `domain`.",
});

export const BackupChangedEvent = committed("backup.changed", {
  state: Schema.Literals(["running", "done", "failed", "deleting", "missing"]),
  sizeBytes: Schema.NullOr(Count),
}).annotate({ identifier: "BackupChangedEvent" });

export const AlertKind = Schema.Literals([
  "dependency_ready_timeout",
  "crash_loop_halted",
  "backup_failed",
  "certificate_failed",
  "volume_near_full",
  "token_expiring",
  "token_expired",
]).annotate({
  identifier: "AlertKind",
  description:
    "`dependency_ready_timeout`: a server started without a server it starts after being ready in time. `crash_loop_halted`: alloco stopped restarting a server that kept crashing. `backup_failed`: a volume's backup failed. `certificate_failed`: a domain's certificate could not be issued or renewed. `volume_near_full`: a volume is close to its disk or file limit. `token_expiring`: one of the caller's API tokens expires within 7 days. `token_expired`: one of the caller's API tokens expired.",
});
export type AlertKind = typeof AlertKind.Type;

export const AlertChangedEvent = committed("alert.changed", {
  kind: AlertKind,
  state: Schema.Literals(["open", "acknowledged", "resolved"]),
}).annotate({
  identifier: "AlertChangedEvent",
  description:
    "An alert was raised, raised again, acknowledged or resolved: `resourceId` is the alert. Refetch `/v1/alerts`.",
});

export const CapabilitiesInvalidatedEvent = committed("capabilities.invalidated", {}).annotate({
  identifier: "CapabilitiesInvalidatedEvent",
});

export const ResourceKind = Schema.Literals([
  "organisation",
  "project",
  "unit",
  "port",
  "variables",
  "recipe",
  "node_health",
  "volume",
  "integration",
  "backup_policy",
  "build",
  "domain",
  "pins",
]).annotate({ identifier: "ResourceKind" });
export type ResourceKind = typeof ResourceKind.Type;

export const ResourceChangedEvent = committed("resource.changed", {
  kind: ResourceKind,
}).annotate({
  identifier: "ResourceChangedEvent",
  description: "A resource was created or changed: refetch its snapshot if it sits in view.",
});

export const ResourceDeletedEvent = committed("resource.deleted", {
  volumeId: Schema.optionalKey(Ids.VolumeId),
}).annotate({
  identifier: "ResourceDeletedEvent",
  description:
    "A resource was deleted: drop it from view. A backup's names the volume it held, as only those who list that volume's backups hear of it.",
});

export const RightsChangedEvent = committed("rights.changed", {}).annotate({
  identifier: "RightsChangedEvent",
  description:
    "Grants, roles, tokens, sessions or shares changed: every open stream rechecks its rights before it reads on, and tells its caller `capabilities.invalidated` only when the change could concern them.",
});

export const UnitMetricsEvent = Schema.Struct({
  type: Schema.Literal("unit.metrics"),
  scope: EventScope,
  resourceId: Ids.UnitId,
  data: Schema.Struct({
    runId: Ids.RunId,
    sampledAt: Schema.DateTimeUtcFromString,
    intervalMs: Count,
    cpuCores: Amount,
    memoryBytes: Count,
    rxBytesTotal: Count,
    txBytesTotal: Count,
    readBytesTotal: Count,
    writtenBytesTotal: Count,
  }),
}).annotate({ identifier: "UnitMetricsEvent" });

export const ResetReason = Schema.Literals([
  "boot_epoch_mismatch",
  "malformed_cursor",
  "evicted",
  "overflow",
]).annotate({ identifier: "ResetReason" });
export type ResetReason = typeof ResetReason.Type;

export const ResetEvent = Schema.Struct({
  type: Schema.Literal("reset"),
  data: Schema.Struct({
    reason: ResetReason,
    /** Build ID of the running server; a panel loaded from a different build reloads instead of refetching. */
    buildId: Schema.String,
  }),
}).annotate({
  identifier: "ResetEvent",
  description:
    "The cursor cannot be replayed: fetch fresh snapshots and resubscribe from them, or reload the panel once the node runs another build.",
});

export const NodeUpdatingEvent = Schema.Struct({
  type: Schema.Literal("node.updating"),
  data: Schema.Struct({ kind: Schema.Literals(["update", "restart"]) }),
}).annotate({
  identifier: "NodeUpdatingEvent",
  description:
    "The node started its updater and is about to stop: every stream hears it, and a stream opened before the node stops hears it again. Expect the stream to drop, then a `reset` naming the build that answers next.",
});

export const CommittedEvent = Schema.Union([
  UnitStateEvent,
  UnitStartFailedEvent,
  OperationChangedEvent,
  HistoryAppendedEvent,
  DomainChangedEvent,
  BackupChangedEvent,
  AlertChangedEvent,
  CapabilitiesInvalidatedEvent,
  ResourceChangedEvent,
  ResourceDeletedEvent,
  RightsChangedEvent,
]).annotate({ identifier: "CommittedEvent" });
export type CommittedEvent = typeof CommittedEvent.Type;

export const Event = Schema.Union([
  ...CommittedEvent.members,
  UnitMetricsEvent,
  ResetEvent,
  NodeUpdatingEvent,
]).annotate({ identifier: "Event" });
export type Event = typeof Event.Type;

type WithoutId<E> = E extends unknown ? Omit<E, "id"> : never;

/** Committed event before persistence assigns its stream cursor `id`. */
export type EventDraft = WithoutId<CommittedEvent>;

export interface SequencedEvent {
  readonly eventSeq: number;
  readonly draft: EventDraft;
}
