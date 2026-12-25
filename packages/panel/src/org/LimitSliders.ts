import { Bytes, type Runtime } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { ResourceSlider } from "../ui/ResourceSlider.ts";
import { CPU_STOPS, MEMORY_STOPS, PROCESS_STOPS, stopsAround } from "../ui/sliderStops.ts";
import { ceilingIn, freeIn } from "./resourceBudget.ts";

interface Limits {
  readonly cores: string;
  readonly memoryGiB: string;
  readonly processes: string;
}

export const MemorySlider = <M>(
  h: Html.H<M>,
  options: {
    readonly usage: Runtime.OrganisationUsage | null;
    readonly ownBytes?: number;
    readonly value: string;
    readonly error?: string | null;
    readonly disabled: boolean;
    readonly className?: string;
    readonly onChange: (memoryGiB: string) => M;
  },
) =>
  ResourceSlider(h, {
    key: "memory",
    label: "Memory",
    unit: "GiB",
    stops: stopsAround(MEMORY_STOPS, ceilingIn(options.usage, "memoryMiB"), options.value),
    available: freeIn(options.usage, "memoryMiB", options.ownBytes),
    value: options.value,
    error: options.error ?? undefined,
    disabled: options.disabled,
    className: options.className,
    onChange: options.onChange,
  });

export const LimitSliders = <M>(
  h: Html.H<M>,
  options: {
    readonly usage: Runtime.OrganisationUsage | null;
    /** What the server already holds of the budget. */
    readonly own?: { readonly cpuMillis: number; readonly memoryMiB: number } | undefined;
    readonly limits: Limits;
    readonly errors: { readonly [Field in keyof Limits]: string | null };
    readonly disabled: boolean;
    readonly onChange: (limits: Partial<Limits>) => M;
  },
) => {
  const { usage, own, limits, errors, disabled, onChange } = options;
  return h.div
    .key("limits")
    .class("flex flex-col gap-5")
    .children(
      ResourceSlider(h, {
        key: "cpu",
        label: "CPU",
        unit: "cores",
        stops: stopsAround(CPU_STOPS, ceilingIn(usage, "cpuMillis"), limits.cores),
        available: freeIn(usage, "cpuMillis", own?.cpuMillis),
        value: limits.cores,
        error: errors.cores ?? undefined,
        disabled,
        onChange: (cores) => onChange({ cores }),
      }),
      MemorySlider(h, {
        usage,
        ownBytes: (own?.memoryMiB ?? 0) * Bytes.MiB,
        value: limits.memoryGiB,
        error: errors.memoryGiB,
        disabled,
        onChange: (memoryGiB) => onChange({ memoryGiB }),
      }),
      ResourceSlider(h, {
        key: "processes",
        label: "Processes",
        unit: "procs",
        stops: PROCESS_STOPS,
        value: limits.processes,
        error: errors.processes,
        info: "Includes threads",
        disabled,
        onChange: (processes) => onChange({ processes }),
      }),
    );
};
