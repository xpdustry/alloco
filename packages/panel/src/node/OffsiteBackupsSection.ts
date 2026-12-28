import type { System } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { GetNodeSettings, GetOffsiteBackups } from "../access/accountOrgNodeApi.ts";
import { gateOf } from "../api/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Callout } from "../ui/Callout.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ReadState } from "../ui/ReadState.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { TitledGroup } from "../ui/TitledGroup.ts";
import { TestOffsiteBackups, UpdateNodeSettings } from "./nodeCommands.ts";
import { OFFSITE_CHECK, OffsiteBackupsDialog } from "./OffsiteBackupsDialog.ts";

const { definition: RemoveOffsiteDialog } = makeConfirmAction({
  name: "RemoveOffsiteDialog",
  target: Schema.Int,
  describe: () => ({
    title: "Stop off-site copies?",
    description:
      "New backups stay on this node only. Copies already in the bucket are not deleted.",
    confirmLabel: "Remove bucket",
  }),
  run: (revision) => UpdateNodeSettings.make({ payload: { revision, systemBackupS3: null } }),
  done: "Off-site bucket removed",
});

const OffsiteMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClickedRemove: { revision: Schema.Int },
  ClickedTest: {},
  SettledTest: { detail: Schema.NullOr(Schema.String) },
  FailedTest: { problem: Problem },
  ClosedDialog: {},
});
const Message = OffsiteMessage;
type Message = typeof Message.Type;

const Muted = (h: Html.H<Message>, text: string) =>
  h.span.class("text-sm text-muted-foreground").children(text);

const Rows = (
  h: Html.H<Message>,
  { destination, folder, newest, copies, checkedAt, problem }: System.OffsiteBackups,
) => {
  if (destination === null)
    return [
      EmptyState(h, {
        icon: "cloud",
        title: "Backups are only on this node",
        description: "Add an S3 bucket to keep a copy if the disk is lost.",
      }),
    ];
  return [
    problem === null
      ? null
      : h.div
          .key("problem")
          .class("p-4")
          .children(
            Callout(h, {
              tone: "warning",
              title: "The last upload failed",
              children: [
                h.p.children(problem.detail),
                h.p.children("Backups on this node continue. Alloco tries again every hour."),
              ],
            }),
          ),
    ValueRow(h, {
      key: "bucket",
      label: "Bucket",
      children: [
        h.span
          .class("min-w-0 font-mono text-xs wrap-anywhere")
          .children(`${destination.bucket}/${folder}`),
      ],
    }),
    ValueRow(h, {
      key: "endpoint",
      label: "S3 address",
      children: [
        h.span.class("min-w-0 font-mono text-xs wrap-anywhere").children(destination.endpoint),
      ],
    }),
    ValueRow(h, {
      key: "newest",
      label: "Newest copy",
      children: [
        newest === null
          ? Muted(h, checkedAt === null ? "Uploading the first copy…" : "None yet")
          : h.span
              .class("text-sm")
              .children(RelativeTime(h, { key: "at", props: { at: newest.createdAt } })),
      ],
    }),
    ValueRow(h, {
      key: "copies",
      label: "Copies",
      children: [h.span.class("text-sm tabular-nums").children(`${copies}`)],
    }),
  ];
};

export const OffsiteBackupsSection = Html.component({
  name: "OffsiteBackupsSection",
  model: Schema.Struct({
    editing: Schema.Boolean,
    testing: Schema.Boolean,
    removing: Schema.NullOr(Schema.Int),
  }),
  message: Message,
  queries: {
    offsite: { query: GetOffsiteBackups, args: () => ({}) },
    gates: { query: CheckAccess, args: () => ({ checks: [OFFSITE_CHECK] }) },
    settings: {
      query: GetNodeSettings,
      args: ({ queries }) => (gateOf(queries.gates, OFFSITE_CHECK).allowed ? {} : undefined),
    },
  },
}).make({
  init: () => ({ editing: false, testing: false, removing: null }),
  update: {
    ClickedEdit: ($) => $.evolve({ editing: true }),
    ClickedRemove: ($, { revision }) => $.evolve({ removing: revision }),
    ClickedTest: ($) =>
      $.model.testing
        ? $.model
        : $.evolve({ testing: true }).run(
            TestOffsiteBackups.make({}).pipe(
              Command.match({
                onSuccess: ({ ok, detail }) =>
                  Message.SettledTest({ detail: ok ? null : (detail ?? "The test failed.") }),
                onFailure: (error) => Message.FailedTest({ problem: problemOf(error) }),
              }),
            ),
          ),
    SettledTest: ($, { detail }) =>
      $.evolve({ testing: false }).send(
        ToastProvider,
        detail === null
          ? notice("success", "The bucket works")
          : notice("danger", "The bucket test failed", detail),
      ),
    FailedTest: ($, { problem }) =>
      $.evolve({ testing: false }).send(
        ToastProvider,
        failureNotice("Could not test the bucket", problem),
      ),
    ClosedDialog: ($) => $.evolve({ editing: false, removing: null }),
  },
  view: (h, { editing, testing, removing }) => {
    const gate = gateOf(h.queries.gates, OFFSITE_CHECK);
    const settings = retainedQueryValue(h.queries.settings);
    const set = settings !== null && settings.systemBackupS3 !== null;
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: "off-site-copies",
        icon: "cloud",
        title: "Off-site copies",
        description:
          "Uploads each database backup to an S3 bucket. The master key is never uploaded.",
        actions:
          settings === null
            ? []
            : [
                set
                  ? GatedButton(h, {
                      key: "remove",
                      props: {
                        label: "Remove",
                        icon: "trash",
                        variant: "ghost",
                        compact: true,
                        gate,
                      },
                      onEmit: {
                        Pressed: () => Message.ClickedRemove({ revision: settings.revision }),
                      },
                    })
                  : null,
                set
                  ? GatedButton(h, {
                      key: "test",
                      props: { label: "Test", gate, loading: testing },
                      onEmit: { Pressed: () => Message.ClickedTest() },
                    })
                  : null,
                GatedButton(h, {
                  key: "edit",
                  props: {
                    label: set ? "Edit" : "Add bucket",
                    ...(set ? {} : { icon: "plus" as const }),
                    gate,
                  },
                  onEmit: { Pressed: () => Message.ClickedEdit() },
                }),
              ],
        children: ReadState(h, {
          result: h.queries.offsite,
          what: "the off-site copies",
          className: "p-4",
          children: (offsite) => Rows(h, offsite),
        }),
        dialogs: [
          settings === null
            ? null
            : OffsiteBackupsDialog(h, {
                key: "edit-dialog",
                props: { open: editing, subject: settings, gate },
                onEmit: { Closed: () => Message.ClosedDialog() },
              }),
          RemoveOffsiteDialog(h, {
            key: "remove-dialog",
            props: { target: removing },
            onEmit: { Closed: () => Message.ClosedDialog() },
          }),
        ],
      }),
    );
  },
});
