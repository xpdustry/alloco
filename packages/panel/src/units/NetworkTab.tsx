import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import { portsQuery, projectQuery, useAddPort, useRemovePort } from "../api/catalog.ts";
import { isApprovalPending, type Schemas } from "../api/client.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { ProblemError } from "../api/problem.ts";
import {
  EMPTY_PORT,
  portDraftProblem,
  portsOf,
  refusedClaims,
  type Claim,
} from "../projects/portDraft.ts";
import { PortFields, useOrgPorts, type OrgPorts } from "../projects/PortFields.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { AddressLine } from "./Addresses.tsx";
import { formatHostPort } from "./addressFormat.ts";
import { DomainsCard } from "./DomainsCard.tsx";
import { LIVE_PORT, PortEditDialog } from "./PortEditDialog.tsx";
import { isActive } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const isRefusedHostPort = (error: unknown) =>
  error instanceof ProblemError && error.code === "port_unavailable";

function AddPort({
  unit,
  ports,
  onClose,
}: {
  readonly unit: Unit;
  readonly ports: OrgPorts;
  readonly onClose: () => void;
}) {
  const add = useAddPort(unit.id);
  const [draft, setDraft] = useState(EMPTY_PORT);
  const [refused, setRefused] = useState<ReadonlyArray<Claim>>([]);
  // Set when the TCP half of "Both" pauses for approval, leaving UDP for the user to submit.
  const [queued, setQueued] = useState(false);
  // Guard in-flight requests on unmount so they neither submit the UDP half nor close a reopened dialog.
  const open = useRef(true);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- marks the dialog gone on unmount, so a request still in flight neither sends the UDP half nor closes a later dialog
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const close = () => {
    open.current = false;
    onClose();
  };
  const claims = [...ports.claims, ...refused];
  const problem = portDraftProblem(draft, ports.ranges ?? [], claims);
  const send = (port: Schemas["PortCreate"]) =>
    add.mutateAsync(port).catch((error: unknown) => {
      if (open.current && isRefusedHostPort(error)) {
        setRefused((previous) => [...previous, ...refusedClaims(draft)]);
      }
      throw error;
    });
  // "Both" creates TCP then UDP sequentially; on retry, skip TCP if already created.
  const submit = async () => {
    const [first, then] = portsOf(draft);
    if (first === undefined) return;
    const result = await send(first);
    if (!open.current) return;
    if (then !== undefined) {
      setDraft({ ...draft, protocol: "udp" });
      if (isApprovalPending(result)) {
        setQueued(true);
        return;
      }
      await send(then);
      if (!open.current) return;
    }
    close();
  };
  return (
    <Dialog
      open
      onClose={close}
      title="Add port"
      description="Ports are reachable by other servers in this project. Publish a port or attach a domain to expose it publicly."
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {queued ? "Done" : "Cancel"}
          </Button>
          <Button
            variant="default"
            disabled={problem !== null}
            loading={add.isPending}
            onClick={() => {
              setQueued(false);
              submit().catch(() => undefined);
            }}
          >
            {draft.protocol === "both" ? "Add ports" : "Add port"}
          </Button>
        </>
      }
    >
      {queued ? (
        <p
          role="status"
          className="mb-4 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
        >
          The TCP port was submitted for approval. Submit the UDP port now, or close to skip it.
        </p>
      ) : null}
      <PortFields value={draft} ports={ports} claims={claims} onChange={setDraft} />
      <ProblemBanner className="mt-4" error={add.error} />
    </Dialog>
  );
}

const READING_ORG: Capability = {
  state: "checking",
  allowed: false,
  reason: "Loading organisation…",
};

