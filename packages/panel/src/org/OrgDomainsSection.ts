import { ApprovedDomains, Gateway, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { checkHostname } from "../access/hostnames.ts";
import { Gate } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOrgDomainVerification } from "../api/sharedQueries.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { FormField } from "../ui/FormField.ts";
import { ValueRow, WideRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { ReadState } from "../ui/ReadState.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import { thenRefetched } from "../ui/settingsForm.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { RevokeProvenZone, SetOrgDomainVerification } from "./orgCommands.ts";

export const approvedDomainProblem = (typed: string, approved: ReadonlyArray<string>) => {
  const entry = ApprovedDomains.normalize(typed);
  if (Str.isEmpty(entry)) return null;
  const problem = checkHostname(
    entry,
    "allowWildcard",
    "Write a hostname such as example.org, or *.example.org for every name beneath it.",
  );
  if (problem !== null) return problem;
  if (approved.includes(entry)) return `${entry} is already approved.`;
  return approved.length >= ApprovedDomains.MAX_ENTRIES
    ? `An organisation keeps at most ${ApprovedDomains.MAX_ENTRIES} approved domains.`
    : null;
};

const { definition: RemoveApprovedDomainDialog } = makeConfirmAction({
  name: "RemoveApprovedDomainDialog",
  target: Schema.Struct({
    orgId: Ids.OrgId,
    entry: Schema.String,
    approvedDomains: Schema.Array(Schema.String),
    revision: Schema.Int,
  }),
  describe: ({ entry }) => ({
    title: `Stop approving ${entry}?`,
    description:
      "New claims of it need their TXT record again. Domains already verified stay verified.",
    confirmLabel: "Remove",
  }),
  run: ({ orgId, approvedDomains, revision }) =>
    SetOrgDomainVerification.make({
      params: { orgId },
      payload: { approvedDomains, revision },
    }).pipe(thenRefetched),
  done: ({ entry }) => `${entry} removed`,
});

const { definition: RevokeProvenZoneDialog } = makeConfirmAction({
  name: "RevokeProvenZoneDialog",
  target: Schema.Struct({ orgId: Ids.OrgId, zone: Gateway.ZoneName }),
  describe: ({ zone }) => ({
    title: `Revoke ${zone}?`,
    description:
      "New claims beneath it need their own TXT record again. Domains already verified keep their owner.",
    confirmLabel: "Revoke zone",
  }),
  run: ({ orgId, zone }) => RevokeProvenZone.make({ params: { orgId, zone } }),
  done: ({ zone }) => `${zone} revoked`,
});

const { definition: ApproveDomainDialog } = makeFormDialog({
  name: "ApproveDomainDialog",
  subject: Schema.Struct({
    orgId: Ids.OrgId,
    approved: Schema.Array(Schema.String),
    revision: Schema.Int,
  }),
  draft: Schema.Struct({ typed: Schema.String }),
  title: "Approve a domain",
  submitLabel: "Approve",
  seed: () => ({ typed: "" }),
  blockedBy: ({ typed }, { approved }) => {
    const entry = ApprovedDomains.normalize(typed);
    return Str.isEmpty(entry) ? "Enter a domain." : approvedDomainProblem(typed, approved);
  },
  submit: ({ typed }, { orgId, approved, revision }) =>
    SetOrgDomainVerification.make({
      params: { orgId },
      payload: { approvedDomains: [...approved, ApprovedDomains.normalize(typed)], revision },
    }).pipe(thenRefetched),
  done: ({ typed }) => `${ApprovedDomains.normalize(typed)} approved`,
  body: (h, { subject: { approved }, draft: { typed }, saving, dialog, edit }) => [
    FormField(h, {
      key: "domain",
      label: "Domain",
      value: typed,
      hint: "Use example.org for that name alone or *.example.org for its subdomains.",
      error: approvedDomainProblem(typed, approved),
      placeholder: "*.example.org",
      mono: true,
      disabled: saving,
      onUpdate: (next) => edit({ typed: next }),
      decorate: (input) => dialog.initialFocus(input),
    }),
  ],
});

const Asking = UiSchema.TaggedEnum({
  Approve: {},
  Remove: { entry: Schema.String },
  Revoke: { zone: Gateway.ZoneName },
});

const OrgDomainsMessage = UiSchema.TaggedEnum({
  Asked: { about: Asking },
  Closed: {},
});
const Message = OrgDomainsMessage;

export const OrgDomainsSection = Html.component({
  name: "OrgDomainsSection",
  props: Schema.Struct({ orgId: Ids.OrgId, gate: Gate }),
  model: Schema.Struct({ asking: Schema.NullOr(Asking) }),
  message: Message,
  queries: {
    verification: {
      query: GetOrgDomainVerification,
      args: ({ props: { orgId } }) => ({ params: { orgId } }),
    },
  },
}).make({
  init: () => ({ asking: null }),
  update: {
    Asked: ($, { about }) => $.set({ asking: about }),
    Closed: ($) => $.set({ asking: null }),
  },
  view: (h, { asking }) => {
    const { gate } = h.props;
    const { verification: read } = h.queries;
    const verification = retainedQueryValue(read);
    const approved = verification?.approvedDomains ?? [];
    const revision = verification?.revision ?? 0;
    const editable = gate.state !== "denied";
    const removing = asking?._tag === "Remove" ? asking.entry : null;
    const revoking = asking?._tag === "Revoke" ? asking.zone : null;
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("verification"),
        icon: "shieldCheck",
        title: "Domain verification",
        description: "Verify a zone once to cover all its subdomains.",
        children: [
          h.div.class("contents").children(
            ReadState(h, {
              result: read,
              what: "the domain verification",
              className: "p-4",
              children: ({ zoneRecordValue, zones }) => [
                ValueRow(h, {
                  key: "name",
                  label: "Record name",
                  description: "Publish this TXT record in the zone’s DNS settings.",
                  children: [h.span.class("font-mono text-xs").children("_alloco-verify.<zone>")],
                }),
                ValueRow(h, {
                  key: "value",
                  label: "Record value",
                  children: [
                    CopyValue(h, {
                      key: "value",
                      props: { text: zoneRecordValue, what: "TXT value", long: "wrap" },
                    }),
                  ],
                }),
                zones.length === 0
                  ? ValueRow(h, {
                      key: "zones",
                      label: "Proven zones",
                      children: [
                        h.span.class("text-sm text-muted-foreground").children("None yet"),
                      ],
                    })
                  : null,
                h.div.class("contents").children(
                  zones.map(({ zone, verifiedAt }) =>
                    h.div
                      .key(zone)
                      .class("flex min-h-14 items-center gap-3 border-t px-4 py-2.5")
                      .children(
                        h.div
                          .class("flex min-w-0 flex-1 flex-col gap-0.5")
                          .children(
                            h.span.class("font-mono text-xs break-all").children(zone),
                            h.span
                              .class("inline-flex gap-1 text-xs text-muted-foreground")
                              .children(
                                "Proven",
                                RelativeTime(h, { key: zone, props: { at: verifiedAt } }),
                              ),
                          ),
                        editable
                          ? RemoveButton(h, {
                              key: `revoke:${zone}`,
                              label: `Revoke ${zone}`,
                              gate,
                              onPress: Message.Asked({ about: Asking.Revoke({ zone }) }),
                            })
                          : null,
                      ),
                  ),
                ),
              ],
            }),
          ),
        ],
      }),
      TitledGroup(h, {
        id: h.id("approved"),
        icon: "globe",
        title: "Approved domains",
        description: "A node admin can approve domains to skip TXT verification.",
        actions: [
          editable
            ? GatedButton(h, {
                key: "approve",
                props: {
                  label: "Approve",
                  rest: "a domain",
                  icon: "plus",
                  gate,
                  disabled: verification === null,
                },
                onEmit: { Pressed: () => Message.Asked({ about: Asking.Approve() }) },
              })
            : null,
        ],
        children: [
          h.div.class("contents").children(
            ReadState(h, {
              result: read,
              what: "the approved domains",
              className: "p-4",
              children: ({ approvedDomains }) => [
                approvedDomains.length === 0
                  ? WideRow(h, {
                      className: "text-sm text-muted-foreground",
                      children: ["No approved domains yet."],
                    })
                  : h.ul
                      .class("divide-y")
                      .attr("aria-label", "Approved domains")
                      .children(
                        approvedDomains.map((each) =>
                          h.li
                            .key(each)
                            .class(
                              "flex min-h-11 items-center gap-3 px-4 py-2 pointer-coarse:py-1.5",
                            )
                            .children(
                              h.span
                                .class("min-w-0 flex-1 font-mono text-xs break-all")
                                .children(each),
                              editable
                                ? RemoveButton(h, {
                                    key: `remove:${each}`,
                                    label: `Remove ${each}`,
                                    gate,
                                    onPress: Message.Asked({
                                      about: Asking.Remove({ entry: each }),
                                    }),
                                  })
                                : null,
                            ),
                        ),
                      ),
              ],
            }),
          ),
        ],
      }),
      ApproveDomainDialog(h, {
        key: "approve-domain",
        props: {
          open: asking?._tag === "Approve" && verification !== null,
          subject: verification === null ? null : { orgId: h.props.orgId, approved, revision },
          gate,
        },
        onEmit: { Closed: () => Message.Closed() },
      }),
      RemoveApprovedDomainDialog(h, {
        key: "remove",
        props: {
          target:
            removing === null
              ? null
              : {
                  orgId: h.props.orgId,
                  entry: removing,
                  approvedDomains: approved.filter((each) => each !== removing),
                  revision,
                },
        },
        onEmit: { Closed: () => Message.Closed() },
      }),
      RevokeProvenZoneDialog(h, {
        key: "revoke",
        props: {
          target: revoking === null ? null : { orgId: h.props.orgId, zone: revoking },
        },
        onEmit: { Closed: () => Message.Closed() },
      }),
    );
  },
});
