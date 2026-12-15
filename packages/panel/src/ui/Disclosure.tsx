import { Collapsible } from "@base-ui/react/collapsible";
import type { ComponentProps } from "react";

/** Keep padding and vertical gaps inside the measured panel so they collapse with it. */
function Panel(props: ComponentProps<typeof Collapsible.Panel>) {
  return <Collapsible.Panel {...props} data-slot="disclosure-panel" />;
}

export const Disclosure = { Root: Collapsible.Root, Trigger: Collapsible.Trigger, Panel };
