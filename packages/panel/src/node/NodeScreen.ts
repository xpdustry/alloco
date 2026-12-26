import { Access, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AccessCommandsLive } from "../account/shared/accessCommands.ts";
import { NODE_HOME } from "../account/shared/accessRoles.ts";
import {
  AccountOrgNodeClient,
  GetBuildSettings,
  GetDockerHubCredential,
  GetDomainSettings,
  GetGateway,
  GetMasterKey,
  GetNodeHealth,
  GetNodeSettings,
  GetNodeStatus,
  GetOffsiteBackups,
  GetStartSettings,
  GetSystem,
  GetSystemUpdate,
  ListPeople,
  ListRoles,
  ListSystemBackups,
  ReadSystemLogs,
} from "../account/shared/accountOrgNodeApi.ts";
import { queryStream } from "../account/shared/pageAddress.ts";
import { ScopedPage } from "../account/shared/ScopedPage.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  GetNodeIdentity,
  ListIntegrations,
  ListMemberships,
} from "../api/sharedQueries.ts";
import { appeared } from "../browser/appeared.ts";
import { OpenPath, ReplaceView } from "../navigation/Navigation.ts";
import { NODE_TAB_LABELS, NodeTab, nodeTabsOf, paths } from "../navigation/routes.ts";
import { InvitesSection } from "../org/InvitesSection.ts";
import { ROLES_NOTE, RolesSection } from "../org/RolesSection.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { Viewport } from "../ui/Viewport.ts";
import { BuildAndStartSettings } from "./BuildAndStartSettings.ts";
import { DnsResolversSection } from "./DnsResolversSection.ts";
import { DockerHubSection } from "./DockerHubSection.ts";
import { FollowSystemUpdateLive } from "./followSystemUpdate.ts";
import { GatewaySection } from "./GatewaySection.ts";
import { SaveLogWrapping } from "./logWrapping.ts";
import { MasterKeySection } from "./MasterKeySection.ts";
import { NodeCapacitySection } from "./NodeCapacitySection.ts";
import { NodeCommandsLive } from "./nodeCommands.ts";
import { NodeHealthSection } from "./NodeHealthSection.ts";
import { NodeLogsTab } from "./NodeLogsTab.ts";
import { NodePeopleSection } from "./NodePeopleSection.ts";
import { NodeRuntimeSection } from "./NodeRuntimeSection.ts";
import { NodeSettingsSection } from "./NodeSettingsSection.ts";
import { OffsiteBackupsSection } from "./OffsiteBackupsSection.ts";
import { SystemBackupsSection } from "./SystemBackupsSection.ts";
import { SystemUpdatesSection } from "./SystemUpdatesSection.ts";

const AuditHistory = Component.lazy("NodeHistory", () =>
  import("../history/AuditHistoryScreen.ts").then((module) => module.AuditHistory),
);

const NodeScreenMessage = UiSchema.TaggedEnum({
  LeftRole: {},
  LearnedAddress: { search: Schema.String },
});
const Message = NodeScreenMessage;

const LOADING = "main [data-slot=spinner], main [data-slot=skeleton]";

const ShowSection = Command.make("ShowSection", { args: { id: Schema.String } }, ({ id }) =>
  Effect.map(
    // A section that still loads would push the target down after the jump.
    appeared(
      () => (document.querySelector(LOADING) === null ? document.getElementById(id) : null),
      600,
    ),
    (title) => title?.closest("section")?.scrollIntoView({ block: "nearest" }),
  ),
);

