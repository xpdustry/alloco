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

export const resourceDeleted = (event: {
  readonly scope: Events.EventScope;
  readonly resourceId: Ids.AnyId;
  readonly now: number;
}): Events.EventDraft => ({
  type: "resource.deleted",
  at: DateTime.makeUnsafe(event.now),
  scope: event.scope,
  resourceId: event.resourceId,
  revision: null,
  data: {},
});
