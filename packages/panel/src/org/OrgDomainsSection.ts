import { ApprovedDomains, Gateway, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Gate } from "../account/shared/accessGates.ts";
import { FormDialog } from "../account/shared/FormDialog.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { thenRefetched } from "../account/shared/settingsForm.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOrgDomainVerification } from "../api/sharedQueries.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { FormField } from "../ui/FormField.ts";
import { ValueRow, WideRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { RemoveButton } from "../ui/RemoveButton.ts";
import { approvedDomainProblem } from "./approvedDomainEntry.ts";
import { RevokeProvenZone, SetOrgDomainVerification } from "./orgCommands.ts";

const Asking = UiSchema.TaggedEnum({
  Approve: {},
  Remove: { entry: Schema.String },
  Revoke: { zone: Gateway.ZoneName },
});

const OrgDomainsMessage = UiSchema.TaggedEnum({
  Asked: { about: Asking },
  Closed: {},
  UpdatedDomain: { typed: Schema.String },
  SavedDomains: {
    approvedDomains: Schema.Array(Schema.String),
    revision: Schema.Int,
    done: Schema.String,
  },
  ConfirmedRevoke: { zone: Gateway.ZoneName },
  Succeeded: { done: Schema.String },
  Failed: { problem: Problem },
  ClickedRetry: {},
});
const Message = OrgDomainsMessage;

export const OrgDomainsSection = Html.component({
  name: "OrgDomainsSection",
  props: Schema.Struct({ orgId: Ids.OrgId, gate: Gate }),
  model: Schema.Struct({
    asking: Schema.NullOr(Asking),
    typed: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: Message,
  queries: {
    verification: {
      query: GetOrgDomainVerification,
      args: ({ props: { orgId } }) => ({ params: { orgId } }),
    },
  },
}).make({
  init: () => ({ asking: null, typed: "", saving: false, problem: null }),
  update: {
    Asked: ($, { about }) => $.set({ asking: about, typed: "", saving: false, problem: null }),
    Closed: ($) => $.evolve({ asking: null, problem: null }),
    UpdatedDomain: ($, { typed }) => $.evolve({ typed, problem: null }),
    SavedDomains: ($, { approvedDomains, revision, done }) =>
      $.model.saving || !$.props.gate.allowed
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            SetOrgDomainVerification.make({
              params: { orgId: $.props.orgId },
              payload: { approvedDomains, revision },
            }).pipe(
              thenRefetched,
              Command.match({
                onSuccess: () => Message.Succeeded({ done }),
                onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
              }),
            ),
          ),
    ConfirmedRevoke: ($, { zone }) =>
      $.model.saving
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            RevokeProvenZone.make({ params: { orgId: $.props.orgId, zone } }).pipe(
              Command.match({
                onSuccess: () => Message.Succeeded({ done: `${zone} revoked` }),
                onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
              }),
            ),
          ),
    Succeeded: ($, { done }) =>
      $.evolve({ asking: null, saving: false, typed: "" }).send(
        ToastProvider,
        notice("success", done),
      ),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { asking, typed, saving, problem }) => {
    const { gate } = h.props;
    const { verification: read } = h.queries;
    const verification = retainedQueryValue(read);
    const approved = verification?.approvedDomains ?? [];
    const revision = verification?.revision ?? 0;
    const editable = gate.state !== "denied";
    const entry = ApprovedDomains.normalize(typed);
    const wrong = approvedDomainProblem(typed, approved);
    const ready = verification !== null && Str.isNonEmpty(entry) && wrong === null;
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
              onRetry: Message.ClickedRetry(),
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
              onRetry: Message.ClickedRetry(),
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
      FormDialog(h, {
        key: "approve-domain",
        open: asking?._tag === "Approve",
        title: "Approve a domain",
        submitLabel: "Approve",
        saving,
        ready,
        gate,
        problem,
        on: {
          submit: ready
            ? Message.SavedDomains({
                approvedDomains: [...approved, entry],
                revision,
                done: `${entry} approved`,
              })
            : Message.Closed(),
          close: Message.Closed(),
        },
        body: (dialog) => [
          FormField(h, {
            key: "domain",
            label: "Domain",
            value: typed,
            hint: "Use example.org for that name alone or *.example.org for its subdomains.",
            error: wrong,
            placeholder: "*.example.org",
            mono: true,
            disabled: saving,
            onUpdate: (next) => Message.UpdatedDomain({ typed: next }),
            decorate: (input) => dialog.initialFocus(input),
          }),
        ],
      }),
      ConfirmDialog(h, {
        key: "remove",
        props: {
          open: removing !== null,
          title: `Stop approving ${removing ?? "this domain"}?`,
          description:
            "New claims of it need their TXT record again. Domains already verified stay verified.",
          confirmLabel: "Remove",
          pending: saving,
          problem,
        },
        onEmit: {
          Confirmed: () =>
            Message.SavedDomains({
              approvedDomains: approved.filter((each) => each !== removing),
              revision,
              done: `${removing ?? "Domain"} removed`,
            }),
          Closed: () => Message.Closed(),
        },
      }),
      ConfirmDialog(h, {
        key: "revoke",
        props: {
          open: revoking !== null,
          title: `Revoke ${revoking ?? "this zone"}?`,
          description:
            "New claims beneath it need their own TXT record again. Domains already verified keep their owner.",
          confirmLabel: "Revoke zone",
          pending: saving,
          problem,
        },
        onEmit: {
          Confirmed: () =>
            revoking === null ? Message.Closed() : Message.ConfirmedRevoke({ zone: revoking }),
          Closed: () => Message.Closed(),
        },
      }),
    );
  },
});
