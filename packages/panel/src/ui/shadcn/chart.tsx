"use client";

/** Recharts 3 chart wrapper. Sets --color-<key> via inline style attributes (allowed by style-src-attr) because CSP style-src 'self' blocks ReUI's injected <style> tag. */
import * as React from "react";
import * as RechartsPrimitive from "recharts";
import type { TooltipPayloadEntry } from "recharts";

import { cn } from "../cn.ts";

const INITIAL_DIMENSION = { width: 320, height: 200 } as const;

export type ChartConfig = Record<string, { label: React.ReactNode; color: string }>;

type CustomProperties = React.CSSProperties & Record<`--${string}`, string>;

const ChartContext = React.createContext<ChartConfig | null>(null);

const useChart = () => {
  const config = React.useContext(ChartContext);
  if (!config) {
    throw new Error("useChart must be used within a <ChartContainer />");
  }
  return config;
};

function ChartContainer({
  className,
  style,
  children,
  config,
  initialDimension = INITIAL_DIMENSION,
  ...props
}: React.ComponentProps<"div"> & {
  config: ChartConfig;
  children: React.ComponentProps<typeof RechartsPrimitive.ResponsiveContainer>["children"];
  initialDimension?: { width: number; height: number };
}) {
  const colors: CustomProperties = Object.fromEntries(
    Object.entries(config).map(([key, item]) => [`--color-${key}`, item.color]),
  );
  return (
    <ChartContext.Provider value={config}>
      <div
        data-slot="chart"
        className={cn(
          "flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border [&_.recharts-curve.recharts-tooltip-cursor]:stroke-muted-foreground/60 [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-hidden [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-surface]:outline-hidden",
          className,
        )}
        style={{ ...colors, ...style }}
        {...props}
      >
        <RechartsPrimitive.ResponsiveContainer initialDimension={initialDimension}>
          {children}
        </RechartsPrimitive.ResponsiveContainer>
      </div>
    </ChartContext.Provider>
  );
}

const ChartTooltip = RechartsPrimitive.Tooltip;

const keyOf = (item: TooltipPayloadEntry) =>
  typeof item.dataKey === "string" ? item.dataKey : String(item.name ?? "value");

function ChartTooltipContent({
  active,
  payload,
  label,
  labelFormatter,
  valueFormatter,
  empty = "No data",
  className,
}: {
  active?: boolean | undefined;
  payload?: ReadonlyArray<TooltipPayloadEntry> | undefined;
  label?: string | number | undefined;
  labelFormatter?: (label: string | number | undefined) => React.ReactNode;
  valueFormatter?: (value: number, key: string) => React.ReactNode;
  empty?: React.ReactNode;
  className?: string;
}) {
  const config = useChart();
  if (!active || !payload?.length) return null;
  const items = payload.filter((item) => item.type !== "none");
  const anything = items.some((item) => typeof item.value === "number");
  return (
    <div
      className={cn(
        "grid min-w-36 items-start gap-1.5 rounded-lg border border-border/80 bg-popover px-2.5 py-1.5 text-xs text-popover-foreground tabular-nums shadow-xl",
        className,
      )}
    >
      {labelFormatter === undefined && label === undefined ? null : (
        <div className="font-medium">{labelFormatter ? labelFormatter(label) : label}</div>
      )}
      {anything ? (
        <div className="grid gap-1.5">
          {items.map((item) => {
            const key = keyOf(item);
            const style: CustomProperties = { "--color-bg": `var(--color-${key})` };
            return (
              <div key={key} className="flex w-full items-center gap-2">
                <div className="size-2.5 shrink-0 rounded-[2px] bg-(--color-bg)" style={style} />
                <div className="flex flex-1 items-center justify-between gap-4 leading-none">
                  <span className="text-muted-foreground">{config[key]?.label ?? item.name}</span>
                  {typeof item.value === "number" ? (
                    <span className="font-mono font-medium text-foreground">
                      {valueFormatter ? valueFormatter(item.value, key) : item.value}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">{empty}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="text-muted-foreground">{empty}</div>
      )}
    </div>
  );
}

export { ChartContainer, ChartTooltip, ChartTooltipContent };
