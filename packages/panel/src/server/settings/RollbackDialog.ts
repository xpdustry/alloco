import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { makeFormDialog } from "../../ui/makeFormDialog.ts";
import { SelectField } from "../../ui/SelectField.ts";
import { savedWords, saveUnit } from "./unitEditDialogs.ts";

const OFF = "off";
const MINUTES = [1, 2, 5, 10, 15];

const lasts = (seconds: number) =>
  seconds % 60 === 0
    ? `${seconds / 60} ${seconds === 60 ? "minute" : "minutes"}`
    : `${seconds} seconds`;

export const rollbackWords = (rollback: Catalog.UnitRollback | null) =>
  rollback === null
    ? "Off"
    : rollback.watchSeconds === 0
      ? "Watches until ready"
      : `Watches for ${lasts(rollback.watchSeconds)}`;

const valueOf = (rollback: Catalog.UnitRollback | null) =>
  rollback === null ? OFF : `${rollback.watchSeconds}`;

const optionsFor = (held: Catalog.UnitRollback | null) => {
  const seconds = new Set([
    ...MINUTES.map((minutes) => minutes * 60),
    ...(held === null ? [] : [held.watchSeconds]),
  ]);
  const watches = [...seconds].toSorted((a, b) => a - b);
  return [null, ...watches.map((watchSeconds) => ({ watchSeconds }))].map((rollback) => ({
    value: valueOf(rollback),
    label: rollbackWords(rollback),
  }));
};

export const { definition: RollbackDialog } = makeFormDialog({
  name: "RollbackDialog",
  subject: Schema.Struct({ unit: Catalog.Unit }),
  draft: Schema.Struct({ after: Schema.String }),
  title: "Edit automatic rollback",
  description:
    "If a new image crashes or is not ready in time, the previous one comes back. Volumes keep what the new one wrote, so the previous one must be able to read it.",
  submitLabel: "Save",
  words: { after: "automatic rollback" },
  nameOf: ({ unit }) => unit.name,
  seed: ({ unit }) => ({ after: valueOf(unit.config?.rollback ?? null) }),
  submit: ({ after }, { unit }, step) =>
    saveUnit(unit, { rollback: after === OFF ? null : { watchSeconds: Number(after) } }, step),
  done: (_, { unit }, step) => savedWords(unit, step),
  body: (h, { draft, subject: { unit }, disabled, patch }) => [
    SelectField(h, {
      key: "after",
      props: {
        label: "Automatic rollback",
        labelLook: "plain",
        hint: "Each deploy first backs up the volumes this server writes to. The last 3 are kept.",
        value: draft.after,
        options: optionsFor(unit.config?.rollback ?? null),
        disabled,
      },
      onEmit: { Picked: ({ value }) => patch({ after: value }) },
    }),
  ],
});
