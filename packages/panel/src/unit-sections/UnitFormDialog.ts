import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel, type DialogParts } from "../ui/Dialog.ts";
import type { Problem } from "../ui/problem.ts";

export interface DialogNotice {
  readonly title: string;
  readonly detail: string;
}

export const UnitFormDialog = <
  M,
  const C extends View.Children<M>,
  const A extends View.Children<M> = [],
  const S extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly title: string;
    readonly description?: string;
    readonly saving: boolean;
    readonly submitting?: boolean;
    readonly ready: boolean;
    readonly submitLabel: string;
    readonly problem: Problem | null;
    readonly notice?: DialogNotice | null;
    readonly onSubmit: M;
    readonly onClose: M;
    readonly fields: (dialog: DialogParts) => C;
    readonly actions?: A;
    readonly aside?: S;
  },
) =>
  h.div.class("contents").children(
    Dialog(h, {
      key: options.key,
      open: options.open,
      title: options.title,
      ...(options.description === undefined ? {} : { description: options.description }),
      dismissible: !options.saving,
      onClose: options.onClose,
      body: (dialog) => [
        h.form
          .class("grid gap-4")
          .id(h.id(options.key))
          .on("submit", options.onSubmit, { preventDefault: true })
          .children(
            options.notice === undefined || options.notice === null
              ? null
              : Callout(h, {
                  tone: "warning",
                  title: options.notice.title,
                  children: [h.p(options.notice.detail)],
                }),
            options.fields(dialog),
            options.problem === null ? null : ProblemBanner(h, { error: options.problem }),
          ),
      ],
      footer: (dialog) => [
        h.span.class("contents").children(options.aside ?? []),
        DialogCancel(h, dialog, { disabled: options.saving }),
        options.actions === undefined ? null : h.span.class("contents").children(options.actions),
        Button(h, {
          variant: "default",
          type: "submit",
          form: h.id(options.key),
          loading: options.submitting ?? options.saving,
          disabled: !options.ready || options.saving,
          children: [options.submitLabel],
        }),
      ],
    }),
  );
