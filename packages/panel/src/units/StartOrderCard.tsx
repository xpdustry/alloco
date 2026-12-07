import { useQueries, useQuery } from "@tanstack/react-query";
import { ListOrdered } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { unitQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { answered, dataOf, failureOf, type RemoteData } from "../api/remote.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { sharedServers } from "../shares/shares.ts";
import { Badge } from "../ui/Badge.tsx";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { StartOrderDialog } from "./ChangeDialogs.tsx";
import { outsideChoices, outsideLabel, startsBefore, type OrderedServer } from "./startOrder.ts";

type Unit = Schemas["Unit"];

const useOrgServers = (org: string): RemoteData<ReadonlyArray<OrderedServer>> => {
  const { projectsRead, rows } = useOrgUnits(org);
  const failure = failureOf([projectsRead, ...rows.map((row) => row.read)]);
  if (failure !== null) return { state: "failed", ...failure };
  if (!answered(projectsRead) || rows.some((row) => row.units === undefined)) {
    return { state: "loading" };
  }
  return {
    state: "loaded",
    data: rows.flatMap((row) =>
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
  empty,
}: {
  readonly org: string;
  readonly ids: ReadonlyArray<string>;
  readonly servers: ReadonlyMap<string, OrderedServer>;
  readonly outsideNames: ReadonlyMap<string, string>;
  readonly shared: ReadonlySet<string>;
  readonly empty: string;
}) {
  if (ids.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {ids.map((id) => {
        const server = servers.get(id);
        return (
          <li key={id}>
            {server === undefined ? (
              <Badge tone="outline">{outsideLabel(id, outsideNames.get(id), shared.has(id))}</Badge>
            ) : (
              <Link
                to={paths.server(org, id, "settings")}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-0.5 text-sm hover:bg-muted"
              >
                <Icon name="server" className="size-3.5 text-muted-foreground" />
                {server.name}
                <span className="text-xs text-muted-foreground">{server.project}</span>
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function StartOrderCard({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const update = useCapability({ action: "unit.update", targets: { unit: unit.id } });
  const serversRead = useOrgServers(org);
  const servers = dataOf(serversRead);
  const [editing, setEditing] = useState(false);
  const byId = new Map((servers ?? []).map((server) => [server.id, server]));
  const before = startsBefore(servers ?? [], unit.id).map((server) => server.id);
  const sharedNames = useSharedServers(org);
  const shared = new Set(sharedNames.keys());
  const outside = servers === undefined ? [] : outsideChoices(servers, unit, [...shared]);
  const readNames = useOutsideNames(outside.filter((id) => !shared.has(id)));
  const outsideNames = new Map([...readNames, ...sharedNames]);
  return (
    <Card>
      <CardHeader
        title={
          <>
            <ListOrdered aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            Start order
          </>
        }
        description="This server waits for its startup dependencies to be running before starting."
        actions={
          <GatedButton
            gate={update}
            size="sm"
            disabled={servers === undefined}
            onClick={() => setEditing(true)}
          >
            <Icon name="edit" />
            Edit start order…
          </GatedButton>
        }
      />
      {serversRead.state === "failed" ? (
        <ProblemBanner
          className="mx-4 mt-4"
          title="Could not load the organisation's servers"
          hint="Retry to edit the start order."
          error={serversRead.error}
          onRetry={serversRead.retry}
        />
      ) : null}
      <CardBody className="grid gap-4 sm:grid-cols-2">
        <section aria-label="Starts after" className="flex flex-col gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">Starts after</h4>
          <ServerLinks
            org={org}
            ids={unit.startsAfter}
            servers={byId}
            outsideNames={outsideNames}
            shared={shared}
            empty="Does not wait for any other servers"
          />
        </section>
        <section aria-label="Starts before" className="flex flex-col gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">Starts before</h4>
          <ServerLinks
            org={org}
            ids={before}
            servers={byId}
            outsideNames={outsideNames}
            shared={shared}
            empty="No other servers wait for this one"
          />
        </section>
      </CardBody>
      {editing && servers !== undefined ? (
        <StartOrderDialog
          unit={unit}
          servers={servers}
          outside={outside}
          shared={shared}
          outsideNames={outsideNames}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </Card>
  );
}
