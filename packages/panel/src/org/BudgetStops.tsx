import { Bytes } from "@alloco/contract/pure";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { type Capability, CHECKING } from "../api/capabilities.ts";
import { stopUnit } from "../api/catalog.ts";
import { api, send, useOneAtATime, type Schemas } from "../api/client.ts";
import { roots } from "../api/keys.ts";
import { problemText } from "../api/problem.ts";
import type { Based } from "../api/seen.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Checkbox } from "../ui/Field.tsx";
import { followGrowth } from "../ui/followGrowth.ts";
import { Icon } from "../ui/Icons.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { headroomWords, isOver, type Holder, type Shortfall } from "./budgetStop.ts";
import { amountWithUnit } from "./usage.ts";

export type StopOutcome =
  | { readonly kind: "stopped" }
  | { readonly kind: "failed"; readonly message: string };

const stopOne = async (id: string): Promise<readonly [string, StopOutcome]> => {
  try {
    await stopUnit(id);
    return [id, { kind: "stopped" }];
  } catch (error) {
    return [id, { kind: "failed", message: problemText(error) }];
  }
};

interface StopAndSave {
  readonly outcomes: ReadonlyMap<string, StopOutcome>;
  readonly saved: boolean;
}

/** Stops all selected servers in parallel and saves the budget only if every stop succeeds, as one mutation so closing the dialog midway never leaves stopped servers behind an unsaved budget. */
export const useStopAndSave = (org: string) => {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (input: {
      readonly stop: ReadonlyArray<string>;
      readonly budget: Based<Schemas["BudgetUpdate"]>;
    }): Promise<StopAndSave> => {
      const outcomes = new Map(await Promise.all(input.stop.map(stopOne)));
      if ([...outcomes.values()].some((outcome) => outcome.kind !== "stopped")) {
        return { outcomes, saved: false };
      }
      await send(
        api.PUT("/v1/orgs/{orgId}/budget", {
          params: { path: { orgId: org } },
          body: input.budget,
        }),
      );
      toast("success", "Budget saved");
      return { outcomes, saved: true };
    },
    meta: { inline: true },
    onSettled: () =>
      Promise.all(
        [roots.orgUsage, roots.unitLists, roots.units, roots.orgs].map((queryKey) =>
          client.invalidateQueries({ queryKey }),
        ),
      ),
  });
  return useOneAtATime(mutation);
};

function Outcome({ outcome }: { readonly outcome: StopOutcome | undefined }) {
  if (outcome === undefined) return null;
  return (
    <span
      className={cn(
        "text-xs",
        outcome.kind === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
      )}
    >
      {outcome.kind === "failed" ? `Failed to stop: ${outcome.message}` : "Stopped"}
    </span>
  );
}

function HolderRow({
  holder,
  gate,
  picked,
  outcome,
  onPick,
}: {
  readonly holder: Holder;
  readonly gate: Capability;
  readonly picked: boolean;
  readonly outcome: StopOutcome | undefined;
  readonly onPick: () => void;
}) {
  return (
    <li className="flex flex-col gap-1 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <Tooltip content={gate.allowed ? null : gate.reason}>
          <Checkbox
            label={
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="truncate font-medium">{holder.name}</span>
                <span className="truncate text-xs text-muted-foreground">{holder.project}</span>
              </span>
            }
            checked={picked}
            disabled={!gate.allowed}
            onCheckedChange={onPick}
          />
        </Tooltip>
        <Outcome outcome={outcome} />
      </div>
      <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
        {amountWithUnit("cpu", holder.cpuMillis / 1000)},{" "}
        {amountWithUnit("memory", holder.memoryMiB * Bytes.MiB)}
      </span>
    </li>
  );
}

/** The picked servers that would not stop, which the list puts first. */
const failedOf = ({
  holders,
  picked,
  outcomes,
}: Pick<BudgetFitProps, "holders" | "picked" | "outcomes">) =>
  holders.filter(({ id }) => picked.includes(id) && outcomes.get(id)?.kind === "failed");

const adviceOf = (
  shortfall: Shortfall,
  picked: number,
  stoppable: boolean,
  failed: ReadonlyArray<Holder>,
) => {
  const [one] = failed;
  if (one !== undefined)
    return failed.length === 1
      ? `${one.name} did not stop, so the budget is not saved.`
      : `${failed.length} servers did not stop, so the budget is not saved.`;
  if (!isOver(shortfall))
    return picked === 0 ? "Running servers fit this budget." : "Fits once the picked servers stop.";
  return stoppable
    ? "No server can start until usage fits. Pick servers to stop."
    : "No server can start until usage fits. Active operations hold the rest.";
};

