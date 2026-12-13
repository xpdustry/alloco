import { Cpu, HardDrive, MemoryStick } from "lucide-react";

import type { RecipeProfile } from "../projects/recipeFacts.ts";
import { cn } from "../ui/cn.ts";
import { resourcesOf } from "./catalogue.ts";

export function RecipeResources({
  profile,
  className,
}: {
  readonly profile: RecipeProfile;
  readonly className?: string;
}) {
  const defaults = resourcesOf(profile);
  return (
    <span
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 font-sans text-xs whitespace-nowrap text-muted-foreground tabular-nums",
        className,
      )}
    >
      <span className="inline-flex items-center gap-1.5">
        <Cpu className="size-3.5" />
        {defaults.cpu}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <MemoryStick className="size-3.5" />
        <span className="sr-only">Memory </span>
        {defaults.memory}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <HardDrive className="size-3.5" />
        <span className="sr-only">Disk </span>
        {defaults.disk}
      </span>
    </span>
  );
}
