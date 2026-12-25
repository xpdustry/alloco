import type { Html } from "effect/ui/html";

import { SelectField } from "../ui/SelectField.ts";

export interface Choice<V extends string> {
  readonly value: V;
  readonly label: string;
}

export const ChoiceField = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly value: V;
    readonly choices: ReadonlyArray<Choice<V>>;
    readonly onPick: (value: V) => M;
    readonly labelShown?: boolean;
    readonly disabled?: boolean;
    readonly look?: "row";
    readonly className?: string;
  },
) =>
  SelectField(h, {
    key: options.key,
    props: {
      label: options.label,
      labelLook: options.labelShown === true ? "plain" : "hidden",
      disabled: options.disabled === true,
      ...(options.look === undefined ? {} : { look: options.look }),
      ...(options.className === undefined ? {} : { className: options.className }),
      value: options.value,
      options: options.choices.map(({ value, label }) => ({ value, label })),
    },
    onEmit: {
      Picked: ({ value: picked }) =>
        options.onPick(
          options.choices.find(({ value }) => value === picked)?.value ?? options.value,
        ),
    },
  });
