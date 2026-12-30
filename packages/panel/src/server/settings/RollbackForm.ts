import { Catalog } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { SwitchRow } from "../../ui/FormRows.ts";
import { SliderRow } from "../../ui/ResourceSlider.ts";
import { settingsForm, thenRefetched } from "../../ui/settingsForm.ts";
import { parseAmount, shownAmount } from "../../ui/sliderStops.ts";
import { SaveUnit, UnitRef } from "./unitSectionsApi.ts";

const MOST_MINUTES = 10;
const MINUTE_STOPS = [0, 1, 2, 3, 5, MOST_MINUTES];

const Draft = Schema.Struct({
  on: Schema.Boolean,
  minutes: Schema.String,
  backups: Schema.Boolean,
});
type Draft = typeof Draft.Type;

const Saved = Schema.Struct({
  ...UnitRef,
  revision: Catalog.Unit.fields.revision,
  rollback: Schema.NullOr(Catalog.UnitRollback),
});

const secondsOf = (minutes: string) => {
  const amount = parseAmount(minutes);
  return amount === null || amount > MOST_MINUTES ? null : Math.round(amount * 60);
};

const rollbackOf = ({ on, minutes, backups }: Draft): Catalog.UnitRollback | null =>
  on ? { watchSeconds: secondsOf(minutes) ?? 0, backups } : null;

const minutesProblem = ({ on, minutes }: Draft) =>
  on && secondsOf(minutes) === null ? `Enter 0 to ${MOST_MINUTES} minutes.` : null;

export const RollbackForm = settingsForm({
  name: "RollbackForm",
  what: "Automatic rollback",
  done: "Automatic rollback saved",
  saved: Saved,
  draft: Draft,
  seed: ({ rollback }) => ({
    on: rollback !== null,
    minutes: shownAmount((rollback?.watchSeconds ?? 120) / 60),
    backups: rollback?.backups ?? true,
  }),
  words: { on: "automatic rollback", minutes: "the watch time", backups: "the volume backups" },
  blockedBy: minutesProblem,
  changes: (draft, { rollback }) =>
    minutesProblem(draft) !== null || !Equal.equals(rollbackOf(draft), rollback),
  save: (base, draft) =>
    SaveUnit.make({
      ...Struct.omit(base, ["rollback"]),
      patch: { rollback: rollbackOf(draft) },
      step: "save",
    }).pipe(thenRefetched),
  rows: (h, { draft, disabled, edit }) => [
    SwitchRow(h, {
      key: "on",
      label: "Automatic rollback",
      description:
        "Puts the previous image back if a new one cannot start, crashes or is not ready in time.",
      checked: draft.on,
      disabled,
      onToggle: (on) => edit({ on }),
    }),
    ...(draft.on
      ? [
          SliderRow(h, {
            key: "minutes",
            label: "Watch time",
            unit: "min",
            stops: MINUTE_STOPS,
            value: draft.minutes,
            disabled,
            error: minutesProblem(draft),
            hint:
              secondsOf(draft.minutes) === 0
                ? "The deploy is done as soon as the new image is ready."
                : "How long the new image must run without a crash once it is ready.",
            onChange: (minutes) => edit({ minutes }),
          }),
          SwitchRow(h, {
            key: "backups",
            label: "Back up volumes first",
            description: draft.backups
              ? "Pauses the server briefly before each deploy. The last 3 backups are kept."
              : "A rollback never restores volumes. Without a backup, what a bad image breaks stays broken.",
            checked: draft.backups,
            disabled,
            onToggle: (backups) => edit({ backups }),
          }),
        ]
      : []),
  ],
});

const lasts = (seconds: number) =>
  seconds % 60 === 0
    ? `${seconds / 60} ${seconds === 60 ? "minute" : "minutes"}`
    : `${seconds} seconds`;

export const watchWords = ({ watchSeconds }: Catalog.UnitRollback) =>
  watchSeconds === 0 ? "Until ready" : lasts(watchSeconds);