interface BudgetFitProps {
  /** Before anything stops. */
  readonly over: boolean;
  readonly holders: ReadonlyArray<Holder>;
  readonly gates: ReadonlyArray<Capability>;
  readonly picked: ReadonlyArray<string>;
  /** `null` until the usage and the budget can both be read. */
  readonly shortfall: Shortfall | null;
  readonly outcomes: ReadonlyMap<string, StopOutcome>;
  readonly onPick: (id: string) => void;
  readonly onSuggest: () => void;
}

function FitLine({
  short,
  words,
  advice,
  open,
  foldable,
}: {
  readonly short: boolean;
  readonly words: string;
  readonly advice: string | null;
  readonly open: boolean;
  readonly foldable: boolean;
}) {
  return (
    <Disclosure.Trigger
      disabled={!foldable}
      className="flex w-full items-start gap-2 rounded-md p-3 text-left focus-ring-inset"
    >
      <Icon
        name={short ? "alert" : "check"}
        className={cn(
          "mt-0.5",
          short ? "text-warning-foreground" : "text-muted-foreground",
          words === "" && "invisible",
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="block min-h-5 text-sm leading-5 font-medium tabular-nums">{words}</span>
        <span className="block min-h-4 text-xs leading-4 text-muted-foreground phone:min-h-8">
          {advice}
        </span>
      </span>
      <Icon
        name="chevronDown"
        className={cn(
          "mt-0.5 text-muted-foreground motion-safe:transition-transform motion-safe:duration-200",
          open && "rotate-180",
          !foldable && "invisible",
        )}
      />
    </Disclosure.Trigger>
  );
}

type StopListProps = Pick<
  BudgetFitProps,
  "over" | "holders" | "gates" | "picked" | "outcomes" | "onPick" | "onSuggest"
>;

function StopList({ over, holders, gates, picked, outcomes, onPick, onSuggest }: StopListProps) {
  const failed = failedOf({ holders, picked, outcomes });
  const rows = holders.map((holder, index) => ({ holder, gate: gates[index] ?? CHECKING }));
  return (
    <div className={cn("flex flex-col gap-2", !over && "opacity-50")} inert={!over}>
      <Button size="xs" variant="ghost" className="self-end" onClick={onSuggest}>
        Pick the fewest
      </Button>
      <ScrollArea
        className="rounded-md border border-border/60 bg-background"
        viewportClassName="max-h-60"
      >
        <ul aria-label="Running servers" className="divide-y divide-border/60">
          {[
            ...rows.filter(({ holder }) => failed.includes(holder)),
            ...rows.filter(({ holder }) => !failed.includes(holder)),
          ].map(({ holder, gate }) => (
            <HolderRow
              key={holder.id}
              holder={holder}
              gate={gate}
              picked={picked.includes(holder.id)}
              outcome={outcomes.get(holder.id)}
              onPick={() => onPick(holder.id)}
            />
          ))}
        </ul>
      </ScrollArea>
    </div>
  );
}

/**
 * Whether what runs fits the budget being set, on lines that are always there: crossing the limit
 * changes the words, never the height, so a slider stays under the hand that drags it.
 */
export function BudgetFit({ shortfall, ...list }: BudgetFitProps) {
  const { over, holders, picked, outcomes } = list;
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // What failed to stop says so on its row.
  const [seen, setSeen] = useState(outcomes);
  if (seen !== outcomes) {
    setSeen(outcomes);
    if ([...outcomes.values()].some((outcome) => outcome.kind === "failed")) setOpen(true);
  }
  const short = shortfall !== null && isOver(shortfall);
  const words = shortfall === null ? "" : headroomWords(shortfall);
  const failed = over ? failedOf(list) : [];
  const advice =
    shortfall === null
      ? null
      : adviceOf(shortfall, over ? picked.length : 0, holders.length > 0, failed);
  // It stays as it was left while a slider crosses the limit.
  const foldable = open || (over && holders.length > 0);
  return (
    <Disclosure.Root
      ref={box}
      role="group"
      aria-label="Usage against the new budget"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && box.current !== null) followGrowth(box.current);
      }}
      className={cn(
        "rounded-md border motion-safe:transition-colors",
        short ? "border-warning-border bg-warning-surface" : "border-border bg-muted/40",
      )}
    >
      <p role="status" className="sr-only">
        {failed.length === 0 ? words : advice}
      </p>
      <FitLine
        short={short || failed.length > 0}
        words={words}
        advice={advice}
        open={open}
        foldable={foldable}
      />
      <Disclosure.Panel className="px-3 pb-3">
        <StopList {...list} />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}