const NodeScreenNoDeps = Html.component({
  name: "NodeScreen",
  props: Schema.Struct({
    tab: NodeTab,
    roleId: Schema.NullOr(Ids.RoleId),
    me: Access.Me,
  }),
  model: Schema.Struct({ shown: Schema.NullOr(Schema.String) }),
  message: Message,
  reads: { viewport: Viewport },
  queries: {
    identity: { query: GetNodeIdentity, args: () => ({}) },
    system: {
      query: GetSystem,
      args: ({ props }) => (props.me.node.includes("node.read") ? {} : undefined),
    },
  },
}).make({
  init: () => ({ shown: null }),
  subscriptions: () => [queryStream(({ search }) => Message.LearnedAddress({ search }))],
  update: {
    LearnedAddress: ($, { search }) => {
      const shown = new URLSearchParams(search).get("section");
      if (shown === null || shown === $.model.shown) return $.set({ shown });
      return $.set({ shown }).run(ShowSection.make({ id: shown }).pipe(Command.asNoop));
    },
    LeftRole: ($) =>
      $.run(OpenPath.make({ to: paths.node("roles"), replace: true }).pipe(Command.asNoop)),
  },
  view: (h) => {
    const { tab, roleId, me } = h.props;
    const system = retainedQueryValue(h.queries.system);
    const manages = me.node.includes("node.settings");
    const section = () => {
      if (!nodeTabsOf(me).includes(tab))
        return EmptyState(h, {
          icon: "shield",
          title: "You don't have access to this section",
          description: "Ask a node admin for access.",
        });
      return h.div
        .key(tab)
        .class("contents", tab === "system" && "group-titles-stick")
        .children(
          tab === "health"
            ? [
                NodeHealthSection(h, { key: "health" }),
                NodeCapacitySection(h, { key: "capacity" }),
                GatewaySection(h, { key: "gateway", props: { manages } }),
                h.div
                  .key("dns")
                  .class("contents")
                  .children(DnsResolversSection(h, { key: "dns" })),
              ]
            : null,
          tab === "people"
            ? h.div
                .class("flex flex-col gap-6")
                .children(
                  NodePeopleSection(h, { key: "people", props: { me } }),
                  InvitesSection(h, { key: "invites", props: { home: NODE_HOME, scope: null } }),
                )
            : null,
          tab === "system"
            ? [
                SystemUpdatesSection(h, { key: "updates" }),
                NodeRuntimeSection(h, { key: "runtime" }),
                NodeSettingsSection(h, { key: "settings" }),
                BuildAndStartSettings(h, { key: "limits" }),
                DockerHubSection(h, { key: "docker-hub" }),
                SystemBackupsSection(h, { key: "backups" }),
                OffsiteBackupsSection(h, { key: "offsite" }),
                MasterKeySection(h, { key: "master-key" }),
              ]
            : null,
          tab === "logs" ? NodeLogsTab(h, { key: "logs" }) : null,
          tab === "history"
            ? AuditHistory(h, {
                key: "history",
                props: { scope: "node" },
                fallback: (result) => LazyPending(h, result),
              })
            : null,
          tab === "roles"
            ? h.div.class("flex flex-col gap-4").children(
                RolesSection(h, {
                  key: "roles",
                  props: { home: NODE_HOME, roleId },
                  onEmit: { LeftRole: () => Message.LeftRole() },
                }),
              )
            : null,
        );
    };
    return ScopedPage(h, {
      scope: "node",
      owner: retainedQueryValue(h.queries.identity)?.node.name ?? null,
      ...(system === null
        ? me.node.includes("node.read")
          ? // Holds the line, so the page does not move down when the facts arrive.
            { facts: [h.span.class("invisible").attr("aria-hidden", "true").children("alloco")] }
          : {}
        : {
            facts: [
              h.span(`alloco ${system.version}`),
              h.span(
                "Started ",
                RelativeTime(h, { key: "started", props: { at: system.startedAt } }),
              ),
            ],
          }),
      shell: h.reads.viewport.shell,
      title: NODE_TAB_LABELS[tab],
      up: { to: paths.settings, label: "Settings" },
      width: tab === "logs" || tab === "history" ? "content" : "form",
      pane: tab === "logs",
      about: tab === "roles" ? ROLES_NOTE : undefined,
      children: [section()],
    });
  },
});

export const NodeScreen = NodeScreenNoDeps.pipe(
  Component.provide([
    Layer.mergeAll(
      CheckAccess.layerLive,
      GetNodeIdentity.layerLive,
      GetNodeHealth.layerLive,
      GetNodeStatus.layerLive,
      GetGateway.layerLive,
      GetDomainSettings.layerLive,
      GetSystem.layerLive,
      GetSystemUpdate.layerLive,
      ListIntegrations.layerLive,
      ListMemberships.layerLive,
      ListPeople.layerLive,
      ListRoles.layerLive,
      GetBuildSettings.layerLive,
      GetDockerHubCredential.layerLive,
      GetNodeSettings.layerLive,
      GetStartSettings.layerLive,
      ListSystemBackups.layerLive,
      GetOffsiteBackups.layerLive,
      GetMasterKey.layerLive,
      ReadSystemLogs.layer,
      AccessCommandsLive,
      NodeCommandsLive,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
    FollowSystemUpdateLive,
    SaveLogWrapping.layer,
    OpenPath.layer,
    ReplaceView.layer,
  ]),
);
