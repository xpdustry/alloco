import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { PROCESS_STOPS, processesProblem } from "../projects/limits.ts";
import { cn } from "../ui/cn.ts";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { CPU_STOPS, MEMORY_STOPS, stopsAround } from "../ui/sliderStops.ts";
import { ceilingIn, freeIn, type LimitsDraft } from "./budget.ts";

type Usage = Pick<Schemas["OrganisationUsage"], "budget" | "free">;

export interface ServerLimitsDraft extends LimitsDraft {
  readonly processes: string;
}

export function LimitSliders({
  usage,
  own,
  draft,
  onChange,
  memoryError,
  className,
}: {
  readonly usage: Usage | undefined;
  readonly own?: { readonly cpuMillis: number; readonly memoryMiB: number } | undefined;
  readonly draft: ServerLimitsDraft;
  readonly onChange: (draft: ServerLimitsDraft) => void;
  /** What keeps the memory picked from fitting the rest of the server, shown under its slider. */
  readonly memoryError?: string | null | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <div className={cn("flex flex-col gap-5", className)}>
      <ResourceSlider
        label="CPU"
        unit="cores"
        stops={stopsAround(CPU_STOPS, ceilingIn(usage, "cpuMillis"), draft.cores)}
        available={freeIn(usage, "cpuMillis", own?.cpuMillis)}
        value={draft.cores}
        onChange={(cores) => onChange({ ...draft, cores })}
      />
      <ResourceSlider
        label="Memory"
        unit="GiB"
        stops={stopsAround(MEMORY_STOPS, ceilingIn(usage, "memoryMiB"), draft.memoryGiB)}
        available={freeIn(usage, "memoryMiB", own === undefined ? 0 : own.memoryMiB * Bytes.MiB)}
        value={draft.memoryGiB}
        error={memoryError}
        onChange={(memoryGiB) => onChange({ ...draft, memoryGiB })}
      />
      <ResourceSlider
        label="Processes"
        unit="procs"
        stops={PROCESS_STOPS}
        available={null}
        value={draft.processes}
        error={draft.processes === "" ? null : processesProblem(draft.processes)}
        hint="Includes threads"
        onChange={(processes) => onChange({ ...draft, processes })}
      />
    </div>
  );
}
