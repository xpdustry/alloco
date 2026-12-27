import { Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ALLOWED, gateOf } from "../account/shared/accessGates.ts";
import { AccountOrgNodeClient } from "../account/shared/accountOrgNodeApi.ts";
import { LINK_BUTTON } from "../account/shared/linkLooks.ts";
import { ScopedPage } from "../account/shared/ScopedPage.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import {
  CheckAccess,
  GetOrgDomainVerification,
  GetOrganisation,
  GetOrganisationUsage,
  GetVolumeUsage,
  ListIntegrations,
  ListPorts,
  ListShares,
} from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { ORG_TAB_LABELS, OrgTab, paths } from "../navigation/routes.ts";
import { PendingBlock } from "../projects/formFields.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Spinner } from "../ui/Icons.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { Link } from "../ui/Link.ts";
import { problemOf } from "../ui/problem.ts";
import { Awaited, Together } from "../ui/Together.ts";
import { Viewport } from "../ui/Viewport.ts";
import { BudgetCard } from "./BudgetCard.ts";
import { OrgCommandsLive } from "./orgCommands.ts";
import { OrgDeleteSection } from "./OrgDeleteSection.ts";
import { OrgIntegrationsTab } from "./OrgIntegrationsTab.ts";
import { OrgMembersTab } from "./OrgMembersTab.ts";
import { OrgSettingsTab, settingsChecks } from "./OrgSettingsTab.ts";
import { OrgSharesTab } from "./OrgSharesTab.ts";
import { orgTabCheck } from "./orgTabAccess.ts";
import { PortRangesCard } from "./PortRangesCard.ts";
import { ROLES_NOTE, RolesSection } from "./RolesSection.ts";

const BackupPoliciesTab = Component.lazy("BackupPoliciesTab", () =>
  import("../backups/BackupPoliciesTab.ts").then((module) => module.BackupPoliciesTab),
);

const OrgScreenMessage = UiSchema.TaggedEnum({ LeftRole: {}, ClickedRetry: {} });
const Message = OrgScreenMessage;

