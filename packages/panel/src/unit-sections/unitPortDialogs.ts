import { Access, Catalog, Gateway } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { makeUnitDialog } from "./makeUnitDialog.ts";
import { publishNotes } from "./unitDomainViews.ts";
import type { FormField } from "./unitFormSpec.ts";
import { AddPorts, PublishPort } from "./unitNetworkApi.ts";
import {
  containerPortProblem,
  EMPTY_PORT,
  exposureOf,
  freePortsHint,
  nextFreePort,
  portCreatesOf,
  PortDraft,
  portIn,
  portLabel,
  protocolsOf,
  publicPortProblem,
  rangesHint,
} from "./unitPortDraft.ts";

const PublicPortsSchema = {
  orgName: Schema.String,
  ranges: Access.PortRange.pipe(Schema.Array, Schema.NullOr),
  claims: Schema.Array(Schema.Struct({ hostPort: Schema.Finite, protocol: Catalog.Protocol })),
};

const AddPortSubject = Schema.Struct({
  unit: Catalog.Unit,
  ports: Schema.Array(Catalog.UnitPort),
  ...PublicPortsSchema,
});
type AddPortSubject = typeof AddPortSubject.Type;

const isProtocol = Schema.is(PortDraft.fields.protocol);
const isExposure = Schema.is(PortDraft.fields.exposure);

export const { definition: AddPortDialog } = makeUnitDialog({
  name: "AddPortDialog",
  subject: AddPortSubject,
  draft: PortDraft,
  title: () => "Add port",
  description: () =>
    "Ports are reachable by other servers in this project. Publish a port or attach a domain to expose it publicly.",
  submitLabel: ({ protocol }) => (protocol === "both" ? "Add ports" : "Add port"),
  words: { container: "container port", protocol: "protocol", exposure: "exposure", host: "port" },
  nameOf: ({ unit }) => unit.name,
  revisionOf: () => null,
  freshen: (_, latest) => latest,
  draftOf: () => EMPTY_PORT,
  fields: (draft, subject) => {
    const exposure = exposureOf(draft);
    const protocols = protocolsOf(draft.protocol);
    const free = nextFreePort(draft.host, protocols, subject);
    return [
      {
        kind: "row",
        key: "port",
        fields: [
          {
            kind: "text",
            key: "container",
            label: "Container port",
            quiet: true,
            numeric: true,
            mono: true,
            width: "w-24",
            placeholder: "8080",
            value: draft.container,
            error: draft.container === "" ? null : containerPortProblem(draft, subject.ports),
            set: (container) => ({ ...draft, container }),
          },
          {
            kind: "pills",
            key: "protocol",
            label: "Protocol",
            value: draft.protocol,
            options: [
              { value: "tcp", label: "TCP" },
              { value: "udp", label: "UDP" },
              { value: "both", label: "Both" },
            ],
            set: (protocol) => (isProtocol(protocol) ? { ...draft, protocol } : draft),
          },
          {
            kind: "pills",
            key: "exposure",
            label: "Exposure",
            value: exposure,
            options: [
              { value: "private", label: "Private" },
              { value: "http", label: "Domain (HTTP)", disabled: draft.protocol === "udp" },
              { value: "public", label: "Public port" },
            ],
            set: (next) => (isExposure(next) ? { ...draft, exposure: next } : draft),
          },
        ],
      },
      ...(exposure === "public"
        ? ([
            {
              kind: "text",
              key: "host",
              label: "Public port",
              hint: rangesHint(subject),
              numeric: true,
              mono: true,
              width: "w-28",
              value: draft.host,
              error:
                draft.host === "" && subject.ranges?.length !== 0
                  ? null
                  : publicPortProblem(draft.host, protocols, subject),
              placeholder: free === null ? "" : `${free}`,
              beside: {
                label:
                  free === null && subject.ranges !== null ? "No free ports" : "Pick free port",
                disabled: free === null,
                set: () => ({ ...draft, host: free === null ? draft.host : `${free}` }),
              },
              set: (host) => ({ ...draft, host }),
            },
          ] satisfies ReadonlyArray<FormField<PortDraft>>)
        : []),
    ];
  },
  problemIn: (draft, subject) =>
    containerPortProblem(draft, subject.ports) ??
    (exposureOf(draft) === "public"
      ? publicPortProblem(draft.host, protocolsOf(draft.protocol), subject)
      : null),
  submit: (draft, { unit, ports }) =>
    AddPorts.make({ unitId: unit.id, ports: portCreatesOf(draft), present: ports }),
  done: ({ protocol }) => (protocol === "both" ? "Ports added" : "Port added"),
});

