import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ArrowRight, Globe } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import { portsQuery, projectQuery, useAddPort, useRemovePort } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { domainsQuery } from "../api/network.ts";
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
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { SortedTable, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { AddressLine, type AddressSummary } from "./Addresses.tsx";
import { formatHostPort } from "./addressFormat.ts";
import { useNodeAddresses } from "./DnsRecordList.tsx";
import { certificateState, endpointsForPort, portAccess, portsForDomain } from "./domains.ts";
import { DomainsCard } from "./DomainsCard.tsx";
import { ADDRESS_COLUMN } from "./networkTable.ts";
import { LIVE_PORT, PortEditDialog } from "./PortEditDialog.tsx";
import { Requests } from "./Requests.tsx";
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
    await send(first);
    if (!open.current) return;
    if (then !== undefined) {
      setDraft({ ...draft, protocol: "udp" });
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
          <DialogCancel onClick={close} />
          <Button
            variant="default"
            disabled={problem !== null}
            loading={add.isPending}
            onClick={() => {
              submit().catch(() => undefined);
            }}
          >
            {draft.protocol === "both" ? "Add ports" : "Add port"}
          </Button>
        </>
      }
    >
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
    return (
      <Button
        size="icon-sm"
        variant="ghost"
        className="ends-row"
        aria-label="Removing port"
        loading
      />
    );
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
      label: "Remove port…",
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
      className="ends-row"
      entries={entries}
    />
  );
}

type Port = Schemas["UnitPort"];
type Domain = Schemas["Domain"];

function LinkedDomains({
  port,
  domains,
}: {
  readonly port: Port;
  readonly domains: ReadonlyArray<Domain>;
}) {
  const endpoints = domains.flatMap((domain) =>
    endpointsForPort(domain, port).map((text): AddressSummary => ({
      kind: domain.kind === "direct" ? "port" : "domain",
      text,
      certificate: domain.kind === "http" ? certificateState(domain) : null,
      redirects: domain.kind === "http" && domain.redirect !== null,
    })),
  );
  const [only] = endpoints;
  if (only === undefined) return null;
  // One address reads better than a menu of one.
  if (endpoints.length === 1) return <AddressLine address={only} />;
  return (
    <Popover>
      <PopoverTrigger
        aria-description="Public access"
        className="touch-target flex min-h-6 shrink-0 items-center gap-1.5 rounded-sm text-xs text-addr-domain focus-ring hover:underline pointer-coarse:min-h-11"
      >
        {port.hostPort === null ? <Globe aria-hidden className="size-3.5" /> : null}
        {endpoints.length} addresses
        <Icon name="chevronDown" className="size-3" />
      </PopoverTrigger>
      <PopoverContent align="start" className="gap-2 overflow-y-auto p-3">
        <PopoverTitle className="text-xs">
          Domains on {port.containerPort}/{port.protocol}
        </PopoverTitle>
        {endpoints.map((address) => (
          <AddressLine key={address.text} address={address} />
        ))}
      </PopoverContent>
    </Popover>
  );
}

type Access = ReturnType<typeof portAccess>;

const ACCESS_HINTS = {
  Private: "Use the internal address to connect from other servers in this project.",
  Public: "A domain on another server routes requests to this port.",
  Unknown: "Alloco couldn’t confirm whether a domain routes to this port.",
} satisfies Record<Access, string>;

function AccessHint({ access }: { readonly access: Access }) {
  const hint = ACCESS_HINTS[access];
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={250}
        className="touch-target min-h-6 cursor-help rounded-sm text-muted-foreground underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 focus-ring pointer-coarse:min-h-11"
        aria-description={hint}
      >
        {access}
      </PopoverTrigger>
      <PopoverContent side="top" size="note">
        {hint}
      </PopoverContent>
    </Popover>
  );
}

function AccessCell({
  port,
  domains,
  access,
}: {
  readonly port: Port;
  readonly domains: ReadonlyArray<Domain>;
  readonly access: Access;
}) {
  const { addresses } = useNodeAddresses();
  const address = port.hostPort === null ? null : formatHostPort(port.hostPort, addresses);
  if (access !== "Public" || (address === null && domains.length === 0)) {
    return <AccessHint access={access} />;
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {address === null ? null : address.startsWith(":") ? (
        <span className="inline-flex items-center gap-1.5 font-mono">
          <Globe aria-hidden className="size-3.5 text-addr-port" />
          <span className="sr-only">Public port</span>
          {address}
        </span>
      ) : (
        <AddressLine address={{ kind: "port", text: address }} />
      )}
      {domains.length ? <LinkedDomains port={port} domains={domains} /> : null}
    </div>
  );
}

