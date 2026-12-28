import { Access, Catalog, Gateway } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { Button } from "../../ui/Button.ts";
import { InlineCallout } from "../../ui/Callout.ts";
import { Pills } from "../../ui/FormRows.ts";
import { Glide } from "../../ui/Glide.ts";
import { makeFormDialog } from "../../ui/makeFormDialog.ts";
import { UnitTextField } from "../settings/unitFormFields.ts";
import { publishNotes } from "./unitDomainViews.ts";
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

const isProtocol = Schema.is(PortDraft.fields.protocol);
const isExposure = Schema.is(PortDraft.fields.exposure);

export const { definition: AddPortDialog } = makeFormDialog({
  name: "AddPortDialog",
  subject: AddPortSubject,
  draft: PortDraft,
  title: "Add port",
  description:
    "Ports are reachable by other servers in this project. Publish a port or attach a domain to expose it publicly.",
  submitLabel: ({ protocol }) => (protocol === "both" ? "Add ports" : "Add port"),
  words: { container: "container port", protocol: "protocol", exposure: "exposure", host: "port" },
  nameOf: ({ unit }) => unit.name,
  seed: () => EMPTY_PORT,
  blockedBy: (draft, subject) =>
    containerPortProblem(draft, subject.ports) ??
    (exposureOf(draft) === "public"
      ? publicPortProblem(draft.host, protocolsOf(draft.protocol), subject)
      : null),
  submit: (draft, { unit, ports }) =>
    AddPorts.make({ unitId: unit.id, ports: portCreatesOf(draft), present: ports }),
  done: ({ protocol }) => (protocol === "both" ? "Ports added" : "Port added"),
  body: (h, { draft, subject, disabled, dialog, patch }) => {
    const exposure = exposureOf(draft);
    const protocols = protocolsOf(draft.protocol);
    const free = nextFreePort(draft.host, protocols, subject);
    return [
      Glide(h, {
        content: h.div.class("grid gap-4"),
        children: [
          h.div
            .key("port")
            .class("flex flex-wrap items-start gap-x-4 gap-y-3")
            .children(
              UnitTextField(h, {
                key: "container",
                label: "Container port",
                quiet: true,
                numeric: true,
                mono: true,
                width: "w-24",
                placeholder: "8080",
                value: draft.container,
                error: draft.container === "" ? null : containerPortProblem(draft, subject.ports),
                disabled,
                decorate: (input) => dialog.initialFocus(input),
                onUpdate: (container) => patch({ container }),
              }),
              h.div
                .key("protocol")
                .class("flex min-w-0 flex-col gap-1.5")
                .children(
                  h.span
                    .class("text-xs text-muted-foreground")
                    .attr("aria-hidden", "true")
                    .children("Protocol"),
                  Pills(h, {
                    key: "protocol",
                    label: "Protocol",
                    reveals: true,
                    value: draft.protocol,
                    items: [
                      { value: "tcp", label: "TCP" },
                      { value: "udp", label: "UDP" },
                      { value: "both", label: "Both" },
                    ],
                    disabled,
                    onPick: (protocol) => patch(isProtocol(protocol) ? { protocol } : {}),
                  }),
                ),
              h.div
                .key("exposure")
                .class("flex min-w-0 flex-col gap-1.5")
                .children(
                  h.span
                    .class("text-xs text-muted-foreground")
                    .attr("aria-hidden", "true")
                    .children("Exposure"),
                  Pills(h, {
                    key: "exposure",
                    label: "Exposure",
                    reveals: true,
                    value: exposure,
                    items: [
                      { value: "private", label: "Private" },
                      { value: "http", label: "Domain (HTTP)", disabled: draft.protocol === "udp" },
                      { value: "public", label: "Public port" },
                    ],
                    disabled,
                    onPick: (next) => patch(isExposure(next) ? { exposure: next } : {}),
                  }),
                ),
            ),
          exposure === "public"
            ? UnitTextField(h, {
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
                disabled,
                onUpdate: (host) => patch({ host }),
                beside: [
                  Button(h, {
                    size: "sm",
                    variant: "outline",
                    disabled: disabled || free === null,
                    onPress: patch({ host: free === null ? draft.host : `${free}` }),
                    children: [
                      free === null && subject.ranges !== null ? "No free ports" : "Pick free port",
                    ],
                  }),
                ],
              })
            : null,
        ],
      }),
    ];
  },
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

export const { definition: PublishPortDialog } = makeFormDialog({
  name: "PublishPortDialog",
  subject: PublishPortSubject,
  draft: PublishDraft,
  title: ({ port }) =>
    port.hostPort === null
      ? `Publish ${portLabel(port)}`
      : `Edit public port for ${portLabel(port)}`,
  description:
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
  seed: ({ port }) => ({ isPublic: true, host: `${port.hostPort ?? ""}` }),
  blockedBy: (draft, subject) =>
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
  body: (h, { draft, subject, disabled, dialog, patch }) => {
    const { port, running } = subject;
    const protocols = protocolsOf(port.protocol);
    const problem = publicPortProblem(draft.host, protocols, subject);
    const offer = problem === null ? null : nextFreePort(draft.host, protocols, subject);
    const notes = publishNotes(subject.domains, port);
    return [
      UnitTextField(h, {
        key: "host",
        label: "Public port",
        hint: freePortsHint(protocols, subject),
        numeric: true,
        mono: true,
        width: "w-28",
        value: draft.host,
        error: draft.host === "" ? null : problem,
        placeholder: offer === null ? "" : `${offer}`,
        disabled,
        decorate: (input) => dialog.initialFocus(input),
        onUpdate: (host) => patch({ host }),
        beside:
          offer === null
            ? []
            : [
                Button(h, {
                  size: "sm",
                  variant: "outline",
                  disabled,
                  onPress: patch({ host: `${offer}` }),
                  children: [`Use ${offer}`],
                }),
              ],
      }),
      notes.kept === null ? null : InlineCallout(h, { tone: "info", text: notes.kept }),
      notes.direct === null ? null : InlineCallout(h, { tone: "warning", text: notes.direct }),
      running
        ? InlineCallout(h, {
            tone: port.hostPort === null ? "info" : "warning",
            text:
              port.hostPort === null
                ? "This server is running. The public port will be published the next time it starts."
                : `This server is running and currently holds this port. ${LIVE_PORT}`,
          })
        : null,
    ];
  },
});
