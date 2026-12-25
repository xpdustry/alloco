import { Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Gate } from "../account/shared/accessGates.ts";
import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { PaneBar } from "../ui/Card.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { FoldGlyph } from "../ui/Disclosure.ts";
import { Fold } from "../ui/Fold.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Viewport } from "../ui/Viewport.ts";
import { RemoveKeyPatch } from "./fileCommands.ts";
import { FileProblem, fileProblemOf } from "./fileProblem.ts";
import { KeyPatchDialog } from "./KeyPatchDialog.ts";

const KeysMessage = UiSchema.TaggedEnum({
  Asked: { asking: Schema.NullOr(Schema.Literals(["edit", "remove"])) },
  ToggledFold: { open: Schema.Boolean },
  ConfirmedRemove: {},
  SucceededRemove: {},
  FailedRemove: { problem: FileProblem },
});

type H = Html.H<typeof KeysMessage.Type>;

const Entries = (h: H, { entries }: Runtime.KeyPatch) =>
  h.dl.class("flex flex-col").children(
    entries.map(({ key, value }) =>
      h.div
        .key(key)
        .class("flex flex-col gap-1.5 border-b border-border/60 py-2.5 last:border-b-0")
        .children(
          h.dt.class("font-mono text-xs font-medium").children(key),
          h.dd
            .class("rounded-md border bg-muted/30 px-2.5 py-1.5 font-mono text-xs break-all")
            .children(`${value}`),
        ),
    ),
  );

export const ManagedKeysAside = Html.component({
  name: "ManagedKeysAside",
  props: Schema.Struct({ unitId: Ids.UnitId, patch: Runtime.KeyPatch, write: Gate }),
  model: Schema.Struct({
    asking: Schema.NullOr(Schema.Literals(["edit", "remove"])),
    open: Schema.Boolean,
    pending: Schema.Boolean,
    problem: Schema.NullOr(FileProblem),
  }),
  message: KeysMessage,
  reads: { viewport: Viewport },
}).make({
  init: () => ({ asking: null, open: false, pending: false, problem: null }),
  update: {
    Asked: ($, { asking }) => $.evolve({ asking, problem: null }),
    ToggledFold: ($, { open }) => $.evolve({ open }),
    ConfirmedRemove: ($) => {
      const { unitId, patch } = $.props;
      return $.model.pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            RemoveKeyPatch.make({ unitId, target: patch.target, revision: patch.revision }).pipe(
              Command.match({
                onSuccess: () => KeysMessage.SucceededRemove(),
                onFailure: (error) => KeysMessage.FailedRemove({ problem: fileProblemOf(error) }),
              }),
            ),
          );
    },
    SucceededRemove: ($) =>
      $.evolve({ pending: false, asking: null }).send(
        ToastProvider,
        notice("success", "Managed keys removed"),
      ),
    FailedRemove: ($, { problem }) => $.evolve({ pending: false, problem }),
  },
  view: (h, model) => {
    const { unitId, patch, write } = h.props;
    const phone = h.reads.viewport.shell === "phone";
    const actions = [
      GatedButton(h, {
        key: "edit",
        props: { gate: write, size: "toolbar", variant: "ghost", icon: "edit", label: "Edit" },
        onEmit: { Pressed: () => KeysMessage.Asked({ asking: "edit" }) },
      }),
      GatedButton(h, {
        key: "remove",
        props: {
          gate: write,
          size: "toolbar-icon",
          variant: "ghost",
          icon: "trash",
          compact: true,
          label: "Stop managing these keys",
        },
        onEmit: { Pressed: () => KeysMessage.Asked({ asking: "remove" }) },
      }),
    ] as const;
    const title = [
      Icon(h, "key", "text-muted-foreground"),
      "Managed keys",
      Badge(h, { variant: "secondary", className: "tabular-nums" }).children(
        `${patch.entries.length}`,
      ),
    ] as const;
    const applied = `Applied on each start (${patch.format}). Other keys are unchanged.`;
    return h.aside
      .class(
        "flex min-h-0 min-w-0 flex-col phone:order-first phone:border-b desk:border-t desk:xl:border-t-0 desk:xl:border-l",
      )
      .attrs({ "aria-label": "Managed keys", "data-slot": "managed-keys" })
      .children(
        phone
          ? Fold(h, {
              key: "fold",
              open: model.open,
              onToggle: (open) => KeysMessage.ToggledFold({ open }),
              head: (trigger) => [
                h.div
                  .class("flex items-center pr-1.5")
                  .children(
                    trigger(
                      PlainButton(h).class(
                        "group flex h-11 min-w-0 flex-1 items-center gap-2 pr-1 pl-4 text-sm font-medium focus-ring-inset",
                      ),
                    ).children(title, h.span.class("ml-auto").children(FoldGlyph(h))),
                    actions,
                  ),
              ],
              children: [
                h.div
                  .class("max-h-64 overflow-y-auto border-t px-4")
                  .children(
                    Entries(h, patch),
                    h.p.class("border-t py-2.5 text-xs text-muted-foreground").children(applied),
                  ),
              ],
            })
          : [
              PaneBar(h, "text-sm font-medium")
                .key("bar")
                .children(
                  title,
                  h.div.class("ml-auto flex shrink-0 toolbar-icons").children(actions),
                ),
              h.div
                .key("entries")
                .class("min-h-0 flex-1 overflow-y-auto px-4")
                .children(Entries(h, patch)),
              h.p
                .key("applied")
                .class("mt-auto shrink-0 border-t px-4 py-2.5 text-xs text-muted-foreground")
                .children(applied),
            ],
        KeyPatchDialog(h, {
          key: "edit-dialog",
          props: {
            open: model.asking === "edit",
            unitId,
            patch,
            target: patch.target,
            fixed: true,
          },
          onEmit: { Closed: () => KeysMessage.Asked({ asking: null }) },
        }),
        ConfirmDialog(h, {
          key: "remove-dialog",
          props: {
            open: model.asking === "remove",
            title: "Stop managing these keys?",
            description: `Stops updating ${patch.entries.length === 1 ? "this key" : "these keys"} in ${patch.target}. Existing values are unchanged.`,
            confirmLabel: "Stop managing",
            pending: model.pending,
            problem: model.problem,
          },
          onEmit: {
            Confirmed: () => KeysMessage.ConfirmedRemove(),
            Closed: () => KeysMessage.Asked({ asking: null }),
          },
        }),
      );
  },
});
