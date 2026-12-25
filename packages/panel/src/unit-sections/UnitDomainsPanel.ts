import { Gateway, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { deniedBecause, gateOf } from "../account/shared/accessGates.ts";
import { GetUnit, ListUnits } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  GetNodeIdentity,
  GetOrgDomainVerification,
  GetProject,
  ListIntegrations,
  ListPorts,
} from "../api/sharedQueries.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem } from "../ui/problem.ts";
import { SortedTable } from "../ui/SortedTable.ts";
import { DomainRow } from "./DomainRow.ts";
import { ADDRESS_COLUMN } from "./networkTable.ts";
import { UnitDomainDetails } from "./UnitDomainDetails.ts";
import { ClaimDomainDialog, EditDomainDialog, MoveDomainDialog } from "./unitDomainDialogs.ts";
import { cloudflareZones, zoneChoices } from "./unitDomainDraft.ts";
import { claimIntro, domainTargets } from "./unitDomainViews.ts";
import {
  DomainAction,
  domainOutcome,
  ListDomains,
  RunDomainAction,
  UnitNetworkLive,
} from "./unitNetworkApi.ts";
import { gateOfRight, onUnitScope, rightsOf } from "./unitRights.ts";
import { sectionColumn, UnitSectionRead } from "./UnitSectionRead.ts";
import { codedProblemOf, UnitContextLive, UnitSectionsClient } from "./unitSectionsApi.ts";

const DomainStep = Schema.Literals(["claim", "edit", "release", "verify"]);

const UnitDomainsMessage = UiSchema.TaggedEnum({
  ClickedClaim: {},
  PickedStep: { domainId: Ids.DomainClaimId, step: DomainStep },
  ClosedDialog: {},
  RequestedAction: { domain: Gateway.Domain, action: DomainAction },
  SucceededAction: { hostname: Schema.String, action: DomainAction },
  FailedAction: { hostname: Schema.String, action: DomainAction, problem: Problem },
  ToggledDetails: { domainId: Ids.DomainClaimId, open: Schema.Boolean },
  ClickedRetry: {},
});
type UnitDomainsMessage = typeof UnitDomainsMessage.Type;

const Running = Schema.Struct({ domainId: Ids.DomainClaimId, action: DomainAction });

const ACTIONS = ["network.write"] as const;
const ORG_ACTIONS = ["network.read", "org.setDomainVerification"] as const;

const writeCheck = (unitId: Ids.UnitId) =>
  ({ action: "network.write", targets: { scope: `unit:${unitId}` } }) as const;

const asksFirst = (action: DomainAction) => action === "release" || action === "verify";

const columnsOf = (domains: ReadonlyArray<Gateway.Domain>) => [
  { id: "hostname", label: "Hostname", className: ADDRESS_COLUMN },
  { id: "destination", label: "Destination" },
  {
    id: "certificate",
    label: domains.some(({ kind }) => kind === "direct") ? "Connection" : "Certificate",
    className: "w-36",
  },
  { id: "dns", label: "DNS", className: "w-24" },
  { id: "access", label: "Access", className: "w-28" },
  { id: "actions", label: "Actions", hidden: true, className: "w-24 pointer-coarse:w-30" },
];

