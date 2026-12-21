import { Collapsible } from "@base-ui/react/collapsible";
import type { ComponentProps } from "react";

import { cn } from "./cn.ts";
import { unfoldArrivals } from "./unfold.ts";

/** All the room a fold takes folds with it: `className` dresses the content, inside what is cut. */
function Panel({ className, children, ...props }: ComponentProps<typeof Collapsible.Panel>) {
  return (
    <Collapsible.Panel {...props} data-slot="disclosure-panel">
      <div>
        <div ref={unfoldArrivals} data-slot="fold" className={cn("flow-root", className)}>
          {children}
        </div>
      </div>
    </Collapsible.Panel>
  );
}

export const Disclosure = { Root: Collapsible.Root, Trigger: Collapsible.Trigger, Panel };
