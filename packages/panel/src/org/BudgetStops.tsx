import { Bytes } from "@alloco/contract/pure";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { type Capability, CHECKING } from "../api/capabilities.ts";
import { stopUnit } from "../api/catalog.ts";
import { api, isApprovalPending, send, useOneAtATime, type Schemas } from "../api/client.ts";
import { roots } from "../api/keys.ts";
import { problemText } from "../api/problem.ts";
import type { Based } from "../api/seen.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Checkbox } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { headroomWords, isOver, type Holder, type Shortfall } from "./budgetStop.ts";
import { amountWithUnit } from "./usage.ts";

export type StopOutcome =
  | { readonly kind: "stopped" }
  | { readonly kind: "approval" }
  | { readonly kind: "failed"; readonly message: string };

const stopOne = async (id: string): Promise<readonly [string, StopOutcome]> => {
  try {
    const answer = await stopUnit(id);
    return [id, isApprovalPending(answer) ? { kind: "approval" } : { kind: "stopped" }];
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
      const answer = await send(
        api.PUT("/v1/orgs/{orgId}/budget", {
          params: { path: { orgId: org } },
          body: input.budget,
        }),
      );
      if (isApprovalPending(answer)) {
        toast("info", "Approval requested", "No changes will run until the token owner approves.");
      } else {
        toast("success", "Budget saved");
      }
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

const OUTCOME_WORDS: Readonly<Record<Exclude<StopOutcome["kind"], "failed">, string>> = {
  stopped: "Stopped",
  approval: "Waiting for approval",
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
      {outcome.kind === "failed"
        ? `Failed to stop: ${outcome.message}`
        : OUTCOME_WORDS[outcome.kind]}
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

export function OverLimitPanel({
  holders,
  gates,
  picked,
  shortfall,
  outcomes,
  onPick,
  onSuggest,
}: {
  readonly holders: ReadonlyArray<Holder>;
  readonly gates: ReadonlyArray<Capability>;
  readonly picked: ReadonlyArray<string>;
  readonly shortfall: Shortfall;
  readonly outcomes: ReadonlyMap<string, StopOutcome>;
  readonly onPick: (id: string) => void;
  readonly onSuggest: () => void;
}) {
  const over = isOver(shortfall);
  return (
    <section
      aria-label="Over new budget limit"
      className="flex flex-col gap-3 rounded-md border border-warning/40 bg-warning/5 p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 className="flex items-center gap-1.5 text-sm font-medium">
            <Icon name="alert" className="text-warning-foreground" />
            Usage exceeds new budget
          </h3>
          <p className="text-xs text-muted-foreground">
            Running servers keep their current budget holds until stopped. If you save without
            stopping servers, no new servers can start until usage fits within the budget.
          </p>
        </div>
        <Button size="xs" variant="ghost" onClick={onSuggest}>
          Auto-select fewest
        </Button>
      </div>
      {holders.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No running servers can be stopped to free resources. Active operations hold the remaining
          budget.
        </p>
      ) : (
        <ul
          aria-label="Running servers"
          className="divide-y divide-border/60 rounded-md border border-border/60 bg-background"
        >
          {holders.map((holder, index) => (
            <HolderRow
              key={holder.id}
              holder={holder}
              gate={gates[index] ?? CHECKING}
              picked={picked.includes(holder.id)}
              outcome={outcomes.get(holder.id)}
              onPick={() => onPick(holder.id)}
            />
          ))}
        </ul>
      )}
      <p
        role="status"
        className={cn(
          "text-sm font-medium tabular-nums",
          over ? "text-warning-foreground" : "text-success-foreground",
        )}
      >
        {headroomWords(shortfall)}
      </p>
    </section>
  );
}
