import { Catalog, Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import { dnsOrNone, domainSettings, originLock } from "./DomainCommands.ts";
import * as Parents from "./ResourceParentClient.ts";
import * as Restarts from "./RestartWaiter.ts";

const showGateway = Render.answer(Gateway.GatewayStatus, (status) =>
  Render.fields([
    ["state", status.state],
    ["desired", Render.orDash(status.desiredRevision)],
    ["applied", Render.orDash(status.appliedRevision)],
    ["checked at", Render.when(status.checkedAt)],
    ["applied at", Render.when(status.lastAppliedAt)],
    ["unreachable since", Render.when(status.unreachableSince)],
    ["failures", String(status.failures)],
    [
      "last error",
      status.lastError === null ? "-" : `${status.lastError.tag}: ${status.lastError.detail}`,
    ],
    ["panel hostname", Render.orDash(status.panelHostname)],
    ["panel dns", Render.orDash(status.panelDnsIntegrationId)],
    ["panel origin lock", status.panelOriginLock ? "on" : "off"],
  ]),
);

const gatewayStatus = Command.make("status", {}, () =>
  Calls.read((api) => api.gateway.getGateway(), showGateway),
).pipe(Command.withDescription("Show gateway route status and last error (node.settings)"));

const gatewayReconcile = Command.make("reconcile", {}, () =>
  Calls.send((api) => api.gateway.reconcileGateway()).pipe(Effect.flatMap(showGateway)),
).pipe(Command.withDescription("Re-push gateway routes now (node.settings)"));

const gatewayPanelHostname = Command.make(
  "panel-hostname",
  {
    hostname: Argument.String("hostname").pipe(
      Argument.withDescription(
        "Hostname the panel is served at, or none to stop serving it by name",
      ),
      Argument.mapEffect(
        Args.orNone(Gateway.PanelHostname.fields.hostname.members[0], "<hostname>"),
      ),
    ),
    dns: dnsOrNone(
      "Any organisation's Cloudflare integration (int_...) issuing the panel's certificate by DNS-01, or none for HTTP-01",
    ),
    originLock: originLock.pipe(Flag.optional),
  },
  ({ hostname, dns, originLock: lock }) =>
    Calls.send((api) =>
      api.gateway.setPanelHostname({
        payload: {
          hostname,
          ...Args.some("dnsIntegrationId", dns),
          ...Args.some("originLock", lock),
        },
      }),
    ).pipe(Effect.flatMap(showGateway)),
).pipe(
  Command.withDescription(
    "Set the hostname the panel is served at, and how its certificate is issued; no unit may claim it (node.settings)",
  ),
);

export const gateway = Command.make("gateway").pipe(
  Command.withDescription(
    "Inspect and reconcile the node gateway, and set how it verifies domains",
  ),
  Command.withSubcommands([gatewayStatus, gatewayReconcile, gatewayPanelHostname, domainSettings]),
);

const portRow = (port: Catalog.UnitPort) => [
  port.id,
  `${port.containerPort}/${port.protocol}`,
  port.http ? "yes" : "-",
  port.hostPort === null ? "-" : String(port.hostPort),
];

const PORT_HEADERS = ["PORT", "CONTAINER", "HTTP", "PUBLISHED"];

const showPorts = Render.answer(Catalog.PortList, (list) =>
  Render.table(PORT_HEADERS, Arr.map(list.ports, portRow)),
);
const showPort = Render.answer(Catalog.UnitPort, (port) =>
  Render.table(PORT_HEADERS, [portRow(port)]),
);

const portId = Args.argument("port", Ids.PortId, "Port ID (prt_...)");

const PortNumber = Schema.FiniteFromString.pipe(
  Schema.decodeTo(Catalog.PortCreate.fields.containerPort),
);

const hostPort = Flag.String("host-port").pipe(
  Flag.withMetavar("PORT"),
  Flag.withDescription(
    "Publish on this node port from the organisation's ranges, or none to unpublish",
  ),
  Flag.mapEffect(Args.orNone(PortNumber, "--host-port")),
  Flag.optional,
);

const portList = Command.make("list", { unit: Args.unitFlag }, ({ unit }) =>
  Calls.read((api) => api.catalog.listPorts({ params: { unitId: unit } }), showPorts),
).pipe(Command.withDescription("List a unit's container ports and where each is published"));

const portAdd = Command.make(
  "add",
  {
    containerPort: Args.argument("container-port", PortNumber, "Port the container listens on"),
    unit: Args.unitFlag,
    protocol: Flag.Literals("protocol", Catalog.Protocol.literals).pipe(
      Flag.withDescription("Transport protocol"),
      Flag.withDefault("tcp" as const),
    ),
    http: Flag.Boolean("http").pipe(
      Flag.withDescription("Serves HTTP, so domains can route to it"),
      Flag.optional,
    ),
    hostPort,
  },
  ({ unit, containerPort, protocol, http, hostPort: published }) =>
    Calls.send((api) =>
      api.catalog.addPort({
        params: { unitId: unit },
        payload: {
          containerPort,
          protocol,
          ...Args.some("http", http),
          ...Args.some("hostPort", published),
        },
      }),
    ).pipe(
      Effect.tap(showPort),
      Effect.flatMap(({ unitId }) => Restarts.note({ unitId }, "ports")),
    ),
).pipe(
  Command.withDescription("Open a container port; a running unit publishes it on its next start"),
);

const portEdit = Command.make("edit", { port: portId, hostPort }, ({ port, hostPort: published }) =>
  Option.match(published, {
    onNone: () => usage("pass --host-port PORT or --host-port none"),
    onSome: (at) =>
      Calls.send((api) =>
        Effect.flatMap(Parents.unitOf(api, port), (unitId) =>
          api.catalog.updatePort({
            params: { unitId, portId: port },
            payload: { hostPort: at },
          }),
        ),
      ).pipe(
        Effect.tap(showPort),
        Effect.flatMap(({ unitId }) => Restarts.note({ unitId }, "ports")),
      ),
  }),
).pipe(
  Command.withDescription(
    "Publish, move, or unpublish a port; a published port of a running unit only moves once it stops",
  ),
);

const portRemove = Command.make("remove", { port: portId }, ({ port }) =>
  Calls.send((api) =>
    Effect.tap(Parents.unitOf(api, port), (unitId) =>
      api.catalog.removePort({ params: { unitId, portId: port } }),
    ),
  ).pipe(
    Effect.tap(Render.done(`removed ${port}`, { portId: port })),
    Effect.flatMap((unitId) => Restarts.note({ unitId }, "ports")),
  ),
).pipe(Command.withDescription("Remove a container port"));

export const port = Command.make("port").pipe(
  Command.withDescription("Manage a unit's container ports and their published node ports"),
  Command.withSubcommands([portList, portAdd, portEdit, portRemove]),
);
