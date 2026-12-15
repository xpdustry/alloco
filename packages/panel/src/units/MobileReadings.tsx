import { cn } from "../ui/cn.ts";
import { usageValueTone } from "../ui/Usage.tsx";

/** Shares of each limit. Missing samples and inactive servers are distinct from zero usage. */
export interface Load {
  readonly cpu: number | undefined;
  readonly memory: number | undefined;
  readonly active: boolean;
}

export function MobileReadings({ cpu, memory, active }: Load) {
  return (
    <span
      data-slot="mobile-readings"
      className="grid w-25 flex-none grid-cols-2 text-right text-xs font-semibold tabular-nums max-[23rem]:w-20"
    >
      <Reading label="CPU" part={cpu} active={active} />
      <Reading label="RAM" part={memory} active={active} />
    </span>
  );
}

function Reading({
  label,
  part,
  active,
}: {
  readonly label: "CPU" | "RAM";
  readonly part: number | undefined;
  readonly active: boolean;
}) {
  const tone = active && part !== undefined ? usageValueTone(part) : undefined;
  return (
    <span>
      <small className="block text-2xs font-normal tracking-wide text-muted-foreground">
        {label}
      </small>{" "}
      {!active ? (
        <span className="text-muted-foreground">Off</span>
      ) : part === undefined ? (
        <span className="text-muted-foreground">
          <span aria-hidden>–</span>
          <span className="sr-only">No reading yet</span>
        </span>
      ) : (
        <span className={cn(tone, tone && "font-bold")}>{Math.round(part * 100)}%</span>
      )}
    </span>
  );
}
