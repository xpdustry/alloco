import type { Events, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

export const resourceChanged = (event: {
  readonly scope: Events.EventScope;
  readonly resourceId: Ids.AnyId | null;
  readonly revision: number | null;
  readonly kind: Events.ResourceKind;
  readonly now: number;
}): Events.EventDraft => ({
  type: "resource.changed",
  at: DateTime.makeUnsafe(event.now),
  scope: event.scope,
  resourceId: event.resourceId,
  revision: event.revision,
  data: { kind: event.kind },
});

export const nodeIdentityChanged = (now: number) =>
  resourceChanged({ scope: "node", resourceId: null, revision: null, kind: "node_identity", now });

export const resourceDeleted = (event: {
  readonly scope: Events.EventScope;
  readonly resourceId: Ids.AnyId;
  readonly now: number;
  /** The volume a deleted backup held: what decides who hears of it, once its row is gone. */
  readonly volumeId?: Ids.VolumeId | undefined;
}): Events.EventDraft => ({
  type: "resource.deleted",
  at: DateTime.makeUnsafe(event.now),
  scope: event.scope,
  resourceId: event.resourceId,
  revision: null,
  data: event.volumeId === undefined ? {} : { volumeId: event.volumeId },
});

export const alertChanged = (alert: {
  readonly id: Ids.AlertId;
  readonly kind: Events.AlertKind;
  readonly scope: Events.EventScope;
  readonly state: "open" | "acknowledged" | "resolved";
  readonly at: number;
}): Events.EventDraft => ({
  type: "alert.changed",
  at: DateTime.makeUnsafe(alert.at),
  scope: alert.scope,
  resourceId: alert.id,
  revision: null,
  data: { kind: alert.kind, state: alert.state },
});
