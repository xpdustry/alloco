import { useQuery } from "@tanstack/react-query";

import { healthzQuery } from "../api/client.ts";
import { useLiveness, type Liveness } from "../api/events.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { StatusDot } from "../ui/StatusDot.tsx";

interface Presence {
  readonly tone: "danger" | "ok" | "warn" | "busy";
  readonly label: string;
}

const PRESENCES: Readonly<Record<Liveness["state"], Presence>> = {
  live: { tone: "ok", label: "Live" },
  reconnecting: { tone: "warn", label: "Reconnecting" },
  connecting: { tone: "busy", label: "Connecting" },
  updating: { tone: "busy", label: "Updating…" },
  offline: { tone: "danger", label: "Offline" },
};

/** Whether what is on screen is live. */
export function PresenceLine() {
  const health = useQuery(healthzQuery);
  const live = useLiveness();
  // An update the node announced explains a failed health read as well as a cut stream.
  const view =
    health.isError && live.state !== "updating" ? PRESENCES.offline : PRESENCES[live.state];
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-sidebar-foreground/70">
      <StatusDot tone={view.tone} className="size-1.5 shrink-0" />
      <span className="shrink-0">{view.label}</span>
    </span>
  );
}

/** The node's name and the version it runs. */
export function Release() {
  const name = useQuery(nodeIdentityQuery).data?.node.name;
  const version = useQuery(healthzQuery).data?.version;
  return (
    <>
      {name === undefined || name === "" ? null : <span className="truncate">{name}</span>}
      <span className="shrink-0">
        {version === undefined || version === "" ? "alloco" : `alloco ${version}`}
      </span>
    </>
  );
}
