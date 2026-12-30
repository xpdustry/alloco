import { Backups, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { checking, gatesOf } from "../operations/accessChecks.ts";
import { ChoiceField } from "../operations/ChoiceField.ts";
import { Awaited } from "../ui/Awaited.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Group } from "../ui/Group.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Menu } from "../ui/Menu.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { scheduleOf } from "./backupPolicyDraft.ts";
import { BackupPolicyForm } from "./BackupPolicyForm.ts";
import { DeleteBackupPolicy, ListBackupPolicies } from "./backupsApi.ts";
import { destinationLabel } from "./backupWording.ts";
import { KeepPolicyDraft, KeptPolicy, ReadPolicyDraft } from "./keptPolicyDraft.ts";

const BackupPoliciesMessage = UiSchema.TaggedEnum({
  FoundDraft: { kept: Schema.NullOr(KeptPolicy) },
  ClickedNew: {},
  PickedAction: {
    action: Schema.String,
    policyId: Ids.BackupPolicyId,
    replacement: Schema.NullOr(Ids.BackupPolicyId),
  },
  ClosedDialog: {},
  PickedReplacement: { replacement: Schema.NullOr(Ids.BackupPolicyId) },
  ConfirmedDelete: {},
  SucceededDelete: {},
  FailedDelete: { problem: Problem },
});

