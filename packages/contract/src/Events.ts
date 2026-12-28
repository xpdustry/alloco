/**
 * Wire schemas for the `/v1/events` SSE stream, discriminated by `type`. Committed events carry
 * a cursor `id`; `unit.metrics` and `reset` are stream-only and omit `id` so they never advance
 * a client's `Last-Event-ID`.
 */
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import * as Ids from "./Ids.ts";
import { listingChoices } from "./Scalars.ts";

const CURSOR = /^(?<bootEpoch>[0-9a-z]{1,64}):(?<eventSeq>0|[1-9]\d{0,15})$/u;

export const Cursor = Schema.String.check(Schema.isPattern(CURSOR)).annotate({
  identifier: "Cursor",
  description:
    "Opaque `<bootEpoch>:<event_seq>` stream position returned by GET snapshots and committed SSE events.",
});
export type Cursor = typeof Cursor.Type;

export const cursorSnapshot = <const Key extends string, S extends Schema.Top>(
  identifier: string,
  key: Key,
  item: S,
  description?: string,
) =>
  Schema.Struct({ cursor: Cursor, ...Record.singleton(key, item) }).annotate(
    description === undefined ? { identifier } : { identifier, description },
  );

export const cursorList = <const Key extends string, S extends Schema.Top>(
  identifier: string,
  key: Key,
  item: S,
  description?: string,
) =>
  Schema.Struct({ cursor: Cursor, ...Record.singleton(key, Schema.Array(item)) }).annotate(
    description === undefined ? { identifier } : { identifier, description },
  );

export const cursorPage = <const Key extends string, S extends Schema.Top, Id extends Schema.Top>(
  identifier: string,
  key: Key,
  item: S,
  nextBefore: Id,
  description?: string,
) =>
  Schema.Struct({
    cursor: Cursor,
    ...Record.singleton(key, Schema.Array(item)),
    nextBefore: Schema.NullOr(nextBefore),
  }).annotate(description === undefined ? { identifier } : { identifier, description });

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
  description: "Scope that owns an event: `node`, an organisation, a project, a unit, or a person.",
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

export const UnitStartFailedEvent = committed("unit.start.failed", {
  reason: Schema.String,
  actor: Schema.String,
}).annotate({
  identifier: "UnitStartFailedEvent",
  description:
    "Emitted when an accepted start request fails before the container runs. The unit stays stopped with `reason`.",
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
    "Emitted when an `http` domain is claimed, verified, rerouted, or its DNS records change. Changes to `direct` domains are emitted through `resource.changed` with kind `domain`.",
});

export const BackupChangedEvent = committed("backup.changed", {
  state: Schema.Literals(["running", "done", "failed", "deleting", "missing"]),
  sizeBytes: Schema.NullOr(Count),
}).annotate({ identifier: "BackupChangedEvent" });

export const AlertKind = Schema.Literals([
  "dependency_ready_timeout",
  "ready_timeout",
  "crash_loop_halted",
  "backup_failed",
  "certificate_failed",
  "volume_near_full",
  "token_expiring",
  "token_expired",
  "master_key_not_backed_up",
]).annotate({
  identifier: "AlertKind",
  description:
    "`dependency_ready_timeout`: a server started after a dependency failed to become ready in time. `ready_timeout`: a server is not ready after its readiness timeout. `crash_loop_halted`: alloco stopped restarting a crashing server. `backup_failed`: a volume backup failed. `certificate_failed`: TLS certificate issuance or renewal failed. `volume_near_full`: a volume is close to its disk or inode limit. `token_expiring`: an API token expires within 7 days. `token_expired`: an API token has expired. `master_key_not_backed_up`: no administrator has confirmed a backup of the node master key.",
});
export type AlertKind = typeof AlertKind.Type;

export const AlertChangedEvent = committed("alert.changed", {
  kind: AlertKind,
  state: Schema.Literals(["open", "acknowledged", "resolved"]),
}).annotate({
  identifier: "AlertChangedEvent",
  description:
    "Emitted when an alert is raised, updated, acknowledged, or resolved. `resourceId` is the alert ID. Refetch `/v1/alerts`.",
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
  description: "Emitted when a resource is created or updated. Refetch its snapshot if displayed.",
});

export const ResourceDeletedEvent = committed("resource.deleted", {
  volumeId: Schema.optionalKey(Ids.VolumeId),
}).annotate({
  identifier: "ResourceDeletedEvent",
  description:
    "Emitted when a resource is deleted. Remove it from local state. For deleted backups, `volumeId` identifies the volume so access filtering matches backup list permissions.",
});

export const RightsChangedEvent = committed("rights.changed", {}).annotate({
  identifier: "RightsChangedEvent",
  description:
    "Emitted when grants, roles, tokens, sessions, or shares change. Open streams re-evaluate permissions before continuing and emit `capabilities.invalidated` when the caller's effective rights may have changed.",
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
    buildId: Schema.String.annotate({
      description:
        "Build ID of the running server. Clients loaded from a different build should reload.",
    }),
  }),
}).annotate({
  identifier: "ResetEvent",
  description:
    "The requested cursor cannot be replayed. Fetch fresh snapshots and resubscribe, or reload the UI if `buildId` changed.",
});

export const NodeUpdatingEvent = Schema.Struct({
  type: Schema.Literal("node.updating"),
  data: Schema.Struct({ kind: Schema.Literals(["update", "restart"]) }),
}).annotate({
  identifier: "NodeUpdatingEvent",
  description:
    "The node started its updater and is about to stop. Expect the stream to disconnect and reconnect with a `reset` event reporting the new `buildId`.",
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