const UnitDomainsPanelNoDeps = Html.component({
  name: "UnitDomainsPanel",
  props: Schema.Struct({ unitId: Ids.UnitId }),
  model: Schema.Struct({
    step: Schema.NullOr(DomainStep),
    domainId: Schema.NullOr(Ids.DomainClaimId),
    running: Schema.NullOr(Running),
    problem: Schema.NullOr(Problem),
    opened: Schema.Array(Ids.DomainClaimId),
  }),
  message: UnitDomainsMessage,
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
    orgRights: {
      query: CheckAccess,
      args: ({ queries }) => {
        const org = retainedQueryValue(queries.project)?.project.organisationId;
        return org === undefined
          ? undefined
          : {
              checks: [
                { action: "network.read" as const, targets: { scope: `org:${org}` as const } },
                { action: "org.setDomainVerification" as const, targets: { org } },
              ],
            };
      },
    },
    integrations: {
      query: ListIntegrations,
      args: ({ queries }) => {
        const orgId = retainedQueryValue(queries.project)?.project.organisationId;
        return orgId === undefined ||
          !rightsOf(queries.orgRights, ORG_ACTIONS)("network.read").allowed
          ? undefined
          : { params: { orgId } };
      },
    },
    approvals: {
      query: GetOrgDomainVerification,
      args: ({ queries }) => {
        const orgId = retainedQueryValue(queries.project)?.project.organisationId;
        return orgId === undefined ||
          !rightsOf(queries.orgRights, ORG_ACTIONS)("network.read").allowed
          ? undefined
          : { params: { orgId } };
      },
    },
    servers: {
      query: ListUnits,
      args: ({ queries }) => {
        const unit = retainedQueryValue(queries.unit)?.unit;
        return unit === undefined ? undefined : { params: { projectId: unit.projectId } };
      },
    },
    projectPorts: {
      queryMany: ListPorts,
      args: ({ model, queries }) => {
        const routed = (retainedQueryValue(queries.domains)?.domains ?? []).flatMap((domain) =>
          domain.kind === "http" ? domain.routes.map(({ unitId }) => unitId) : [],
        );
        return (retainedQueryValue(queries.servers)?.units ?? [])
          .filter(({ id }) => model.step === "edit" || routed.includes(id))
          .map(({ id }) => ({ params: { unitId: id } }));
      },
    },
  },
}).make({
  init: () => ({ step: null, domainId: null, running: null, problem: null, opened: [] }),
  update: {
    ClickedClaim: ($) => $.evolve({ step: "claim" }),
    PickedStep: ($, { domainId, step }) => $.evolve({ step, domainId, problem: null }),
    ClosedDialog: ($) =>
      $.model.running !== null && asksFirst($.model.running.action)
        ? $.model
        : $.evolve({ step: null }),
    RequestedAction: ($, { domain: { id: domainId, unitId, hostname }, action }) =>
      $.model.running === null
        ? $.evolve({ running: { domainId, action }, problem: null }).run(
            RunDomainAction.make({ unitId, domainId, hostname, action }).pipe(
              Command.match({
                onSuccess: () => UnitDomainsMessage.SucceededAction({ hostname, action }),
                onFailure: (error) =>
                  UnitDomainsMessage.FailedAction({
                    hostname,
                    action,
                    problem: codedProblemOf(error),
                  }),
              }),
            ),
          )
        : $.model,
    SucceededAction: ($, { hostname, action }) =>
      $.evolve({ running: null, step: asksFirst(action) ? null : $.model.step }).send(
        ToastProvider,
        notice("success", domainOutcome({ hostname, action }).done),
      ),
    FailedAction: ($, { hostname, action, problem }) =>
      asksFirst(action)
        ? $.evolve({ running: null, problem })
        : $.evolve({ running: null }).send(
            ToastProvider,
            failureNotice(domainOutcome({ hostname, action }).refused, problem),
          ),
    ToggledDetails: ($, { domainId, open }) =>
      $.evolve({
        opened: open
          ? [...$.model.opened, domainId]
          : $.model.opened.filter((id) => id !== domainId),
      }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const right = rightsOf(h.queries.rights, ACTIONS)("network.write");
    const orgRight = rightsOf(h.queries.orgRights, ORG_ACTIONS);
    const integrations = retainedQueryValue(h.queries.integrations)?.integrations;
    const zones = integrations === undefined ? null : cloudflareZones(integrations);
    const addresses = retainedQueryValue(h.queries.node)?.node.addresses ?? null;
    const portRead = retainedQueryValue(h.queries.ports);
    const ports = portRead?.ports ?? [];
    const claimTargets = domainTargets(ports);
    const servers = retainedQueryValue(h.queries.servers)?.units ?? [];
    const httpPorts = h.queries.projectPorts.flatMap(({ args, result }) => {
      const server = servers.find(({ id }) => id === args.params.unitId);
      return (retainedQueryValue(result)?.ports ?? [])
        .filter(({ http }) => http)
        .map(({ id, containerPort }) => ({
          value: id,
          label: `${server?.name ?? args.params.unitId}:${containerPort}`,
        }));
    });
    const portNames = new Map(httpPorts.map(({ value, label }) => [value, label]));
    const targetsNote = h.queries.projectPorts.some(({ result }) => AsyncResult.isFailure(result))
      ? "Some ports could not be loaded."
      : h.queries.projectPorts.some(({ result }) => retainedQueryValue(result) === null)
        ? "Loading ports…"
        : null;
    return sectionColumn(h).children(
      UnitSectionRead(h, h.queries.unit, {
        what: "this server",
        onRetry: UnitDomainsMessage.ClickedRetry(),
        children: ({ unit }) => {
          const domains = retainedQueryValue(h.queries.domains)?.domains ?? [];
          const picked = domains.find(({ id }) => id === model.domainId);
          const isRunning = model.running !== null;
          return [
            Group(h, {
              id: h.id("domains"),
              title: "Domains",
              icon: "globe",
              count: domains.length === 0 ? undefined : `${domains.length}`,
              actions: [
                GatedButton(h, {
                  key: "claim-domain",
                  props: {
                    label: "Claim domain",
                    icon: "plus",
                    gate:
                      portRead === null || claimTargets.length > 0
                        ? gateOf(h.queries.rights, writeCheck(unit.id))
                        : deniedBecause(claimIntro(ports)),
                    disabled: claimTargets.length === 0,
                  },
                  onEmit: { Pressed: () => UnitDomainsMessage.ClickedClaim() },
                }),
              ],
              children: [
                ...UnitSectionRead(h, h.queries.domains, {
                  what: "the domains",
                  onRetry: UnitDomainsMessage.ClickedRetry(),
                  children: (list) => [
                    list.domains.length === 0
                      ? h.p
                          .class("px-4 py-3.5 text-sm text-muted-foreground")
                          .children(
                            `No domains yet. ${portRead === null ? "Loading ports…" : claimIntro(ports)}`,
                          )
                      : SortedTable(h, {
                          label: "Domains",
                          layout: "bodies",
                          className: "table-fixed text-xs @max-4xl:block @max-4xl:[&>thead]:hidden",
                          columns: columnsOf(list.domains),
                          rows: list.domains.map((domain) => {
                            const ownRunning =
                              model.running?.domainId === domain.id ? model.running.action : null;
                            const pick = (step: typeof DomainStep.Type) =>
                              UnitDomainsMessage.PickedStep({ domainId: domain.id, step });
                            return DomainRow(h, {
                              unit,
                              domain,
                              domains: list.domains,
                              ports,
                              right,
                              editable:
                                domain.kind === "http" ||
                                zoneChoices(zones, domain.hostname, domain.dnsIntegrationId)
                                  .length > 1,
                              open: model.opened.includes(domain.id),
                              busy: isRunning,
                              onToggle: (open) =>
                                UnitDomainsMessage.ToggledDetails({ domainId: domain.id, open }),
                              onPick: (action) =>
                                action === "primary"
                                  ? UnitDomainsMessage.RequestedAction({ domain, action })
                                  : pick(action),
                              details: [
                                UnitDomainDetails(h, domain, {
                                  addresses,
                                  portNames,
                                  checking: ownRunning === "check",
                                  right: gateOfRight(right),
                                  maySkip: orgRight("org.setDomainVerification").allowed,
                                  onCheck: UnitDomainsMessage.RequestedAction({
                                    domain,
                                    action: "check",
                                  }),
                                  onSkip: pick("verify"),
                                }),
                              ],
                            });
                          }),
                        }),
                  ],
                }),
              ],
            }),
            Arr.isReadonlyArrayNonEmpty(claimTargets)
              ? ClaimDomainDialog(h, {
                  key: "claim",
                  props: {
                    open: model.step === "claim",
                    subject: {
                      unit,
                      targets: claimTargets,
                      zones,
                      approved: retainedQueryValue(h.queries.approvals)?.approvedDomains ?? [],
                      addresses: addresses ?? [],
                    },
                    mayRestart: false,
                  },
                  onEmit: { Closed: () => UnitDomainsMessage.ClosedDialog() },
                })
              : null,
            picked === undefined
              ? null
              : picked.kind === "http"
                ? EditDomainDialog(h, {
                    key: `edit-${picked.id}`,
                    props: {
                      open: model.step === "edit",
                      subject: {
                        domain: picked,
                        zones,
                        targets: [
                          ...httpPorts.filter(({ value }) => value !== picked.portId),
                          ...picked.routes
                            .filter(({ portId }) => !portNames.has(portId))
                            .map(({ portId }) => ({ value: portId, label: portId })),
                        ],
                        targetsNote,
                      },
                      mayRestart: false,
                    },
                    onEmit: { Closed: () => UnitDomainsMessage.ClosedDialog() },
                  })
                : MoveDomainDialog(h, {
                    key: `move-${picked.id}`,
                    props: {
                      open: model.step === "edit",
                      subject: { domain: picked, zones },
                      mayRestart: false,
                    },
                    onEmit: { Closed: () => UnitDomainsMessage.ClosedDialog() },
                  }),
            picked === undefined
              ? null
              : ConfirmDialog(h, {
                  key: `release-${picked.id}`,
                  props: {
                    open: model.step === "release",
                    title: `Release ${picked.hostname}?`,
                    description:
                      picked.kind === "direct" || picked.provisionDns
                        ? "Alloco will remove the DNS records it manages for this domain. The server and its ports stay in place."
                        : "This server will stop serving the domain. Remove its records at your DNS provider.",
                    confirmLabel: "Release domain",
                    pending: isRunning,
                    problem: model.problem,
                  },
                  onEmit: {
                    Confirmed: () =>
                      UnitDomainsMessage.RequestedAction({ domain: picked, action: "release" }),
                    Closed: () => UnitDomainsMessage.ClosedDialog(),
                  },
                }),
            picked === undefined
              ? null
              : ConfirmDialog(h, {
                  key: `verify-${picked.id}`,
                  props: {
                    open: model.step === "verify",
                    title: `Verify ${picked.hostname} without proof?`,
                    description:
                      "This claim then belongs to its organisation without a TXT record. The activity log records it under your name.",
                    confirmLabel: "Skip verification",
                    pending: isRunning,
                    problem: model.problem,
                  },
                  onEmit: {
                    Confirmed: () =>
                      UnitDomainsMessage.RequestedAction({ domain: picked, action: "verify" }),
                    Closed: () => UnitDomainsMessage.ClosedDialog(),
                  },
                }),
          ];
        },
      }),
    );
  },
});

const UnitDomainsLive = Layer.mergeAll(UnitContextLive, UnitNetworkLive).pipe(
  Layer.provide(UnitSectionsClient.layer),
);

export const UnitDomainsPanel = UnitDomainsPanelNoDeps.pipe(Component.provide(UnitDomainsLive));
