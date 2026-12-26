import type { Ids, Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import type { Html } from "effect/ui/html";

import { PasswordField } from "../account/shared/PasswordField.ts";
import { LimitSliders } from "../org/LimitSliders.ts";
import { Advanced } from "../ui/Advanced.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { Callout, type CalloutTone, InlineCallout } from "../ui/Callout.ts";
import type { DialogParts } from "../ui/Dialog.ts";
import { Pills } from "../ui/FormRows.ts";
import { Glide } from "../ui/Glide.ts";
import { Icon } from "../ui/Icons.ts";
import { ResourceSlider } from "../ui/ResourceSlider.ts";
import { SelectField, type SelectOption } from "../ui/SelectField.ts";
import { VolumeUsage } from "../volumes/VolumeUsage.ts";
import { ProcessRunFields } from "./ProcessRunFields.ts";
import type { PickGroup } from "./serverPicks.ts";
import { ServerTree } from "./ServerTree.ts";
import { UnitDnsRecords } from "./UnitDnsRecords.ts";
import type { DnsRecord } from "./unitDomainDraft.ts";
import { UnitCheckbox, UnitTextArea, UnitTextField } from "./unitFormFields.ts";
import type { LimitsDraft } from "./unitLimitsDraft.ts";
import type { RunDraft } from "./unitProcessDraft.ts";

interface Named {
  readonly key: string;
  readonly label: string;
  readonly hint?: string | undefined;
}

interface Typed extends Named {
  readonly error?: string | null;
  readonly placeholder?: string;
  readonly mono?: boolean;
  readonly numeric?: boolean;
  readonly whole?: boolean;
  readonly quiet?: boolean;
  readonly width?: string;
  /** Starts at one line and grows with what is typed. */
  readonly growing?: boolean;
}

interface Beside<Draft> {
  readonly label: string;
  readonly disabled?: boolean;
  readonly set: () => Draft;
}

export type PlainField<Draft> =
  | (Typed & {
      readonly kind: "text" | "area";
      readonly value: string;
      readonly beside?: Beside<Draft>;
      readonly set: (value: string) => Draft;
    })
  | (Typed & {
      readonly kind: "secret";
      readonly value: Redacted.Redacted<string>;
      readonly set: (value: Redacted.Redacted<string>) => Draft;
    })
  | (Named & {
      readonly kind: "check";
      readonly checked: boolean;
      readonly disabled?: boolean;
      /** Shown beside the label instead of under it. */
      readonly aside?: string;
      readonly set: (checked: boolean) => Draft;
    })
  | (Named & {
      readonly kind: "select";
      readonly value: string;
      readonly placeholder?: string;
      readonly options: ReadonlyArray<SelectOption>;
      /** A button beside the picker that leaves this dialog to make something to pick. */
      readonly make?: string;
      readonly set: (value: string) => Draft;
    })
  | (Named & {
      readonly kind: "slider";
      readonly unit: string;
      readonly stops: ReadonlyArray<number>;
      readonly available: number | null;
      readonly value: string;
      readonly error: string | null;
      readonly set: (value: string) => Draft;
    })
  | {
      readonly kind: "disk";
      readonly key: string;
      readonly volume: Runtime.Volume;
      readonly usage: Runtime.VolumeUsage | null;
    }
  | (Named & {
      readonly kind: "pills";
      readonly value: string;
      readonly options: ReadonlyArray<{
        readonly value: string;
        readonly label: string;
        readonly disabled?: boolean;
      }>;
      readonly set: (value: string) => Draft;
    })
  | {
      readonly kind: "limits";
      readonly key: string;
      readonly usage: Runtime.OrganisationUsage | null;
      readonly own: { readonly cpuMillis: number; readonly memoryMiB: number } | undefined;
      readonly value: LimitsDraft;
      readonly errors: { readonly [Field in keyof LimitsDraft]: string | null };
      readonly set: (value: LimitsDraft) => Draft;
    }
  | {
      readonly kind: "run";
      readonly key: string;
      readonly value: RunDraft;
      readonly problems: Parameters<typeof ProcessRunFields>[1]["problems"];
      readonly error: string | null;
      readonly set: (patch: Partial<RunDraft>) => Draft;
    }
  | {
      readonly kind: "servers";
      readonly key: string;
      readonly label: string;
      readonly groups: ReadonlyArray<PickGroup>;
      readonly picked: ReadonlyArray<Ids.UnitId>;
      readonly set: (picked: ReadonlyArray<Ids.UnitId>) => Draft;
    }
  | {
      readonly kind: "note";
      readonly key: string;
      readonly tone: CalloutTone;
      readonly title: string;
      readonly detail?: string;
    }
  | {
      readonly kind: "aside";
      readonly key: string;
      readonly tone: CalloutTone;
      readonly words: string;
    }
  | {
      readonly kind: "records";
      readonly key: string;
      readonly title: string;
      readonly records: ReadonlyArray<DnsRecord>;
    }
  | {
      readonly kind: "press";
      readonly key: string;
      readonly label: string;
      readonly set: () => Draft;
    };

export type FormField<Draft> =
  | PlainField<Draft>
  | {
      readonly kind: "group";
      readonly key: string;
      readonly label: string;
      readonly fields: ReadonlyArray<PlainField<Draft>>;
    }
  | {
      readonly kind: "row";
      readonly key: string;
      readonly fields: ReadonlyArray<PlainField<Draft>>;
    }
  | {
      readonly kind: "advanced";
      readonly key: string;
      readonly summary: string;
      /** One field to a line, where the fold would put three beside each other. */
      readonly wide?: boolean;
      readonly fields: ReadonlyArray<PlainField<Draft>>;
    };

export const fieldProblem = <Draft>(fields: ReadonlyArray<FormField<Draft>>): string | null => {
  for (const field of fields) {
    if (field.kind === "group" || field.kind === "row" || field.kind === "advanced") {
      const problem = fieldProblem(field.fields);
      if (problem !== null) return problem;
      continue;
    }
    if (field.kind === "limits") {
      const { cores, memoryGiB, processes } = field.errors;
      const problem = cores ?? memoryGiB ?? processes;
      if (problem !== null) return problem;
      continue;
    }
    if ("error" in field && field.error !== undefined && field.error !== null) return field.error;
  }
  return null;
};

interface FormContext<M, Draft> {
  readonly disabled: boolean;
  readonly focus: DialogParts | null;
  readonly onEdit: (draft: Draft) => M;
  readonly onMake?: M | undefined;
}

const TextEntry = <M, Draft>(
  h: Html.H<M>,
  field: Extract<PlainField<Draft>, { readonly kind: "area" | "text" }>,
  { disabled, focus, onEdit }: FormContext<M, Draft>,
) =>
  UnitTextField(h, {
    ...field,
    type: field.whole === true ? "number" : "text",
    disabled,
    onUpdate: (value) => onEdit(field.set(value)),
    ...(focus === null ? {} : { decorate: (input) => focus.initialFocus(input) }),
    beside:
      field.beside === undefined
        ? []
        : [
            Button(h, {
              size: "sm",
              variant: "outline",
              disabled: disabled || field.beside.disabled === true,
              onPress: onEdit(field.beside.set()),
              children: [field.beside.label],
            }),
          ],
  });

const SelectEntry = <M, Draft>(
  h: Html.H<M>,
  field: Extract<PlainField<Draft>, { readonly kind: "select" }>,
  { disabled, onEdit, onMake }: FormContext<M, Draft>,
) => {
  const select = SelectField(h, {
    key: field.key,
    props: {
      labelLook: "plain",
      label: field.label,
      value: field.value,
      options: field.options,
      disabled,
      ...(field.hint === undefined ? {} : { hint: field.hint }),
      ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
    },
    onEmit: { Picked: ({ value }) => onEdit(field.set(value)) },
  });
  return field.make === undefined || onMake === undefined
    ? select
    : h.div
        .key(field.key)
        .class("grid grid-cols-label-value items-start gap-x-2")
        .children(
          select,
          Button(h, {
            size: "sm",
            disabled,
            onPress: onMake,
            className: "mt-6 self-start phone:mt-6.5",
            children: [Icon(h, "plus"), field.make],
          }),
        );
};

const FormEntry = <M, Draft>(
  h: Html.H<M>,
  field: PlainField<Draft>,
  form: FormContext<M, Draft>,
) => {
  const { disabled, focus, onEdit } = form;
  switch (field.kind) {
    case "text":
      return TextEntry(h, field, form);
    case "area":
      return UnitTextArea(h, {
        ...field,
        disabled,
        onUpdate: (value) => onEdit(field.set(value)),
        ...(focus === null ? {} : { decorate: (area) => focus.initialFocus(area) }),
      });
    case "secret":
      return PasswordField(h, {
        key: field.key,
        props: {
          label: field.label,
          value: Redacted.value(field.value),
          autocomplete: "new-password",
          subject: "secret",
          mono: true,
          hint: field.hint,
          error: field.error ?? null,
          placeholder: field.placeholder,
          disabled,
          autofocus: focus !== null,
        },
        onEmit: { Updated: ({ value }) => onEdit(field.set(Redacted.make(value))) },
      });
    case "check":
      return UnitCheckbox(h, {
        ...field,
        disabled: disabled || field.disabled === true,
        onToggle: (checked) => onEdit(field.set(checked)),
      });
    case "slider":
      return h.div.key(field.key).children(
        ResourceSlider(h, {
          ...field,
          disabled,
          onChange: (value) => onEdit(field.set(value)),
        }),
      );
    case "disk":
      return h.div.key(field.key).children(
        VolumeUsage(h, {
          volume: field.volume,
          read:
            field.usage === null
              ? AsyncResult.initial(true)
              : AsyncResult.success({ usage: field.usage }),
          onRetry: null,
        }),
      );
    case "select":
      return SelectEntry(h, field, form);
    case "pills":
      return h.div
        .key(field.key)
        .class("flex min-w-0 flex-col gap-1.5")
        .children(
          h.span
            .class("text-xs text-muted-foreground")
            .attr("aria-hidden", "true")
            .children(field.label),
          Pills(h, {
            key: field.key,
            label: field.label,
            reveals: true,
            value: field.value,
            items: field.options,
            disabled,
            onPick: (value) => onEdit(field.set(value)),
          }),
        );
    case "limits":
      return h.div.key(field.key).children(
        LimitSliders(h, {
          usage: field.usage,
          own: field.own,
          limits: field.value,
          errors: field.errors,
          disabled,
          onChange: (limits) => onEdit(field.set({ ...field.value, ...limits })),
        }),
      );
    case "run":
      return h.div
        .key(field.key)
        .class("grid min-w-0 gap-4 sm:grid-cols-3")
        .children(
          ProcessRunFields(h, {
            draft: field.value,
            problems: field.problems,
            disabled,
            onEdit: (patch) => onEdit(field.set(patch)),
          }),
        );
    case "servers":
      return h.fieldset
        .key(field.key)
        .class("min-w-0")
        .disabled(disabled)
        .children(
          ServerTree(h, {
            key: field.key,
            props: {
              label: field.label,
              groups: field.groups,
              selected: field.picked,
              loading: false,
              failed: false,
            },
            onEmit: { Changed: ({ selected }) => onEdit(field.set(selected)) },
          }),
        );
    case "note":
      return h.div.key(field.key).children(
        Callout(h, {
          tone: field.tone,
          title: field.title,
          children: field.detail === undefined ? [] : [h.p(field.detail)],
        }),
      );
    case "aside":
      return h.div
        .key(field.key)
        .children(InlineCallout(h, { tone: field.tone, text: field.words }));
    case "records":
      return h.div
        .key(field.key)
        .class("flex min-w-0 flex-col gap-2")
        .children(
          h.p.class("text-sm font-medium").children(field.title),
          UnitDnsRecords(h, field.key, field.records),
        );
    case "press":
      return PlainButton(h)
        .key(field.key)
        .class(
          "touch-target relative w-fit rounded-sm text-sm underline underline-offset-4 focus-ring disabled:opacity-50",
        )
        .disabled(disabled)
        .on("click", onEdit(field.set()))
        .children(field.label);
  }
};

export const FormFields = <M, Draft>(
  h: Html.H<M>,
  fields: ReadonlyArray<FormField<Draft>>,
  form: {
    readonly disabled: boolean;
    readonly dialog: DialogParts;
    readonly onEdit: (draft: Draft) => M;
    readonly onMake?: M;
    readonly fold?: { readonly open: boolean; readonly onToggle: (open: boolean) => M };
  },
) => {
  const entry = { disabled: form.disabled, onEdit: form.onEdit, onMake: form.onMake };
  const first = fields.findIndex(
    ({ kind }) => kind === "text" || kind === "area" || kind === "secret" || kind === "row",
  );
  return Glide(h, {
    content: h.div.class("grid gap-4"),
    children: fields.map((field, index) =>
      field.kind === "row"
        ? h.div
            .key(field.key)
            .class("flex flex-wrap items-start gap-x-4 gap-y-3")
            .children(
              field.fields.map((each, at) =>
                FormEntry(h, each, {
                  ...entry,
                  focus: index === first && at === 0 ? form.dialog : null,
                }),
              ),
            )
        : field.kind === "group"
          ? h.fieldset
              .key(field.key)
              .class("grid min-w-0 gap-3 rounded-lg border p-3")
              .children(
                h.legend.class("px-1 text-xs font-medium").children(field.label),
                field.fields.map((each) => FormEntry(h, each, { ...entry, focus: null })),
              )
          : field.kind === "advanced"
            ? form.fold === undefined
              ? null
              : Advanced(h, {
                  key: field.key,
                  summary: field.summary,
                  ...form.fold,
                  invalid: fieldProblem(field.fields) !== null,
                  children: [
                    h.div
                      .class(field.wide === true ? "grid min-w-0 gap-4 sm:col-span-3" : "contents")
                      .children(
                        field.fields.map((each) => FormEntry(h, each, { ...entry, focus: null })),
                      ),
                  ],
                })
            : FormEntry(h, field, { ...entry, focus: index === first ? form.dialog : null }),
    ),
  });
};
