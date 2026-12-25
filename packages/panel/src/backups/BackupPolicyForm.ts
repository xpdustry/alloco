import { Backups, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { checking, gatesOf } from "../operations/accessChecks.ts";
import { ChoiceField } from "../operations/ChoiceField.ts";
import { Button } from "../ui/Button.ts";
import { InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { FormField } from "../ui/FormField.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import {
  destinationIn,
  draftOf,
  draftProblems,
  hasChanged,
  hasMoved,
  PolicyDraft,
  settledTiers,
  tiersIn,
} from "./backupPolicyDraft.ts";
import { CreateBackupPolicy, ListBackupIntegrations, UpdateBackupPolicy } from "./backupsApi.ts";
import { KeepPolicyDraft, KeptPolicy } from "./keptPolicyDraft.ts";
import { RetentionLadder } from "./RetentionLadder.ts";

type TextInput = "name" | "bucket" | "region" | "prefix";

const BackupPolicyFormMessage = UiSchema.TaggedEnum({
  Opened: {},
  Edited: { draft: PolicyDraft },
  ClickedReload: {},
  SubmittedForm: {},
  ClickedClose: {},
  SucceededSave: { created: Schema.Boolean },
  FailedSave: { problem: Problem },
});

const BackupPolicyFormEvents = UiSchema.TaggedEnum({ Closed: {} });

const Props = Schema.Struct({
  open: Schema.Boolean,
  organisationId: Ids.OrgId,
  policy: Schema.NullOr(Backups.BackupPolicy),
  otherNames: Schema.Array(Schema.String),
  /** What a reload interrupted. */
  restored: Schema.NullOr(KeptPolicy),
});

const started = ({ policy, restored }: Pick<typeof Props.Type, "policy" | "restored">) => ({
  draft: restored?.draft ?? draftOf(policy),
  initial: draftOf(policy),
  tiers: restored?.tiers ?? settledTiers(draftOf(policy).tiers, {}),
  revision: restored?.revision ?? policy?.revision ?? null,
  saving: false,
  problem: null,
});

export const BackupPolicyForm = Html.component({
  name: "BackupPolicyForm",
  props: Props,
  model: Schema.Struct({
    draft: PolicyDraft,
    initial: PolicyDraft,
    tiers: Backups.BackupTiers,
    revision: Schema.NullOr(Schema.Finite),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  message: BackupPolicyFormMessage,
  events: BackupPolicyFormEvents,
  queries: {
    access: {
      query: CheckAccess,
      args: ({ props }) =>
        props.open
          ? checking([
              { action: "network.read", targets: { scope: `org:${props.organisationId}` } },
            ])
          : undefined,
    },
    integrations: {
      query: ListBackupIntegrations,
      args: ({ props, queries }) =>
        props.open && gatesOf(queries.access)(0).allowed
          ? { params: { orgId: props.organisationId } }
          : undefined,
    },
  },
}).make({
  init: ($) => started($.props),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? BackupPolicyFormMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set(started($.props)),
    ClickedReload: ($) =>
      $.set(started({ policy: $.props.policy, restored: null })).run(
        KeepPolicyDraft.make({ organisationId: $.props.organisationId, kept: null }).pipe(
          Command.asNoop,
        ),
      ),
    Edited: ($, { draft }) => {
      const { policy, organisationId } = $.props;
      const { initial, revision } = $.model;
      const tiers = settledTiers(draft.tiers, $.model.tiers);
      const kept = hasChanged(draft, initial)
        ? { policyId: policy?.id ?? null, revision, draft, tiers }
        : null;
      return $.evolve({ draft, tiers }).run(
        KeepPolicyDraft.make({ organisationId, kept }).pipe(Command.asNoop),
      );
    },
    SubmittedForm: ($) => {
      const { draft, initial, revision, saving } = $.model;
      const { policy, organisationId, otherNames } = $.props;
      const tiers = tiersIn(draft.tiers);
      const destination = destinationIn(draft);
      if (
        saving ||
        tiers === null ||
        !Backups.schedules(tiers) ||
        destination === null ||
        Object.keys(draftProblems(draft, otherNames)).length > 0
      )
        return $.model;
      const name = draft.name.trim();
      const outcome = {
        onSuccess: () => BackupPolicyFormMessage.SucceededSave({ created: policy === null }),
        onFailure: (error: unknown) =>
          BackupPolicyFormMessage.FailedSave({ problem: problemOf(error) }),
      };
      const next = $.evolve({ saving: true, problem: null });
      if (policy === null)
        return next.run(
          CreateBackupPolicy.make({
            params: { orgId: organisationId },
            payload: { name, tiers, destination },
          }).pipe(Command.match(outcome)),
        );
      if (revision === null || revision !== policy.revision) return $.model;
      return next.run(
        UpdateBackupPolicy.make({
          params: { policyId: policy.id },
          payload: {
            name,
            tiers,
            revision: policy.revision,
            ...(hasMoved(draft, initial) ? { destination } : {}),
          },
        }).pipe(Command.match(outcome)),
      );
    },
    SucceededSave: ($, { created }) =>
      $.evolve({ saving: false, initial: $.model.draft })
        .send(
          ToastProvider,
          notice("success", created ? "Backup policy created" : "Backup policy saved"),
        )
        .emit(BackupPolicyFormEvents.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.emit(BackupPolicyFormEvents.Closed()),
  },
  view: (h, { draft, initial, tiers, revision, saving, problem }) => {
    const { open, policy, otherNames } = h.props;
    const changed = hasChanged(draft, initial);
    const stale = !saving && policy !== null && changed && revision !== policy.revision;
    const problems = draftProblems(draft, otherNames);
    const edited = (change: Partial<PolicyDraft>) =>
      BackupPolicyFormMessage.Edited({ draft: { ...draft, ...change } });
    const shown = (field: TextInput) =>
      draft[field] === initial[field] ? null : (problems[field] ?? null);
    const textField = (
      field: Exclude<TextInput, "name">,
      options: {
        readonly label: string;
        readonly placeholder: string;
        readonly maxLength: number;
        readonly hint?: string;
      },
    ) =>
      FormField(h, {
        key: field,
        ...options,
        value: draft[field],
        error: shown(field),
        disabled: saving,
        mono: true,
        onUpdate: (text) => edited({ [field]: text }),
      });
    const integrations = (retainedQueryValue(h.queries.integrations)?.integrations ?? []).filter(
      ({ kind }) => kind === "s3",
    );
    const unlisted =
      draft.integrationId !== null && !integrations.some(({ id }) => id === draft.integrationId)
        ? [{ value: draft.integrationId, label: `S3: ${draft.integrationId}` }]
        : [];
    return h.div.class("contents").children(
      UnsavedGuard(h, {
        key: "guard",
        props: { unsaved: open && changed ? "This backup policy" : null, saving },
      }),
      Dialog(h, {
        key: "form",
        open,
        title: policy === null ? "New backup policy" : `Edit ${policy.name}`,
        dismissible: !saving,
        closeLabel: "Cancel",
        onClose: BackupPolicyFormMessage.ClickedClose(),
        wide: true,
        body: (dialog) => [
          h.form
            .class("grid grid-cols-1 gap-4")
            .id(h.id("form"))
            .on("submit", BackupPolicyFormMessage.SubmittedForm(), { preventDefault: true })
            .children(
              stale
                ? InlineCallout(h, {
                    tone: "warning",
                    text: "This changed while you were editing. Reload to discard your edits and start again.",
                    actions: [
                      Button(h, {
                        size: "sm",
                        variant: "ghost",
                        onPress: BackupPolicyFormMessage.ClickedReload(),
                        children: ["Reload"],
                      }),
                    ],
                  })
                : null,
              FormField(h, {
                key: "name",
                label: "Name",
                className: "sm:max-w-sm",
                value: draft.name,
                error: shown("name"),
                disabled: saving,
                maxLength: 64,
                placeholder: policy === null ? "nightly" : undefined,
                onUpdate: (name) => edited({ name }),
                decorate: (input) => (policy === null ? dialog.initialFocus(input) : input),
              }),
              RetentionLadder(h, {
                key: "ladder",
                props: { tiers, typed: draft.tiers, disabled: saving },
                onEmit: {
                  Typed: ({ tier, text }) => edited({ tiers: { ...draft.tiers, [tier]: text } }),
                  Removed: ({ tier }) => {
                    const { [tier]: _removed, ...rest } = draft.tiers;
                    return edited({ tiers: rest });
                  },
                },
              }),
              h.div
                .class("grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-2")
                .children(
                  h.div.class("flex flex-col gap-2 sm:col-span-2 sm:max-w-sm").children(
                    ChoiceField<typeof BackupPolicyFormMessage.Type, Ids.IntegrationId | "local">(
                      h,
                      {
                        key: "destination",
                        label: "Destination",
                        labelShown: true,
                        disabled: saving,
                        value: draft.kind === "local" ? "local" : (draft.integrationId ?? "local"),
                        choices: [
                          { value: "local", label: "This node" },
                          ...integrations.map(({ id, name, address }) => ({
                            value: id,
                            label: `S3: ${name} (${address})`,
                          })),
                          ...unlisted,
                        ],
                        onPick: (picked) =>
                          edited(
                            picked === "local"
                              ? { kind: "local" }
                              : { kind: "s3", integrationId: picked },
                          ),
                      },
                    ),
                    draft.kind === "local" && integrations.length === 0
                      ? h.p
                          .class("text-xs text-muted-foreground")
                          .children("Add S3 storage in Integrations to keep backups off this node.")
                      : null,
                  ),
                  draft.kind === "s3"
                    ? h.div.class("contents").children(
                        textField("bucket", {
                          label: "Bucket",
                          placeholder: "alloco-backups",
                          maxLength: 255,
                        }),
                        textField("prefix", {
                          label: "Prefix",
                          placeholder: "nightly/",
                          maxLength: 512,
                          hint: "Optional. Keys inside the bucket start with it.",
                        }),
                        textField("region", {
                          label: "Region",
                          placeholder: "us-east-1",
                          maxLength: 64,
                          hint: "Cloudflare R2 uses auto; MinIO accepts us-east-1.",
                        }),
                        ChoiceField(h, {
                          key: "addressing",
                          label: "Addressing",
                          labelShown: true,
                          disabled: saving,
                          value: draft.addressing,
                          choices: [
                            { value: "path", label: "Path-style (MinIO, Garage, R2)" },
                            { value: "virtual", label: "Virtual-hosted (AWS S3)" },
                          ],
                          onPick: (addressing) => edited({ addressing }),
                        }),
                      )
                    : null,
                ),
              problem === null ? null : ProblemBanner(h, { error: problem }),
            ),
        ],
        footer: (dialog) => [
          DialogCancel(h, dialog, { disabled: saving }),
          Button(h, {
            variant: "default",
            type: "submit",
            form: h.id("form"),
            loading: saving,
            disabled:
              tiersIn(draft.tiers) === null ||
              !Backups.schedules(tiers) ||
              stale ||
              Object.keys(problems).length > 0 ||
              (policy !== null && !changed),
            children: [policy === null ? "Create policy" : "Save"],
          }),
        ],
      }),
    );
  },
});