const OrgScreenNoDeps = Html.component({
  name: "OrgScreen",
  props: Schema.Struct({
    orgId: Ids.OrgId,
    tab: OrgTab,
    roleId: Schema.NullOr(Ids.RoleId),
  }),
  model: Schema.Struct({}),
  message: Message,
  reads: { viewport: Viewport },
  queries: {
    organisation: {
      query: GetOrganisation,
      args: ({ props: { orgId } }) => ({ params: { orgId } }),
    },
    gates: {
      query: CheckAccess,
      args: ({ props: { orgId, tab } }) => {
        const check = orgTabCheck(orgId, tab);
        return check === null ? undefined : { checks: [check] };
      },
    },
    /** The same question as the settings tab asks, so both know at once. */
    sections: {
      query: CheckAccess,
      args: ({ props: { orgId, tab } }) =>
        tab === "settings" ? { checks: Object.values(settingsChecks(orgId)) } : undefined,
    },
  },
}).make({
  init: () => ({}),
  update: {
    LeftRole: ($) =>
      $.run(
        OpenPath.make({
          to: paths.organisation($.props.orgId, $.props.tab),
          replace: true,
        }).pipe(Command.asNoop),
      ),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h) => {
    const { orgId, tab, roleId } = h.props;
    const { organisation: read, gates } = h.queries;
    const organisation = retainedQueryValue(read)?.organisation ?? null;
    const missing =
      organisation === null &&
      AsyncResult.isFailure(read) &&
      [403, 404].includes(problemOf(read.cause).status ?? 0);
    const check = orgTabCheck(orgId, tab);
    const gate = check === null ? ALLOWED : gateOf(gates, check);
    const known = gateOf(h.queries.sections, settingsChecks(orgId).policyRead);
    const section = () => {
      if (missing)
        return EmptyState(h, {
          icon: "layers",
          title: "Organisation not found",
          description: "It was deleted, or your access changed. Check the link or ask its owner.",
          action: [
            Link(h, paths.organisations, "up").class(LINK_BUTTON).children("Go to organisations"),
          ],
        });
      if (organisation === null)
        return AsyncResult.isFailure(read)
          ? ProblemBanner(h, {
              title: "Could not load this organisation",
              error: read.cause,
              retry: { onPress: Message.ClickedRetry(), pending: read.waiting },
            })
          : h.div
              .class("grid place-items-center py-10")
              .children(Spinner(h, "text-muted-foreground"));
      if (gate.state === "denied")
        return EmptyState(h, {
          icon: "shield",
          title: "You don't have access to this section",
          description: gate.reason ?? "Ask an owner of this organisation for access.",
        });
      return Together(h, {
        key: tab,
        stacked: tab === "settings" || tab === "budget",
        children: [
          Awaited(h, gate.state === "checking"),
          AsyncResult.isFailure(read)
            ? ProblemBanner(h, {
                title: "Could not refresh this organisation",
                raised: false,
                error: read.cause,
                retry: { onPress: Message.ClickedRetry(), pending: read.waiting },
              })
            : null,
          tab === "settings"
            ? h.div.class("contents").children(
                OrgSettingsTab(h, { key: `settings:${orgId}`, props: { organisation } }),
                // What the answers add stands above these: Delete must not move under a finger.
                ...(known.state === "checking"
                  ? [PendingBlock(h, "Loading settings")]
                  : known.state === "failed" && AsyncResult.isFailure(h.queries.sections)
                    ? [
                        ProblemBanner(h, {
                          title: "Could not load the other settings",
                          raised: false,
                          error: h.queries.sections.cause,
                          retry: {
                            onPress: Message.ClickedRetry(),
                            pending: h.queries.sections.waiting,
                          },
                        }),
                      ]
                    : [
                        BackupPoliciesTab(h, {
                          key: `policies:${orgId}`,
                          props: { organisationId: orgId },
                          fallback: (result) => LazyPending(h, result),
                        }),
                        OrgDeleteSection(h, { key: `delete:${orgId}`, props: { organisation } }),
                      ]),
              )
            : null,
          tab === "budget"
            ? h.div
                .class("contents")
                .children(
                  BudgetCard(h, { key: `budget:${orgId}`, props: { organisation } }),
                  PortRangesCard(h, { key: `ports:${orgId}`, props: { organisation } }),
                )
            : null,
          tab === "members"
            ? OrgMembersTab(h, { key: `members:${orgId}`, props: { orgId, roleId } })
            : null,
          tab === "roles"
            ? h.div.class("flex flex-col gap-4").children(
                RolesSection(h, {
                  key: `roles:${orgId}`,
                  props: { home: orgId, roleId },
                  onEmit: { LeftRole: () => Message.LeftRole() },
                }),
              )
            : null,
          tab === "integrations"
            ? OrgIntegrationsTab(h, { key: `integrations:${orgId}`, props: { orgId } })
            : null,
          tab === "shared" ? OrgSharesTab(h, { key: `shared:${orgId}`, props: { orgId } }) : null,
        ],
      });
    };
    return ScopedPage(h, {
      scope: "org",
      owner: organisation?.name ?? null,
      shell: h.reads.viewport.shell,
      title: missing ? "Organisation" : ORG_TAB_LABELS[tab],
      up: { to: paths.settings, label: "Settings" },
      width: "form",
      about: tab === "roles" && !missing && gate.state === "allowed" ? ROLES_NOTE : undefined,
      children: [section()],
    });
  },
});

export const OrgScreen = OrgScreenNoDeps.pipe(
  Component.provide([
    Layer.mergeAll(
      GetOrgDomainVerification.layerLive,
      GetOrganisationUsage.layerLive,
      GetVolumeUsage.layerLive,
      ListPorts.layerLive,
      ListIntegrations.layerLive,
      ListShares.layerLive,
      OrgCommandsLive,
    ).pipe(Layer.provide(AccountOrgNodeClient.layer)),
    OpenPath.layer,
  ]),
);