function PortActions({
  port,
  running,
  gate,
  removing,
  onEdit,
  onRemove,
}: {
  readonly port: Schemas["UnitPort"];
  readonly running: boolean;
  readonly gate: Capability;
  readonly removing: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  if (removing) {
    return <Button size="icon-sm" variant="ghost" aria-label="Removing port" loading />;
  }
  const locked =
    running && port.hostPort !== null && gate.allowed
      ? { disabled: true, reason: LIVE_PORT }
      : { disabled: !gate.allowed, reason: gate.reason };
  const entries: ReadonlyArray<MenuEntry> = [
    {
      key: "public",
      label: port.hostPort === null ? "Publish port…" : "Edit public port…",
      icon: "globe",
      onSelect: onEdit,
      ...locked,
    },
    {
      key: "remove",
      label: "Remove port",
      icon: "trash",
      danger: true,
      onSelect: onRemove,
      ...locked,
    },
  ];
  return (
    <Menu
      label={`Actions for ${port.containerPort}/${port.protocol}`}
      align="end"
      entries={entries}
    />
  );
}

function PublicCell({ port }: { readonly port: Schemas["UnitPort"] }) {
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- the port shows as `:port` until the node's address loads; the Overview and DNS records say when it could not.
  const nodeAddresses = useQuery(nodeIdentityQuery).data?.node.addresses ?? [];
  if (port.hostPort === null) {
    return <span className="text-xs text-muted-foreground">Private</span>;
  }
  return (
    <AddressLine address={{ kind: "port", text: formatHostPort(port.hostPort, nodeAddresses) }} />
  );
}

const PORT_SORTS = {
  Port: (port: Schemas["UnitPort"]) => port.containerPort,
  "Internal address": (port: Schemas["UnitPort"]) => port.containerPort,
  Public: (port: Schemas["UnitPort"]) => port.hostPort,
};

function PortRow({
  unit,
  port,
  gate,
  removing,
  onEdit,
  onRemove,
}: {
  readonly unit: Unit;
  readonly port: Schemas["UnitPort"];
  readonly gate: Capability;
  readonly removing: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  return (
    <Tr>
      <Td className="font-mono text-xs whitespace-nowrap">
        {port.containerPort}/{port.protocol}
        {port.http ? (
          <Badge tone="web" className="ml-2">
            HTTP
          </Badge>
        ) : null}
      </Td>
      <Td className="font-mono text-xs text-muted-foreground">
        {unit.name}:{port.containerPort}
      </Td>
      <Td>
        <PublicCell port={port} />
      </Td>
      <Td className="text-right">
        <PortActions
          port={port}
          running={isActive(unit.observedState)}
          gate={gate}
          removing={removing}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      </Td>
    </Tr>
  );
}

function Ports({
  unit,
  org,
  write,
}: {
  readonly unit: Unit;
  readonly org: string | undefined;
  readonly write: Capability;
}) {
  const ports = useQuery(portsQuery(unit.id));
  const remove = useRemovePort(unit.id);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Schemas["UnitPort"] | null>(null);
  const gate = org === undefined ? READING_ORG : write;
  return (
    <Card>
      <CardHeader
        title="Ports"
        actions={
          <GatedButton gate={gate} size="sm" onClick={() => setAdding(true)}>
            <Icon name="plus" />
            Add port
          </GatedButton>
        }
      />
      <Loaded query={ports} className="m-4">
        {({ ports: list }) =>
          list.length === 0 ? (
            <EmptyState icon="link" title="No ports yet">
              Add a port so other servers in this project can connect. Publish it or attach a domain
              to expose it to the internet.
            </EmptyState>
          ) : (
            <SortedTable
              columns={["Port", "Internal address", "Public", { label: "Actions", hidden: true }]}
              rows={list}
              sortBy={PORT_SORTS}
            >
              {(port) => (
                <PortRow
                  key={port.id}
                  unit={unit}
                  port={port}
                  gate={remove.isPending ? REMOVING : gate}
                  removing={remove.isPending && remove.variables === port.id}
                  onEdit={() => setEditing(port)}
                  onRemove={() => remove.mutate(port.id)}
                />
              )}
            </SortedTable>
          )
        }
      </Loaded>
      {adding && org !== undefined ? (
        <AddPortFor unit={unit} org={org} onClose={() => setAdding(false)} />
      ) : null}
      {editing !== null && org !== undefined ? (
        <PortEditDialog
          unitId={unit.id}
          org={org}
          port={editing}
          running={isActive(unit.observedState)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </Card>
  );
}

function AddPortFor({
  unit,
  org,
  onClose,
}: {
  readonly unit: Unit;
  readonly org: string;
  readonly onClose: () => void;
}) {
  return <AddPort unit={unit} ports={useOrgPorts(org)} onClose={onClose} />;
}

const REMOVING: Capability = { state: "checking", allowed: false, reason: "Removing a port…" };

export function NetworkTab({ unit }: { readonly unit: Unit }) {
  const write = useCapability({ action: "network.write", targets: { scope: `unit:${unit.id}` } });
  const org = useQuery(projectQuery(unit.projectId)).data?.project.organisationId;
  return (
    <div className="flex flex-col gap-4">
      <Ports unit={unit} org={org} write={write} />
      <DomainsCard unit={unit} org={org} write={write} />
    </div>
  );
}