export const BackupPoliciesTab = Html.component({
  name: "BackupPoliciesTab",
  props: Schema.Struct({ organisationId: Ids.OrgId }),
  model: Schema.Struct({
    open: Schema.Literals(["none", "form", "delete"]),
    policyId: Schema.NullOr(Ids.BackupPolicyId),
    replacement: Schema.NullOr(Ids.BackupPolicyId),
    deleting: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    restored: Schema.NullOr(KeptPolicy),
  }),
  message: BackupPoliciesMessage,
  queries: {
    policies: {
      query: ListBackupPolicies,
      args: ({ props }) => ({ params: { orgId: props.organisationId } }),
    },
    access: {
      query: CheckAccess,
      args: ({ props: { organisationId: org } }) =>
        checking([
          { action: "org.update", targets: { org } },
          { action: "backupPolicy.update", targets: { org } },
          { action: "backupPolicy.delete", targets: { org } },
        ]),
    },
  },
}).make({
  init: () => ({
    open: "none",
    policyId: null,
    replacement: null,
    deleting: false,
    problem: null,
    restored: null,
  }),
  update: {
    FoundDraft: ($, { kept }) =>
      kept === null ? $.model : $.evolve({ open: "form", policyId: kept.policyId, restored: kept }),
    ClickedNew: ($) => $.evolve({ open: "form", policyId: null, restored: null }),
    PickedAction: ($, { action, policyId, replacement }) =>
      $.evolve({
        open: action === "delete" ? "delete" : "form",
        policyId,
        replacement,
        problem: null,
        restored: null,
      }),
    ClosedDialog: ($) =>
      $.evolve({ open: "none" }).run(
        KeepPolicyDraft.make({ organisationId: $.props.organisationId, kept: null }).pipe(
          Command.asNoop,
        ),
      ),
    PickedReplacement: ($, { replacement }) => $.evolve({ replacement }),
    ConfirmedDelete: ($) => {
      const { policyId, replacement, deleting } = $.model;
      return policyId === null || deleting
        ? $.model
        : $.evolve({ deleting: true, problem: null }).run(
            DeleteBackupPolicy.make({
              params: { policyId },
              query: replacement === null ? {} : { replacement },
            }).pipe(
              Command.match({
                onSuccess: () => BackupPoliciesMessage.SucceededDelete(),
                onFailure: (error) =>
                  BackupPoliciesMessage.FailedDelete({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    SucceededDelete: ($) =>
      $.evolve({ open: "none", deleting: false }).send(
        ToastProvider,
        notice("success", "Backup policy deleted"),
      ),
    FailedDelete: ($, { problem }) => $.evolve({ deleting: false, problem }),
  },
  view: (h, model) => {
    const { policies: read, access } = h.queries;
    const policies = retainedQueryValue(read)?.policies ?? null;
    const gate = gatesOf(access);
    const picked = policies?.find(({ id }) => id === model.policyId) ?? null;
    const others = (policies ?? []).filter(({ id }) => id !== model.policyId);
    const replacement = others.find(({ id }) => id === model.replacement) ?? null;
    return h.div
      .class("contents")
      .onMount(
        Mount.map(ReadPolicyDraft({ organisationId: h.props.organisationId }), (kept) =>
          BackupPoliciesMessage.FoundDraft({ kept }),
        ),
      )
      .children(
        Group(h, {
          id: h.id("policies"),
          icon: "archive",
          title: "Backup policies",
          count: policies === null ? undefined : `${policies.length}`,
          description:
            "Shared across all volumes in this organisation. Automatic pruning only removes scheduled backups.",
          actions: [
            gate(0).allowed
              ? Button(h, {
                  onPress: BackupPoliciesMessage.ClickedNew(),
                  children: [
                    Icon(h, "plus"),
                    h.span.children(
                      "New",
                      h.span.class("@max-md/group:sr-only").children(" policy"),
                    ),
                  ],
                })
              : null,
          ],
          notices: [
            Awaited(h, AsyncResult.isInitial(access)),
            AsyncResult.isFailure(read)
              ? ProblemBanner(h, {
                  title: "Could not load the backup policies",
                  error: read.cause,
                  retry: { pending: read.waiting },
                })
              : null,
          ],
          children: [
            AsyncResult.isInitial(read)
              ? h.div
                  .class("grid place-items-center py-10")
                  .attrs({
                    role: "status",
                    "aria-label": "Loading backup policies",
                    "data-awaited": "",
                  })
                  .children(Spinner(h, "text-muted-foreground"))
              : null,
            policies === null
              ? null
              : policies.length === 0
                ? EmptyState(h, {
                    icon: "history",
                    title: "No backup policies",
                    description:
                      "Create a policy to back up volumes on a schedule and automatically prune old backups.",
                  })
                : h.ul
                    .class("divide-y")
                    .attr("aria-label", "Backup policies")
                    .children(
                      policies.map((policy) =>
                        h.li
                          .key(policy.id)
                          .class("flex items-center gap-3 px-4 py-3")
                          .children(
                            PolicySummary(h, policy),
                            gate(1).allowed || gate(2).allowed
                              ? Menu(h, {
                                  key: policy.id,
                                  props: {
                                    endsRow: true,
                                    label: `Actions for ${policy.name}`,
                                    entries: [
                                      {
                                        value: "edit",
                                        label: "Edit",
                                        icon: "edit",
                                        disabled: !gate(1).allowed,
                                      },
                                      {
                                        value: "delete",
                                        label: "Delete…",
                                        icon: "trash",
                                        danger: true,
                                        disabled: !gate(2).allowed,
                                      },
                                    ],
                                  },
                                  onEmit: {
                                    Picked: ({ value }) =>
                                      BackupPoliciesMessage.PickedAction({
                                        action: value,
                                        policyId: policy.id,
                                        replacement:
                                          policies.find(({ id }) => id !== policy.id)?.id ?? null,
                                      }),
                                  },
                                })
                              : null,
                          ),
                      ),
                    ),
          ],
        }),
        BackupPolicyForm(h, {
          key: "form",
          props: {
            open: model.open === "form" && (model.policyId === null || picked !== null),
            organisationId: h.props.organisationId,
            policy: picked,
            otherNames: others.map(({ name }) => name),
            restored: model.restored,
          },
          onEmit: { Closed: () => BackupPoliciesMessage.ClosedDialog() },
        }),
        Dialog(h, {
          key: "delete",
          alert: true,
          open: model.open === "delete",
          title: `Delete ${picked?.name ?? "this policy"}?`,
          description: `${
            replacement === null
              ? "Volumes using this policy will no longer be backed up automatically."
              : `Volumes using this policy will switch to ${replacement.name}.`
          } Existing backups are kept until you delete them.`,
          dismissible: !model.deleting,
          onClose: BackupPoliciesMessage.ClosedDialog(),
          body: () => [
            others.length === 0
              ? null
              : ChoiceField<typeof BackupPoliciesMessage.Type, Ids.BackupPolicyId | "">(h, {
                  key: "replacement",
                  label: "Reassign volumes to",
                  labelShown: true,
                  disabled: model.deleting,
                  value: model.replacement ?? "",
                  choices: [
                    { value: "", label: "No scheduled backups" },
                    ...others.map(({ id, name }) => ({ value: id, label: name })),
                  ],
                  onPick: (id) =>
                    BackupPoliciesMessage.PickedReplacement({
                      replacement: id === "" ? null : id,
                    }),
                }),
            model.problem === null ? null : ProblemBanner(h, { error: model.problem }),
          ],
          footer: (dialog) => [
            DialogCancel(h, dialog, { disabled: model.deleting }),
            Button(h, {
              variant: "destructive",
              loading: model.deleting,
              onPress: BackupPoliciesMessage.ConfirmedDelete(),
              children: [Icon(h, "trash"), "Delete policy"],
            }),
          ],
        }),
      );
  },
});

const PolicySummary = <M>(h: Html.H<M>, policy: Backups.BackupPolicy) =>
  h.div
    .class("min-w-0 flex-1")
    .children(
      h.div.class("text-sm font-medium wrap-anywhere").children(policy.name),
      h.div
        .class(
          "mt-0.5 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-muted-foreground",
        )
        .children(
          h.span.class("text-pretty").children(scheduleOf(policy.tiers)),
          h.span
            .class("flex min-w-0 items-center gap-1.5")
            .children(
              Icon(h, policy.destination.kind === "local" ? "server" : "globe", "size-3.5"),
              h.span.class("min-w-0 wrap-anywhere").children(destinationLabel(policy.destination)),
            ),
        ),
    );
