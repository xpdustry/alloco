import type { Html } from "effect/ui/html";

import { ALLOWED, type Gate } from "../account/shared/accessGates.ts";
import { GatedButton } from "./GatedButton.ts";

export const RemoveButton = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly gate?: Gate;
    readonly disabled?: boolean;
    readonly onPress: M;
  },
) =>
  GatedButton(h, {
    key: options.key,
    props: {
      label: options.label,
      icon: "trash",
      compact: true,
      quiet: true,
      variant: "ghost",
      size: "icon-sm",
      gate: options.gate ?? ALLOWED,
      disabled: options.disabled === true,
    },
    onEmit: { Pressed: () => options.onPress },
  });
