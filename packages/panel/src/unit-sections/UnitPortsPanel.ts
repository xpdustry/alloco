import { Catalog, Gateway, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { RowMenu } from "../account/shared/RowMenu.ts";
import { GetUnit, ListProjects, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  GetNodeIdentity,
  GetOrganisation,
  GetProject,
  ListPorts,
} from "../api/sharedQueries.ts";
import { isRunning } from "../server/unitView.ts";
import { Badge } from "../ui/Badge.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem } from "../ui/problem.ts";
import { nextSort, Sort, SortedTable, sortedRows } from "../ui/SortedTable.ts";
import { AddressLine } from "./AddressLine.ts";
import { ADDRESS_COLUMN, NETWORK_CELL, NETWORK_ROW } from "./networkTable.ts";
import { PortAccess } from "./PortAccess.ts";
import { RemovePortDialog } from "./RemovePortDialog.ts";
import type { Address } from "./unitAddresses.ts";
import { addressesOnPort, certificateState, hostAddress, portAccess } from "./unitDomainViews.ts";
import { ListDomains, RemovePort, UnitNetworkLive } from "./unitNetworkApi.ts";
import { AddPortDialog, LIVE_PORT, PublishPortDialog } from "./unitPortDialogs.ts";
import { type PortClaim, portLabel } from "./unitPortDraft.ts";
import { onUnitScope, type Right, rightsOf } from "./unitRights.ts";
import { sectionColumn, UnitSectionRead } from "./UnitSectionRead.ts";
import { codedProblemOf, UnitContextLive, UnitSectionsClient } from "./unitSectionsApi.ts";

const PortStep = Schema.Literals(["add", "publish", "remove"]);

const UnitPortsMessage = UiSchema.TaggedEnum({
  ClickedAdd: {},
  PickedAction: { portId: Ids.PortId, step: PortStep },
  ClosedDialog: {},
  ConfirmedRemoval: { port: Catalog.UnitPort },
  SucceededRemoval: { portId: Ids.PortId, label: Schema.String },
  FailedRemoval: { portId: Ids.PortId, problem: Problem },
  ClickedRetry: {},
  ClickedSort: { by: Schema.String },
});
type UnitPortsMessage = typeof UnitPortsMessage.Type;

const ACTIONS = ["network.write"] as const;

const writeCheck = (unitId: Ids.UnitId) =>
  ({ action: "network.write", targets: { scope: `unit:${unitId}` } }) as const;

const PLAIN = { port: null, protocol: null, certificate: null, redirects: false, primary: false };

const protocolOf = ({ http, protocol }: Catalog.UnitPort) =>
  http ? "HTTP" : protocol.toUpperCase();

interface PortView {
  readonly port: Catalog.UnitPort;
  readonly access: ReturnType<typeof portAccess>;
  readonly linked: ReadonlyArray<Address>;
}

const viewsOf = (
  ports: ReadonlyArray<Catalog.UnitPort>,
  domains: typeof Gateway.DomainList.Type | null,
): ReadonlyArray<PortView> =>
  ports.map((port) => {
    const linked = (domains?.domains ?? []).flatMap((domain) =>
      addressesOnPort(domain, port, ports).map((text): Address => ({
        ...PLAIN,
        text,
        kind: domain.kind === "direct" ? "port" : "domain",
        certificate: domain.kind === "http" ? certificateState(domain) : null,
        redirects: domain.kind === "http" && domain.redirect !== null,
      })),
    );
    return {
      port,
      linked,
      access: portAccess(
        port,
        linked.map(({ text }) => text),
        domains,
      ),
    };
  });

const SORTS = {
  access: ({ access, port }: PortView) => `${access} ${port.hostPort ?? ""}`,
  internal: ({ port }: PortView) => port.containerPort,
  protocol: ({ port }: PortView) => protocolOf(port),
};

const COLUMNS = [
  { id: "access", label: "Access", sorts: true, className: ADDRESS_COLUMN },
  { id: "internal", label: "Internal address", sorts: true },
  { id: "protocol", label: "Protocol", sorts: true, className: "w-28" },
  { id: "actions", label: "Actions", hidden: true, className: "w-14 pointer-coarse:w-17" },
];

const PortRow = (
  h: Html.H<UnitPortsMessage>,
  options: {
    readonly unit: Catalog.Unit;
    readonly view: PortView;
    readonly nodeAddresses: ReadonlyArray<string>;
    readonly right: Right;
    readonly busy: boolean;
    readonly removing: boolean;
  },
) => {
  const { unit, right, busy } = options;
  const { port, access, linked } = options.view;
  const label = portLabel(port);
  const live = isRunning(unit) && port.hostPort !== null;
  const note = busy ? "Removing a port…" : (right.missing ?? (live ? LIVE_PORT : null));
  const locked = {
    disabled: busy || !right.allowed || live,
    ...(note === null ? {} : { note }),
  };
  return h.tr
    .key(port.id)
    .class(
      NETWORK_ROW,
      "copy-room @max-xl:grid @max-xl:grid-cols-label-value @max-xl:items-center @max-xl:gap-y-1 @max-xl:py-2 phone:@max-xl:gap-y-0 phone:@max-xl:py-1 @max-xl:[&>td]:px-4",
    )
    .children(
      h.td
        .class(
          NETWORK_CELL,
          "py-1 @max-xl:flex @max-xl:h-auto @max-xl:min-w-0 @max-xl:items-center @max-xl:py-0 @max-xl:pr-0! pointer-coarse:py-0",
        )
        .children(
          PortAccess(h, {
            key: port.id,
            port: label,
            access,
            published:
              port.hostPort === null
                ? null
                : {
                    ...PLAIN,
                    kind: "port",
                    text: hostAddress(port.hostPort, options.nodeAddresses),
                  },
            linked,
          }),
        ),
      h.td
        .class(
          NETWORK_CELL,
          "@max-xl:col-start-1 @max-xl:row-start-2 @max-xl:flex @max-xl:h-auto @max-xl:min-w-0 @max-xl:items-center @max-xl:pr-0!",
        )
        .children(
          h.div
            .class("flex items-center gap-2")
            .children(
              Icon(h, "arrowRight", "size-3.5 shrink-0 text-muted-foreground phone:hidden"),
              AddressLine(
                h,
                { ...PLAIN, kind: "inside", text: `${unit.name}:${port.containerPort}` },
                { key: `${port.id}-internal` },
              ),
            ),
        ),
      h.td
        .class(
          NETWORK_CELL,
          "@max-xl:col-start-2 @max-xl:row-start-2 @max-xl:flex @max-xl:h-auto @max-xl:items-center @max-xl:justify-end",
        )
        .children(
          Badge(h, {
            variant: "outline",
            ...(port.http ? { className: "border-tone-web/25 bg-tone-web/12 text-tone-web" } : {}),
          }).children(protocolOf(port)),
        ),
      h.td
        .class(
          NETWORK_CELL,
          "text-right @max-xl:col-start-2 @max-xl:row-start-1 @max-xl:flex @max-xl:h-auto @max-xl:items-center @max-xl:justify-end desk:@max-xl:-my-1",
        )
        .children(
          options.removing
            ? h.span
                .class("inline-grid size-8 place-items-center")
                .attrs({ role: "status", "aria-label": "Removing port" })
                .children(Spinner(h, "text-muted-foreground"))
            : RowMenu(h, {
                key: `${port.id}-menu`,
                label: `Actions for ${label}`,
                entries: [
                  {
                    value: "publish",
                    label: port.hostPort === null ? "Publish port…" : "Edit public port…",
                    icon: "globe",
                    ...locked,
                  },
                  {
                    value: "remove",
                    label: "Remove port…",
                    icon: "trash",
                    danger: true,
                    ...locked,
                  },
                ],
                onPick: (value) =>
                  UnitPortsMessage.PickedAction({
                    portId: port.id,
                    step: value === "publish" ? "publish" : "remove",
                  }),
              }),
        ),
    );
};

const UnitPortsPanelNoDeps = Html.component({
  name: "UnitPortsPanel",
  props: Schema.Struct({ unitId: Ids.UnitId }),
  model: Schema.Struct({
    step: Schema.NullOr(PortStep),
    portId: Schema.NullOr(Ids.PortId),
    removing: Schema.NullOr(Ids.PortId),
    problem: Schema.NullOr(Problem),
    sort: Sort,
  }),
  message: UnitPortsMessage,
  queries: {
    unit: { query: GetUnit, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
    ports: { query: ListPorts, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
    domains: { query: ListDomains, args: ({ props }) => ({ params: { unitId: props.unitId } }) },
    node: { query: GetNodeIdentity, args: () => ({}) },
    rights: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: onUnitScope(props.unitId, ACTIONS) }),
    },
    project: {
      query: GetProject,
      args: ({ queries }) => {
        const unit = retainedQueryValue(queries.unit)?.unit;
        return unit === undefined ? undefined : { params: { projectId: unit.projectId } };
      },
    },
    organisation: {
      query: GetOrganisation,
      args: ({ queries }) => {
        const project = retainedQueryValue(queries.project)?.project;
        return project === undefined ? undefined : { params: { orgId: project.organisationId } };
      },
    },
    projects: {
      query: ListProjects,
      args: ({ model, queries }) => {
        const project = retainedQueryValue(queries.project)?.project;
        return project === undefined || model.step === null || model.step === "remove"
          ? undefined
          : { params: { orgId: project.organisationId } };
      },
    },
    servers: {
      queryMany: ListUnits,
      args: ({ queries }) =>
        retainedQueryValue(queries.projects)?.projects.map(({ id }) => ({
          params: { projectId: id },
        })) ?? [],
    },
    orgPorts: {
      queryMany: ListPorts,
      args: ({ queries }) =>
        queries.servers.flatMap(({ result }) =>
          (retainedQueryValue(result)?.units ?? []).map(({ id }) => ({ params: { unitId: id } })),
        ),
    },
  },
}).make({
  init: () => ({ step: null, portId: null, removing: null, problem: null, sort: null }),
  update: {
    ClickedSort: ($, { by }) => $.evolve({ sort: nextSort($.model.sort, by) }),
    ClickedAdd: ($) => $.evolve({ step: "add" }),
    PickedAction: ($, { portId, step }) => $.evolve({ step, portId, problem: null }),
    ClosedDialog: ($) => ($.model.removing === null ? $.evolve({ step: null }) : $.model),
    ConfirmedRemoval: ($, { port }) =>
      $.model.removing === null
        ? $.evolve({ removing: port.id, problem: null }).run(
            RemovePort.make({
              unitId: port.unitId,
              portId: port.id,
              label: portLabel(port),
            }).pipe(
              Command.match({
                onSuccess: () =>
                  UnitPortsMessage.SucceededRemoval({ portId: port.id, label: portLabel(port) }),
                onFailure: (error) =>
                  UnitPortsMessage.FailedRemoval({
                    portId: port.id,
                    problem: codedProblemOf(error),
                  }),
              }),
            ),
          )
        : $.model,
    SucceededRemoval: ($, { portId, label }) =>
      $.set(
        $.model.removing === portId ? { ...$.model, step: null, removing: null } : $.model,
      ).send(ToastProvider, notice("success", `Port ${label} removed`)),
    FailedRemoval: ($, { portId, problem }) =>
      $.model.removing === portId ? $.evolve({ removing: null, problem }) : $.model,
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const right = rightsOf(h.queries.rights, ACTIONS)("network.write");
    const organisation = retainedQueryValue(h.queries.organisation)?.organisation;
    const domains = retainedQueryValue(h.queries.domains);
    const claimsBeside = (except: Ids.PortId | null) =>
      h.queries.orgPorts.flatMap(({ result }) =>
        (retainedQueryValue(result)?.ports ?? []).flatMap(
          ({ id, hostPort, protocol }): ReadonlyArray<PortClaim> =>
            hostPort === null || id === except ? [] : [{ hostPort, protocol }],
        ),
      );
    const publicPorts = {
      orgName: organisation?.name ?? "This organisation",
      ranges: organisation?.portRanges ?? null,
    };
    return sectionColumn(h).children(
      UnitSectionRead(h, h.queries.unit, {
        what: "this server",
        onRetry: UnitPortsMessage.ClickedRetry(),
        children: ({ unit }) => {
          const ports = retainedQueryValue(h.queries.ports)?.ports ?? [];
          const picked = ports.find(({ id }) => id === model.portId);
          return [
            Group(h, {
              id: h.id("ports"),
              title: "Ports",
              icon: "plug",
              count: ports.length === 0 ? undefined : `${ports.length}`,
              actions: [
                GatedButton(h, {
                  key: "add-port",
                  props: {
                    label: "Add port",
                    icon: "plus",
                    gate: gateOf(h.queries.rights, writeCheck(unit.id)),
                    disabled: retainedQueryValue(h.queries.ports) === null,
                  },
                  onEmit: { Pressed: () => UnitPortsMessage.ClickedAdd() },
                }),
              ],
              children: [
                AsyncResult.isFailure(h.queries.domains)
                  ? h.div.class("p-4").children(
                      ProblemBanner(h, {
                        title: "Could not check which domains use these ports",
                        error: h.queries.domains.cause,
                        retry: {
                          onPress: UnitPortsMessage.ClickedRetry(),
                          pending: h.queries.domains.waiting,
                        },
                      }),
                    )
                  : null,
                ...UnitSectionRead(h, h.queries.ports, {
                  what: "the ports",
                  onRetry: UnitPortsMessage.ClickedRetry(),
                  children: (list) => [
                    list.ports.length === 0
                      ? h.p
                          .class("px-4 py-3.5 text-sm text-muted-foreground")
                          .children(
                            "No ports yet. Add a port for other servers in this project. Publish it for external access.",
                          )
                      : SortedTable(h, {
                          label: "Ports",
                          layout: "columns",
                          className:
                            "table-fixed text-xs @max-xl:block @max-xl:[&_tbody]:block @max-xl:[&_thead]:hidden",
                          columns: COLUMNS,
                          sort: model.sort,
                          onSort: (by) => UnitPortsMessage.ClickedSort({ by }),
                          rows: sortedRows(viewsOf(list.ports, domains), model.sort, SORTS).map(
                            (view) =>
                              PortRow(h, {
                                unit,
                                view,
                                right,
                                nodeAddresses:
                                  retainedQueryValue(h.queries.node)?.node.addresses ?? [],
                                busy: model.removing !== null,
                                removing: model.removing === view.port.id,
                              }),
                          ),
                        }),
                  ],
                }),
              ],
            }),
            AddPortDialog(h, {
              key: "add",
              props: {
                open: model.step === "add",
                subject: { unit, ports, ...publicPorts, claims: claimsBeside(null) },
                mayRestart: false,
              },
              onEmit: { Closed: () => UnitPortsMessage.ClosedDialog() },
            }),
            picked === undefined
              ? null
              : h.div
                  .key(picked.id)
                  .class("contents")
                  .children(
                    PublishPortDialog(h, {
                      key: `publish-${picked.id}`,
                      props: {
                        open: model.step === "publish",
                        subject: {
                          port: picked,
                          running: isRunning(unit),
                          domains: domains?.domains ?? [],
                          ...publicPorts,
                          claims: claimsBeside(picked.id),
                        },
                        mayRestart: false,
                      },
                      onEmit: { Closed: () => UnitPortsMessage.ClosedDialog() },
                    }),
                    RemovePortDialog(h, {
                      key: `remove-${picked.id}`,
                      props: {
                        open: model.step === "remove",
                        server: unit.name,
                        port: picked,
                        ports,
                        denied:
                          right.missing ??
                          (isRunning(unit) && picked.hostPort !== null ? LIVE_PORT : null),
                        pending: model.removing === picked.id,
                        problem: model.problem,
                      },
                      onEmit: {
                        Confirmed: () => UnitPortsMessage.ConfirmedRemoval({ port: picked }),
                        Closed: () => UnitPortsMessage.ClosedDialog(),
                      },
                    }),
                  ),
          ];
        },
      }),
    );
  },
});

const UnitPortsLive = Layer.mergeAll(UnitContextLive, UnitNetworkLive).pipe(
  Layer.provide(UnitSectionsClient.layer),
);

export const UnitPortsPanel = UnitPortsPanelNoDeps.pipe(Component.provide(UnitPortsLive));