const PublishPortSubject = Schema.Struct({
  port: Catalog.UnitPort,
  running: Schema.Boolean,
  domains: Schema.Array(Gateway.Domain),
  ...PublicPortsSchema,
});
type PublishPortSubject = typeof PublishPortSubject.Type;

export const LIVE_PORT = "Stop the server before changing or unpublishing its public port.";

const PublishDraft = Schema.Struct({ isPublic: Schema.Boolean, host: Schema.String });

const isHeldOpen = ({ port, running }: PublishPortSubject) => running && port.hostPort !== null;

export const { definition: PublishPortDialog } = makeUnitDialog({
  name: "PublishPortDialog",
  subject: PublishPortSubject,
  draft: PublishDraft,
  title: ({ port }) =>
    port.hostPort === null
      ? `Publish ${portLabel(port)}`
      : `Edit public port for ${portLabel(port)}`,
  description: () =>
    "Exposes this port publicly on the node's address so anyone on the internet can connect.",
  submitLabel: (_, { port }) => (port.hostPort === null ? "Publish" : "Save port"),
  aside: {
    label: "Make private",
    draft: { isPublic: false, host: "" },
    shown: ({ port }) => port.hostPort !== null,
    blocked: isHeldOpen,
  },
  words: { isPublic: "access", host: "public port" },
  nameOf: ({ port }) => `Port ${portLabel(port)}`,
  revisionOf: () => null,
  freshen: ({ port }, latest) => ({ ...latest, port }),
  draftOf: ({ port }) => ({ isPublic: true, host: `${port.hostPort ?? ""}` }),
  fields: (draft, subject) => {
    const { port, running } = subject;
    const protocols = protocolsOf(port.protocol);
    const problem = publicPortProblem(draft.host, protocols, subject);
    const offer = problem === null ? null : nextFreePort(draft.host, protocols, subject);
    const notes = publishNotes(subject.domains, port);
    return [
      {
        kind: "text",
        key: "host",
        label: "Public port",
        hint: freePortsHint(protocols, subject),
        numeric: true,
        mono: true,
        width: "w-28",
        value: draft.host,
        error: draft.host === "" ? null : problem,
        placeholder: offer === null ? "" : `${offer}`,
        ...(offer === null
          ? {}
          : {
              beside: { label: `Use ${offer}`, set: () => ({ ...draft, host: `${offer}` }) },
            }),
        set: (host) => ({ ...draft, host }),
      },
      ...(notes.kept === null
        ? []
        : ([
            { kind: "aside", key: "kept", tone: "info", words: notes.kept },
          ] satisfies ReadonlyArray<FormField<typeof PublishDraft.Type>>)),
      ...(notes.direct === null
        ? []
        : ([
            { kind: "aside", key: "direct", tone: "warning", words: notes.direct },
          ] satisfies ReadonlyArray<FormField<typeof PublishDraft.Type>>)),
      ...(running
        ? ([
            {
              kind: "aside",
              key: "running",
              tone: port.hostPort === null ? "info" : "warning",
              words:
                port.hostPort === null
                  ? "This server is running. The public port will be published the next time it starts."
                  : `This server is running and currently holds this port. ${LIVE_PORT}`,
            },
          ] satisfies ReadonlyArray<FormField<typeof PublishDraft.Type>>)
        : []),
    ];
  },
  problemIn: (draft, subject) =>
    isHeldOpen(subject)
      ? LIVE_PORT
      : publicPortProblem(draft.host, protocolsOf(subject.port.protocol), subject),
  submit: (draft, { port }) =>
    PublishPort.make({
      unitId: port.unitId,
      portId: port.id,
      hostPort: draft.isPublic ? portIn(draft.host) : null,
    }),
  done: ({ isPublic, host }) => (isPublic ? `Port published on ${host}` : "Port is private"),
});
