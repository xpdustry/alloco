import type { Runtime } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { ChoiceField } from "./ChoiceField.ts";
import { placeChoices, type Places } from "./placeChoices.ts";

export const PlaceField = <M>(
  h: Html.H<M>,
  options: {
    readonly places: Places;
    readonly within: Runtime.Place | null;
    readonly place: Runtime.Place | null;
    readonly onPick: (place: Runtime.Place | null) => M;
  },
) => {
  const choices = placeChoices(options.places, options.within);
  return choices.length === 0
    ? null
    : ChoiceField<M, Runtime.Place | "">(h, {
        key: "place",
        label: "Where",
        className: "sm:w-64",
        value: options.place ?? "",
        choices: [{ value: "", label: "Everywhere" }, ...choices],
        onPick: (value) => options.onPick(value === "" ? null : value),
      });
};
