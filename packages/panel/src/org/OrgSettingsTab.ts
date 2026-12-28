import { Access } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { settingsForm, thenRefetched } from "../account/shared/settingsForm.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { MORE_ROWS, TextRow, ValueRow } from "../ui/FormRows.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RenameOrganisation } from "./orgCommands.ts";
import { OrgDomainsSection } from "./OrgDomainsSection.ts";
import { RecipePolicyFacts, RecipePolicyForm } from "./RecipePolicyForm.ts";

const MAX_NAME = 64;

const NAME = { key: "name", label: "Name", description: "Shown to members and in invites." };

const OrganisationFacts = <M>(h: Html.H<M>, { id, createdAt }: Access.Organisation) =>
  h.div
    .key("facts")
    .class(MORE_ROWS)
    .children(
      ValueRow(h, {
        key: "id",
        label: "ID",
        description: "Use it in the CLI and API.",
        children: [CopyValue(h, { key: "id", props: { text: id, what: "Organisation ID" } })],
      }),
      ValueRow(h, {
        key: "created",
        label: "Created",
        children: [
          h.span
            .class("text-sm text-muted-foreground")
            .children(RelativeTime(h, { key: "created", props: { at: createdAt } })),
        ],
      }),
    );

const OrganisationNameForm = settingsForm({
  name: "OrganisationNameForm",
  what: "Organisation",
  done: "Organisation renamed",
  saved: Access.Organisation,
  draft: Schema.Struct({ name: Schema.String }),
  seed: ({ name }) => ({ name }),
  words: { name: "the name" },
  blockedBy: ({ name }) => (Str.isEmpty(name.trim()) ? "Enter a name." : null),
  save: ({ id, revision }, { name }) =>
    RenameOrganisation.make({
      params: { orgId: id },
      payload: { name: name.trim(), revision },
    }).pipe(thenRefetched),
  rows: (h, { draft, base, disabled, edit }) => [
    TextRow(h, {
      ...NAME,
      value: draft.name,
      error: Str.isEmpty(draft.name.trim()) ? "Enter a name." : null,
      disabled,
      onUpdate: (name) => edit({ name: name.slice(0, MAX_NAME) }),
    }),
    OrganisationFacts(h, base),
  ],
});

export const settingsChecks = (orgId: Access.Organisation["id"]) =>
  ({
    rename: { action: "org.update", targets: { org: orgId } },
    policyRead: { action: "config.read", targets: { scope: Access.orgScope(orgId) } },
    policy: { action: "org.setRecipePolicy", targets: { org: orgId } },
    domainsRead: { action: "network.read", targets: { scope: Access.orgScope(orgId) } },
    domains: { action: "org.setDomainVerification", targets: { org: orgId } },
  }) as const satisfies Record<string, Access.Check>;

export const OrgSettingsTab = Html.component({
  name: "OrgSettingsTab",
  props: Schema.Struct({ organisation: Access.Organisation }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    gates: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: Object.values(settingsChecks(props.organisation.id)) }),
    },
  },
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const { organisation } = h.props;
    const { id, name } = organisation;
    const checks = settingsChecks(id);
    const { gates } = h.queries;
    const rename = gateOf(gates, checks.rename);
    const policy = gateOf(gates, checks.policy);
    const domains = gateOf(gates, checks.domains);
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("organisation"),
        icon: "building",
        title: "Organisation",
        children: [
          rename.state === "denied" ? ValueRow(h, { ...NAME, children: [name] }) : null,
          rename.state === "denied"
            ? OrganisationFacts(h, organisation)
            : OrganisationNameForm(h, {
                key: "name",
                props: { saved: organisation, locked: !rename.allowed },
              }),
        ],
      }),
      gateOf(gates, checks.policyRead).allowed
        ? TitledGroup(h, {
            id: h.id("recipes"),
            icon: "book",
            title: "Recipes",
            children: [
              policy.state === "denied"
                ? RecipePolicyFacts(h, { key: "policy", props: { organisation } })
                : RecipePolicyForm(h, {
                    key: "policy",
                    props: { saved: organisation, locked: !policy.allowed },
                  }),
            ],
          })
        : null,
      gateOf(gates, checks.domainsRead).allowed
        ? OrgDomainsSection(h, { key: "domains", props: { orgId: id, gate: domains } })
        : null,
    );
  },
});
