import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetMasterKey } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { Asked, ask, ShellDialogs } from "../shell/ShellDialogs.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { FINGERPRINT_HINT, MASTER_KEY_CHECK, VerifyMasterKeyDialog } from "./MasterKeyDialog.ts";

const Message = UiSchema.TaggedEnum({
  ClickedSave: {},
  ClickedVerify: {},
  ClosedVerify: {},
  ClickedRetry: {},
});

export const MasterKeySection = Html.component({
  name: "MasterKeySection",
  model: Schema.Struct({ verifying: Schema.Boolean }),
  message: Message,
  queries: {
    status: { query: GetMasterKey, args: () => ({}) },
    gates: { query: CheckAccess, args: () => ({ checks: [MASTER_KEY_CHECK] }) },
  },
}).make({
  init: () => ({ verifying: false }),
  update: {
    ClickedSave: ($) => $.send(ShellDialogs, ask(Asked.SaveMasterKey())),
    ClickedVerify: ($) => $.set({ verifying: true }),
    ClosedVerify: ($) => $.set({ verifying: false }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  view: (h, { verifying }) => {
    const gate = gateOf(h.queries.gates, MASTER_KEY_CHECK);
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: h.id("master-key"),
        icon: "key",
        title: "Master key",
        description:
          "Decrypts the secrets in a restored database. No backup includes it, so save it in your password manager.",
        actions: [
          GatedButton(h, {
            key: "verify",
            props: { label: "Check", rest: "a saved key", variant: "ghost", gate },
            onEmit: { Pressed: () => Message.ClickedVerify() },
          }),
          GatedButton(h, {
            key: "save",
            props: { label: "Save key", gate },
            onEmit: { Pressed: () => Message.ClickedSave() },
          }),
        ],
        children: ReadState(h, {
          result: h.queries.status,
          what: "the master key's status",
          className: "p-4",
          onRetry: Message.ClickedRetry(),
          children: ({ fingerprint, installationId, masterKeyBackedUpAt }) => [
            ValueRow(h, {
              key: "saved",
              label: "Saved copy",
              children: [
                masterKeyBackedUpAt === null
                  ? h.span
                      .class("inline-flex items-center gap-1.5 text-sm text-warning-foreground")
                      .children(Icon(h, "alert"), "Not confirmed yet")
                  : h.span
                      .class("inline-flex items-center gap-1.5 text-sm")
                      .children(
                        Icon(h, "check", "text-success"),
                        "Confirmed ",
                        RelativeTime(h, { key: "at", props: { at: masterKeyBackedUpAt } }),
                      ),
              ],
            }),
            ValueRow(h, {
              key: "fingerprint",
              label: "Fingerprint",
              description: FINGERPRINT_HINT,
              children: [
                h.span.class("inline-flex w-44 min-w-0 text-xs").children(
                  CopyValue(h, {
                    key: "value",
                    props: { text: fingerprint, what: "Fingerprint" },
                  }),
                ),
              ],
            }),
            ValueRow(h, {
              key: "installation",
              label: "Installation ID",
              children: [
                h.span.class("inline-flex min-w-0 text-xs").children(
                  CopyValue(h, {
                    key: "installation",
                    props: { text: installationId, what: "Installation ID", long: "wrap" },
                  }),
                ),
              ],
            }),
          ],
        }),
        dialogs: [
          VerifyMasterKeyDialog(h, {
            key: "verify-dialog",
            props: { open: verifying },
            onEmit: { Closed: () => Message.ClosedVerify() },
          }),
        ],
      }),
    );
  },
});
