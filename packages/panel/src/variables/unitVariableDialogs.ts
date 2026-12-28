import { Permissions } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";

import { UnitCheckbox, UnitTextField } from "../server/settings/unitFormFields.ts";
import { Callout, InlineCallout } from "../ui/Callout.ts";
import { Glide } from "../ui/Glide.ts";
import { type FormDialogContext, makeFormDialog } from "../ui/makeFormDialog.ts";
import {
  accessProblem,
  definitionOf,
  editedVariable,
  isGenerated,
  keyProblem,
  kindOf,
  mayChooseKind,
  RecipeValueField,
  renamed,
  setVariableGenerate,
  setVariableSecret,
  setVariableValue,
  valueProblem,
  VariableDraft,
  variableDraftOf,
  VariableSubject,
} from "./unitVariableDraft.ts";
import { EditVariable, VariableOwner } from "./unitVariablesApi.ts";

const Subject = Schema.Struct({ owner: VariableOwner, ...VariableSubject.fields });
type Subject = typeof Subject.Type;

const titleOf = (subject: Subject) => {
  if (subject.action === "add") return "Add variable";
  if (subject.action === "override") return `Override ${subject.key}`;
  return `${editedVariable(subject)?.kind === "secret" ? "Replace" : "Edit"} ${subject.key}`;
};

const TAKES = {
  value: Permissions.permissionOf("settings.write").label,
  secret: Permissions.permissionOf("secrets.manage").label,
};

const overrides = ({ key }: VariableDraft, { action, inherited }: Subject) =>
  action === "override" || (action === "add" && inherited.some((variable) => variable.key === key));

const movedNotice = (latest: Subject, base: Subject) => {
  const now = editedVariable(latest);
  if (now?.revision === editedVariable(base)?.revision) return null;
  if (now === null)
    return {
      title: `${latest.key} was removed`,
      detail: "Save to create it again with your value.",
    };
  const shown =
    now.kind === "secret" ? "The current value is secret." : `Current value: ${now.value ?? ""}.`;
  return { title: `${latest.key} changed`, detail: `${shown} Save to replace it with your value.` };
};

const FixedNotice = <M>(h: Html.H<M>, key: string) =>
  h.div.key("fixed").children(
    Callout(h, {
      tone: "warning",
      title: `The recipe fixes ${key}`,
      children: [
        h.p(
          `This server runs the recipe's own value of ${key}. This variable has no effect on this recipe revision.`,
        ),
      ],
    }),
  );

const ValueInput = <M>(
  h: Html.H<M>,
  ctx: FormDialogContext<M, Subject, VariableDraft>,
  isSecret: boolean,
  accessError: string | null,
) => {
  const { draft, subject, disabled, dialog, edit } = ctx;
  const error =
    (Redacted.value(draft.value) === "" ? null : valueProblem(draft, subject)) ?? accessError;
  return RecipeValueField(h, {
    key: "value",
    label: editedVariable(subject)?.kind === "secret" ? "New secret value" : "Value",
    definition: definitionOf(subject, draft.key),
    isSecret,
    value: draft.value,
    error,
    disabled,
    focus: subject.action === "add" ? null : dialog,
    onUpdate: (value) => edit(setVariableValue(draft, subject, value)),
  });
};

const SecretKindToggle = <M>(
  h: Html.H<M>,
  ctx: FormDialogContext<M, Subject, VariableDraft>,
  isSecret: boolean,
) => {
  const { draft, subject, disabled, edit } = ctx;
  const targetKind = isSecret ? "value" : "secret";
  const allowed = subject.writes[targetKind];
  return UnitCheckbox(h, {
    key: "secret",
    label: "Secret",
    aside: "Activity records who reveals it.",
    ...(allowed
      ? {}
      : {
          hint: `A ${isSecret ? "plain" : "secret"} variable takes “${TAKES[targetKind]}”, which you do not have here.`,
        }),
    checked: isSecret,
    disabled: disabled || !allowed,
    onToggle: (secret) => edit(setVariableSecret(draft, subject, secret)),
  });
};

export const { definition: VariableDialog, Message: VariableDialogMessage } = makeFormDialog({
  name: "VariableDialog",
  subject: Subject,
  draft: VariableDraft,
  title: titleOf,
  description: ({ action, owner }) => {
    if (action === "override") return "Applies only to this server on its next start.";
    return owner.kind === "project"
      ? "Servers use this value on their next start unless they override it."
      : "Takes effect the next time this server starts.";
  },
  submitLabel: (draft, subject) => {
    if (subject.action === "edit") return "Save";
    return overrides(draft, subject) ? "Override" : "Add";
  },
  words: { key: "name", secret: "secret setting", value: "value", generate: "value" },
  nameOf: ({ key }) => (key === "" ? "The variable" : key),
  seed: variableDraftOf,
  moved: movedNotice,
  freshen: ({ action, key }, latest) => (action === "edit" ? { ...latest, action, key } : latest),
  startsReady: ({ action }) => action === "override",
  blockedBy: (draft, subject) =>
    keyProblem(draft, subject) ?? valueProblem(draft, subject) ?? accessProblem(draft, subject),
  submit: (draft, subject) =>
    EditVariable.make({
      owner: subject.owner,
      change: {
        key: draft.key,
        revision: editedVariable(subject)?.revision ?? null,
        ...(isGenerated(draft, subject)
          ? { op: "generate" }
          : { op: "set", kind: kindOf(draft, subject), value: draft.value }),
      },
    }),
  done: ({ key }) => `${key} saved`,
  body: (h, ctx) => {
    const { draft, subject, disabled, dialog, edit } = ctx;
    const isSecret = kindOf(draft, subject) === "secret";
    const generated = isGenerated(draft, subject);
    const accessError = accessProblem(draft, subject);
    return [
      Glide(h, {
        content: h.div.class("grid gap-4"),
        children: [
          subject.fixed.includes(draft.key) ? FixedNotice(h, draft.key) : null,
          subject.action === "add"
            ? UnitTextField(h, {
                key: "name",
                label: "Name",
                mono: true,
                placeholder: "DATABASE_URL",
                value: draft.key,
                error: draft.key === "" ? null : keyProblem(draft, subject),
                disabled,
                decorate: (input) => dialog.initialFocus(input),
                onUpdate: (typed) => edit(renamed(draft, typed, subject)),
              })
            : null,
          !isSecret || !generated ? ValueInput(h, ctx, isSecret, accessError) : null,
          isSecret
            ? UnitCheckbox(h, {
                key: "generate",
                label: "Generate a random value",
                checked: generated,
                disabled,
                onToggle: (generate) => edit(setVariableGenerate(draft, subject, generate)),
              })
            : null,
          isSecret && generated && accessError !== null
            ? h.div.key("access").children(InlineCallout(h, { tone: "warning", text: accessError }))
            : null,
          mayChooseKind(draft, subject) ? SecretKindToggle(h, ctx, isSecret) : null,
        ],
      }),
    ];
  },
});
