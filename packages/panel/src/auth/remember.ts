import type { Html } from "effect/ui/html";

import { KeepChoice } from "../browser/localChoices.ts";
import { LabelledCheckbox } from "../ui/FormRows.ts";

const KEY = "alloco_remember_me";

/** The choice kept on this device. A browser that refuses storage starts unticked. */
export const keptRemember = () => {
  try {
    return globalThis.localStorage.getItem(KEY) !== "off";
  } catch {
    return false;
  }
};

export const keepRemember = (remember: boolean) =>
  KeepChoice.make({ key: KEY, value: remember ? "on" : "off" });

export const RememberMe = <M>(
  h: Html.H<M>,
  options: {
    readonly checked: boolean;
    readonly disabled: boolean;
    readonly onToggle: (remember: boolean) => M;
  },
) =>
  h.div
    .key("remember")
    .class("-my-1 flex flex-wrap items-center justify-between gap-x-4 pointer-coarse:-my-2")
    .children(
      LabelledCheckbox(h, { ...options, key: "remember", label: "Remember me" }),
      h.span
        .class("text-xs text-muted-foreground")
        .attr("role", "status")
        .children(options.checked ? "Signed in for 30 days" : "Signed out within 12 hours"),
    );
