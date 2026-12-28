import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../../ui/Button.ts";
import { Callout, ProblemBanner } from "../../ui/Callout.ts";
import { Dialog, DialogCancel, type DialogParts } from "../../ui/Dialog.ts";
import type { FormNotice } from "../../ui/formDraft.ts";
import { GatedButton } from "../../ui/GatedButton.ts";
import type { Problem } from "../../ui/problem.ts";
import { ALLOWED, deniedBecause, type Gate } from "./accessGates.ts";

export const FormDialog = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly title: string;
    readonly description?: string;
    readonly submitLabel: string;
    readonly saving: boolean;
    readonly ready: boolean;
    readonly gate?: Gate;
    readonly blocked?: string | null;
    readonly problem: Problem | null;
    readonly notice?: FormNotice | null;
    readonly on: { readonly submit: M; readonly close: M };
    readonly body: (dialog: DialogParts) => C;
  },
) => {
  const { key, open, saving, on, gate = ALLOWED, blocked = null, notice = null } = options;
  const form = h.id(`${key}-form`);
  return Dialog(h, {
    key,
    open,
    title: options.title,
    ...(options.description === undefined ? {} : { description: options.description }),
    dismissible: !saving,
    closeLabel: "Cancel",
    onClose: on.close,
    body: (dialog) => [
      h.form
        .id(form)
        .class("flex flex-col gap-4")
        .on("submit", on.submit, { preventDefault: true })
        .children(
          notice === null
            ? null
            : Callout(h, {
                tone: "warning",
                title: notice.title,
                children: [h.p(notice.detail)],
              }),
          h.div.class("contents").children(options.body(dialog)),
          options.problem === null ? null : ProblemBanner(h, { error: options.problem }),
          PlainButton(h).attrs({ type: "submit", hidden: "", tabindex: "-1" }),
        ),
    ],
    footer: (dialog) => [
      DialogCancel(h, dialog, { disabled: saving }),
      GatedButton(h, {
        key: `${key}-submit`,
        props: {
          label: options.submitLabel,
          variant: "default",
          gate: gate.allowed && blocked !== null ? deniedBecause(blocked) : gate,
          loading: saving,
          disabled: !options.ready,
        },
        onEmit: { Pressed: () => on.submit },
      }),
    ],
  });
};
