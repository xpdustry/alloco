import type { Schemas } from "../api/client.ts";

export type ActorKind = "system" | "agent" | "person" | "organisation";

export interface ActorView {
  readonly kind: ActorKind;
  readonly name: string;
  readonly owner: string | null;
  readonly removed: boolean;
}

export const actorDisplay = (
  entry: Pick<Schemas["HistoryEntry"], "actor" | "actorName">,
): ActorView => {
  if (entry.actor === "system") {
    return { kind: "system", name: "alloco", owner: null, removed: false };
  }
  if (entry.actor === "other-organisation") {
    return { kind: "organisation", name: "The other organisation", owner: null, removed: false };
  }
  const kind: ActorKind = entry.actor.startsWith("token:") ? "agent" : "person";
  if (entry.actorName === null) {
    return { kind, name: "Removed account", owner: null, removed: true };
  }
  return {
    kind,
    name: entry.actorName.name,
    owner: entry.actorName.ownerName,
    removed: false,
  };
};
