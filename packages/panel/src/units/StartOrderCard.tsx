import { useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { unitQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { answered, failureOf } from "../api/remote.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { sharedServers } from "../shares/shares.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { FieldRow } from "../ui/FieldRow.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { useScrollEdges } from "../ui/scrollEdges.ts";
import { SettingsGroup } from "../ui/SettingsGroup.tsx";
import { StartOrderDialog } from "./ChangeDialogs.tsx";
import { EditSetting } from "./Setting.tsx";
import { outsideOrder, outsideLabel, startsBefore, type OrderedServer } from "./startOrder.ts";

type Unit = Schemas["Unit"];

const useOrgServers = (org: string) => {
  const { projectsRead, rows } = useOrgUnits(org);
  const failure = failureOf([projectsRead, ...rows.map((row) => row.read)]);
  return {
    failure,
    loading:
      failure === null && (!answered(projectsRead) || rows.some((row) => row.units === undefined)),
    servers: rows.flatMap((row) =>
      (row.units ?? []).map((unit) => ({
        id: unit.id,
        name: unit.name,
        project: row.project.name,
        startsAfter: unit.startsAfter,
      })),
    ),
  };
};

const useSharedServers = (org: string): ReadonlyMap<string, string> => {
  const gate = useCapability({ action: "share.list", targets: { org } });
  const shares = useQuery({ ...orgSharesQuery(org), enabled: gate.allowed });
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- only labels a server as shared rather than outside; it stays listed and pickable either way.
  const incoming = gate.allowed ? (shares.data?.incoming ?? []) : [];
  return new Map(sharedServers(incoming).map((server) => [server.id, server.name] as const));
};

const useOutsideNames = (ids: ReadonlyArray<string>): ReadonlyMap<string, string> => {
  const reads = useQueries({ queries: ids.map((id) => ({ ...unitQuery(id), retry: false })) });
  return new Map(
    ids.flatMap((id, index) => {
      const name = reads[index]?.data?.unit.name;
      return name === undefined ? [] : [[id, name] as const];
    }),
  );
};

function ServerLinks({
  org,
  ids,
  servers,
  outsideNames,
  shared,
  home,
  label,
}: {
  readonly org: string;
  readonly ids: ReadonlyArray<string>;
  readonly servers: ReadonlyMap<string, OrderedServer>;
  readonly outsideNames: ReadonlyMap<string, string>;
  readonly shared: ReadonlySet<string>;
  /** The project named by the page already, so only the others are. */
  readonly home: string | undefined;
  readonly label: string;
}) {
  const edges = useScrollEdges("y");
  if (ids.length === 0) return <span className="text-muted-foreground">None</span>;
  return (
    <ul
      ref={edges.watch}
      onScroll={edges.onScroll}
      aria-label={label}
      className={cn("flex max-h-32 min-w-0 flex-wrap gap-1 overflow-y-auto", edges.fade)}
    >
      {ids.map((id) => {
        const server = servers.get(id);
        return (
          <li key={id} className="flex max-w-full min-w-0">
            {server === undefined ? (
              <Badge
                tone="outline"
                size="sm"
                className="h-auto max-w-full py-0.5 wrap-anywhere whitespace-normal"
              >
                {outsideLabel(id, outsideNames.get(id), shared.has(id))}
              </Badge>
            ) : (
              <Link
                to={paths.server(org, id, "settings")}
                className="touch-target inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded-md border px-1.5 text-xs focus-ring-inset hover:bg-muted pointer-coarse:min-h-11"
              >
                <Icon name="server" className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate">{server.name}</span>
                {server.project === home ? null : (
                  <span className="truncate text-2xs text-muted-foreground">{server.project}</span>
                )}
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Loading() {
  return <span className="text-muted-foreground">Loading…</span>;
}

export function StartOrderCard({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const update = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const { servers, failure, loading } = useOrgServers(org);
  const [editing, setEditing] = useState<ReadonlyArray<OrderedServer> | null>(null);
  const byId = new Map(servers.map((server) => [server.id, server]));
  const before = startsBefore(servers, unit.id).map((server) => server.id);
  const sharedNames = useSharedServers(org);
  const shared = new Set(sharedNames.keys());
  const unknown = outsideOrder(servers, unit).filter((id) => !shared.has(id));
  const readNames = useOutsideNames(loading || failure !== null ? [] : unknown);
  const outsideNames = new Map([...readNames, ...sharedNames]);
  const home = byId.get(unit.id)?.project;
  const links = { org, servers: byId, outsideNames, shared, home };
  return (
    <SettingsGroup
      title="Start order"
      actions={
        <EditSetting
          label="Edit start order"
          gate={update}
          disabled={loading || failure !== null}
          onClick={() => setEditing(servers)}
        />
      }
    >
      {failure !== null ? (
        <ProblemBanner
          raised={false}
          className="m-4"
          title="Could not load the organisation’s servers"
          error={failure.error}
          onRetry={failure.retry}
        />
      ) : null}
      <div aria-busy={loading}>
        <FieldRow
          label="Wait for"
          value={
            loading && unknown.length > 0 ? (
              <Loading />
            ) : (
              <ServerLinks {...links} label="Wait for" ids={unit.startsAfter} />
            )
          }
        />
        {failure !== null ? null : (
          <FieldRow
            label="Starts before"
            value={
              loading ? <Loading /> : <ServerLinks {...links} label="Starts before" ids={before} />
            }
          />
        )}
      </div>
      {editing !== null ? (
        <StartOrderDialog
          unit={unit}
          servers={loading || failure !== null ? editing : servers}
          shared={shared}
          outsideNames={outsideNames}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </SettingsGroup>
  );
}
