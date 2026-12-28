import { Permissions } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { makeUnitDialog } from "./makeUnitDialog.ts";
import type { FormField } from "./unitFormSpec.ts";
import {
  accessProblem,
  definitionOf,
  editedVariable,
  isGenerated,
  keyProblem,
  kindOf,
  mayChooseKind,
  recipeValueField,
  renamed,
  startsAsSecret,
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

const valueFields = (
  draft: VariableDraft,
  subject: Subject,
  isSecret: boolean,
): ReadonlyArray<FormField<VariableDraft>> => {
  const generated = isGenerated(draft, subject);
  const typed = recipeValueField({
    key: "value",
    label: editedVariable(subject)?.kind === "secret" ? "New secret value" : "Value",
    definition: definitionOf(subject, draft.key),
    isSecret,
    value: draft.value,
    error:
      (Redacted.value(draft.value) === "" ? null : valueProblem(draft, subject)) ??
      accessProblem(draft, subject),
    set: (value) => ({
      ...draft,
      value,
      secret: startsAsSecret(subject) && Redacted.value(value) === "" ? null : isSecret,
    }),
  });
  if (!isSecret) return [typed];
  const choice: FormField<VariableDraft> = {
    kind: "check",
    key: "generate",
    label: "Generate a random value",
    checked: generated,
    set: (generate) => ({
      key: draft.key,
      secret: startsAsSecret(subject) && !generate ? null : true,
      value: Redacted.make(""),
      ...(generate ? { generate } : {}),
    }),
  };
  if (!generated) return [typed, choice];
  const problem = accessProblem(draft, subject);
  return problem === null
    ? [choice]
    : [choice, { kind: "aside", key: "access", tone: "warning", words: problem }];
};

export const fieldsOf = (
  draft: VariableDraft,
  subject: Subject,
): ReadonlyArray<FormField<VariableDraft>> => {
  const isSecret = kindOf(draft, subject) === "secret";
  const { action, fixed, writes } = subject;
  return [
    ...(fixed.includes(draft.key)
      ? ([
          {
            kind: "note",
            key: "fixed",
            tone: "warning",
            title: `The recipe fixes ${draft.key}`,
            detail: `This server runs the recipe's own value of ${draft.key}. This variable has no effect on this recipe revision.`,
          },
        ] satisfies ReadonlyArray<FormField<VariableDraft>>)
      : []),
    ...(action === "add"
      ? ([
          {
            kind: "text",
            key: "name",
            label: "Name",
            mono: true,
            placeholder: "DATABASE_URL",
            value: draft.key,
            error: draft.key === "" ? null : keyProblem(draft, subject),
            set: (typed) => renamed(draft, typed, subject),
          },
        ] satisfies ReadonlyArray<FormField<VariableDraft>>)
      : []),
    ...valueFields(draft, subject, isSecret),
    ...(mayChooseKind(draft, subject)
      ? ([
          {
            kind: "check",
            key: "secret",
            label: "Secret",
            aside: "Activity records who reveals it.",
            ...(writes[isSecret ? "value" : "secret"]
              ? {}
              : {
                  hint: `A ${isSecret ? "plain" : "secret"} variable takes “${TAKES[isSecret ? "value" : "secret"]}”, which you do not have here.`,
                }),
            checked: isSecret,
            disabled: !writes[isSecret ? "value" : "secret"],
            set: (secret) => ({
              key: draft.key,
              secret:
                secret && startsAsSecret(subject) && Redacted.value(draft.value) === ""
                  ? null
                  : secret,
              value: draft.value,
            }),
          },
        ] satisfies ReadonlyArray<FormField<VariableDraft>>)
      : []),
  ];
};

export const { definition: VariableDialog, Message: VariableDialogMessage } = makeUnitDialog({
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
  draftOf: variableDraftOf,
  moved: movedNotice,
  freshen: ({ action, key }, latest) => (action === "edit" ? { ...latest, action, key } : latest),
  startsReady: ({ action }) => action === "override",
  fields: fieldsOf,
  problemIn: (draft, subject) =>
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
});
