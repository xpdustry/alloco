import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "../cn.ts";

/** Paints 20px tall, or 28px under a finger, and takes a 44px press on any touchscreen. */
function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "group/switch touch-target relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent bg-foreground/20 p-0.5 focus-ring transition-colors pointer-coarse:h-7 pointer-coarse:w-12 data-checked:bg-brand data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="group-data-checked/switch:bg-brand-foreground block aspect-square h-full rounded-full bg-foreground shadow-sm transition-transform group-data-checked/switch:translate-x-4 motion-reduce:transition-none pointer-coarse:group-data-checked/switch:translate-x-5"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