const protocolOf = (port: Port) => (port.http ? "HTTP" : port.protocol.toUpperCase());

function PortRow({
  unit,
  port,
  domains,
  access,
  gate,
  removing,
  onEdit,
  onRemove,
}: {
  readonly unit: Unit;
  readonly port: Port;
  readonly domains: ReadonlyArray<Domain>;
  readonly access: Access;
  readonly gate: Capability;
  readonly removing: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  return (
    <Tr className="copy-room @max-xl:grid @max-xl:grid-cols-label-value @max-xl:items-center @max-xl:gap-y-1 @max-xl:py-2 phone:@max-xl:gap-y-0 phone:@max-xl:py-1 @max-xl:[&>td]:px-4">
      <Td className="py-1 @max-xl:flex @max-xl:h-auto @max-xl:min-w-0 @max-xl:items-center @max-xl:py-0 @max-xl:pr-0 pointer-coarse:py-0">
        <AccessCell port={port} domains={domains} access={access} />
      </Td>
      <Td className="@max-xl:col-start-1 @max-xl:row-start-2 @max-xl:flex @max-xl:h-auto @max-xl:min-w-0 @max-xl:items-center @max-xl:pr-0">
        <div className="flex items-center gap-2">
          <ArrowRight
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground phone:hidden"
          />
          <AddressLine address={{ kind: "inside", text: `${unit.name}:${port.containerPort}` }} />
        </div>
      </Td>
      <Td className="@max-xl:col-start-2 @max-xl:row-start-2 @max-xl:flex @max-xl:h-auto @max-xl:items-center @max-xl:justify-end">
        <Badge tone={port.http ? "web" : "outline"}>{protocolOf(port)}</Badge>
      </Td>
      <Td className="text-right @max-xl:col-start-2 @max-xl:row-start-1 @max-xl:flex @max-xl:h-auto @max-xl:items-center @max-xl:justify-end desk:@max-xl:-my-1">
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

function PortConsequences({
  port,
  data,
}: {
  readonly port: Port;
  readonly data: Schemas["DomainList"];
}) {
  // The domain's own port is what releases it, including redirects. A path
  // or another protocol sharing a host port is not a claim on this port.
  const released = data.domains.filter((domain) => domain.portId === port.id);
  const paths = data.domains.flatMap((domain) =>
    domain.kind === "http" && domain.portId !== port.id ? endpointsForPort(domain, port) : [],
  );
  const routed = port.http && data.routedPortIds?.includes(port.id) !== false;
  return (
    <>
      {released.length > 0 ? (
        <div>
          <p>Alloco will release these domains and remove any DNS records it manages for them.</p>
          <ul className="mt-1 font-mono text-xs text-foreground">
            {released.map(({ hostname }) => (
              <li key={hostname}>{hostname}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {routed || paths.length > 0 ? (
        <div>
          <p>Path routes to this port will be removed, including any from other servers.</p>
          <ul className="mt-1 font-mono text-xs text-foreground">
            {paths.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

function RemovePortDialog({
  unit,
  port,
  gate,
  ports,
  remove,
  onClose,
}: {
  readonly unit: Unit;
  readonly port: Port;
  readonly gate: Capability;
  readonly ports: UseQueryResult<Schemas["PortList"]>;
  readonly remove: ReturnType<typeof useRemovePort>;
  readonly onClose: () => void;
}) {
  const domains = useQuery({ ...domainsQuery(unit.id), refetchOnMount: "always" });
  const locked = port.hostPort !== null && isActive(unit.observedState);
  const checking = domains.isFetching || ports.isFetching;
  const failed = domains.isError || ports.isError;
  return (
    <ConfirmDialog
      title={`Remove port ${port.containerPort}/${port.protocol} from ${unit.name}?`}
      confirmLabel="Remove port"
      pending={remove.isPending}
      confirmDisabled={locked || !gate.allowed || domains.data === undefined || checking || failed}
      onClose={onClose}
      onConfirm={() => remove.mutate(port.id, { onSuccess: onClose })}
    >
      {locked ? <p>{LIVE_PORT}</p> : null}
      {!gate.allowed ? <p>{gate.reason}</p> : null}
      {port.hostPort === null ? (
        <p>Other servers in this project will lose access through this port.</p>
      ) : (
        <p>
          This also frees public port {port.hostPort}/{port.protocol}.
        </p>
      )}
      {failed ? (
        <ProblemBanner
          title="Could not check the port and its domains"
          error={ports.error ?? domains.error}
          retrying={checking}
          onRetry={() => {
            if (ports.isError) void ports.refetch();
            void domains.refetch();
          }}
        />
      ) : (
        <Loaded query={domains}>{(data) => <PortConsequences port={port} data={data} />}</Loaded>
      )}
    </ConfirmDialog>
  );
}

const linkedDomains = (
  ports: ReadonlyArray<Port> | undefined,
  domains: ReadonlyArray<Domain> | undefined,
) => {
  const links = new Map<string, Domain[]>();
  if (!ports || !domains) return links;
  for (const domain of domains) {
    for (const port of portsForDomain(domain, ports)) {
      const linked = links.get(port.id);
      if (linked) linked.push(domain);
      else links.set(port.id, [domain]);
    }
  }
  return links;
};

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
  const domains = useQuery(domainsQuery(unit.id));
  const links = linkedDomains(ports.data?.ports, domains.data?.domains);
  const remove = useRemovePort(unit.id);
  const accessOf = (port: Port) =>
    portAccess(port, links.get(port.id) ?? [], domains.data?.routedPortIds);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Schemas["UnitPort"] | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const removing = ports.data?.ports.find((port) => port.id === removingId);
  const gate = org === undefined ? READING_ORG : write;
  return (
    <Group
      className="@container"
      icon="plug"
      title="Ports"
      count={ports.data?.ports.length || undefined}
      actions={
        <GatedButton gate={gate} onClick={() => setAdding(true)}>
          <Icon name="plus" />
          Add port
        </GatedButton>
      }
    >
      <Loaded query={ports} className="m-4">
        {({ ports: list }) =>
          list.length === 0 ? (
            <p className="px-4 py-3.5 text-sm text-muted-foreground">
              No ports yet. Add a port for other servers in this project. Publish it for external
              access.
            </p>
          ) : (
            <SortedTable
              className="table-fixed text-xs @max-xl:block @max-xl:[&_tbody]:block @max-xl:[&_thead]:hidden"
              columns={[
                { label: "Access", className: ADDRESS_COLUMN },
                "Internal address",
                { label: "Protocol", className: "w-28" },
                { label: "Actions", hidden: true, className: "w-14 pointer-coarse:w-17" },
              ]}
              rows={list}
              sortBy={{
                Access: (port) => `${accessOf(port)} ${port.hostPort ?? ""}`,
                "Internal address": (port) => port.containerPort,
                Protocol: protocolOf,
              }}
            >
              {(port) => (
                <PortRow
                  key={port.id}
                  unit={unit}
                  port={port}
                  domains={links.get(port.id) ?? []}
                  access={accessOf(port)}
                  gate={remove.isPending ? REMOVING : gate}
                  removing={remove.isPending && remove.variables === port.id}
                  onEdit={() => setEditing(port)}
                  onRemove={() => setRemovingId(port.id)}
                />
              )}
            </SortedTable>
          )
        }
      </Loaded>
      {adding && org !== undefined ? (
        <AddPortFor unit={unit} org={org} onClose={() => setAdding(false)} />
      ) : null}
      {removing === undefined ? null : (
        <RemovePortDialog
          unit={unit}
          port={removing}
          gate={gate}
          ports={ports}
          remove={remove}
          onClose={() => setRemovingId(null)}
        />
      )}
      {editing !== null && org !== undefined ? (
        <PortEditDialog
          unitId={unit.id}
          org={org}
          port={editing}
          running={isActive(unit.observedState)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </Group>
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
    <>
      <Ports unit={unit} org={org} write={write} />
      <DomainsCard unit={unit} org={org} write={write} />
      <Requests unit={unit} />
    </>
  );
}
