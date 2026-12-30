/**
 * Wire schemas for the `/api/events` SSE stream, discriminated by `type`. Committed events carry
 * a cursor `id`; `unit.metrics` and `reset` are stream-only and omit `id` so they never advance
 * a client's `Last-Event-ID`.
 */
import * as Schema from "effect/Schema";

import * as Ids from "./Ids.ts";
import { listingChoices } from "./Scalars.ts";

const CURSOR = /^(?<bootEpoch>[0-9a-z]{1,64}):(?<eventSeq>0|[1-9]\d{0,15})$/u;

export const Cursor = Schema.String.check(Schema.isPattern(CURSOR)).annotate({
  identifier: "Cursor",
  description: "`<bootEpoch>:<event_seq>` stream position.",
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
  description: "`node`, `org:<id>`, `project:<id>`, `unit:<id>`, or `person:<id>`.",
});
export type EventScope = typeof EventScope.Type;

const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const committed = <const Type extends string, const Data extends Schema.Struct.Fields>(
  type: Type,
  data: Data,
) =>
  Schema.Struct({
    id: Cursor,
    type: Schema.Literal(type),
    at: Schema.DateTimeUtcFromString,
    scope: EventScope,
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

const UnitStartFailedEvent = committed("unit.start.failed", {
  reason: Schema.String,
  actor: Schema.String,
}).annotate({
  identifier: "UnitStartFailedEvent",
  description: "Accepted start failed before the container ran.",
});

export const OperationChangedEvent = committed("operation.changed", {
  state: OperationState,
  currentStep: Schema.NullOr(Schema.String),
  steps: Schema.Array(Schema.Struct({ index: Count, state: StepState })),
}).annotate({ identifier: "OperationChangedEvent" });

const HistoryAppendedEvent = committed("history.appended", {
  entryId: Ids.HistoryEntryId,
}).annotate({ identifier: "HistoryAppendedEvent" });

const DomainChangedEvent = committed("domain.changed", {
  hostname: Schema.String,
  state: Schema.Literals(["waiting_for_dns", "active"]),
}).annotate({
  identifier: "DomainChangedEvent",
  description: "`http` domain change (`direct` domains emit `resource.changed`).",
});

const BackupChangedEvent = committed("backup.changed", {
  state: Schema.Literals(["running", "done", "failed", "deleting", "missing"]),
  sizeBytes: Schema.NullOr(Count),
}).annotate({ identifier: "BackupChangedEvent" });

export const AlertKind = Schema.Literals([
  "dependency_ready_timeout",
  "ready_timeout",
  "deploy_rolled_back",
  "crash_loop_halted",
  "backup_failed",
  "certificate_failed",
  "volume_near_full",
  "token_expiring",
  "token_expired",
  "master_key_not_backed_up",
]).annotate({
  identifier: "AlertKind",
});
export type AlertKind = typeof AlertKind.Type;

const AlertChangedEvent = committed("alert.changed", {
  kind: AlertKind,
  state: Schema.Literals(["open", "acknowledged", "resolved"]),
}).annotate({
  identifier: "AlertChangedEvent",
});

const CapabilitiesInvalidatedEvent = committed("capabilities.invalidated", {}).annotate({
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
  "node_identity",
  "master_key",
  "volume",
  "integration",
  "backup_policy",
  "build",
  "domain",
  "pins",
  "invites",
]).annotate({ identifier: "ResourceKind" });
export type ResourceKind = typeof ResourceKind.Type;

export const ResourceChangedEvent = committed("resource.changed", {
  kind: ResourceKind,
}).annotate({
  identifier: "ResourceChangedEvent",
});

const ResourceDeletedEvent = committed("resource.deleted", {
  volumeId: Schema.optionalKey(Ids.VolumeId),
}).annotate({
  identifier: "ResourceDeletedEvent",
});

const RightsChangedEvent = committed("rights.changed", {}).annotate({
  identifier: "RightsChangedEvent",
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

const ResetEvent = Schema.Struct({
  type: Schema.Literal("reset"),
  data: Schema.Struct({
    reason: ResetReason,
    buildId: Schema.String,
  }),
}).annotate({
  identifier: "ResetEvent",
  description:
    "Cursor cannot be replayed; refetch snapshots and resubscribe (reload UI if `buildId` changed).",
});

export const NodeUpdatingEvent = Schema.Struct({
  type: Schema.Literal("node.updating"),
  data: Schema.Struct({ kind: Schema.Literals(["update", "restart"]) }),
}).annotate({
  identifier: "NodeUpdatingEvent",
  description: "Node is about to stop for an update or restart; expect disconnect then `reset`.",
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
