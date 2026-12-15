import { Loader2Icon } from "lucide-react";

import { cn } from "../cn.ts";

/** Shows only past a 120 ms grace, so fast fetches never blink; `immediate` spins at once for long waits. */
function Spinner({
  className,
  immediate = false,
  ...props
}: React.ComponentProps<"svg"> & { readonly immediate?: boolean }) {
  return (
    <Loader2Icon
      data-slot="spinner"
      role="status"
      aria-label="Loading"
      className={cn(
        "size-4",
        immediate
          ? "animate-spin motion-reduce:animate-none!"
          : "animate-grace-spin opacity-0 motion-reduce:animate-grace-in",
        className,
      )}
      {...props}
    />
  );
}

export { Spinner };
