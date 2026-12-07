import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { isApprovalPending, type Schemas } from "../api/client.ts";
import { operationLogQuery, operationQuery, useRecoverOperation } from "../api/operations.ts";
import { AnsiText } from "../console/ConsoleLine.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";

type Operation = Schemas["Operation"];

const OPERATION_STATES: Readonly<
  Record<Schemas["OperationState"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  running: { label: "Running", tone: "info" },
  needs_attention: { label: "Needs attention", tone: "warning" },
  done: { label: "Done", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

const STEP_TONES: Readonly<Record<Schemas["StepState"], DotTone>> = {
  waiting: "idle",
  running: "busy",
  needs_attention: "warn",
  done: "ok",
  failed: "danger",
  cancelled: "idle",
};

export function OperationBadge({ state }: { readonly state: Schemas["OperationState"] }) {
  const view = OPERATION_STATES[state];
  return <Badge tone={view.tone}>{view.label}</Badge>;
}

export const humanize = (tag: string) => {
  const words = tag
    .replaceAll(/([a-z])([A-Z])/gu, "$1 $2")
    .replaceAll(/[._-]+/gu, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const durationOf = (from: string, to: string) => {
  const ms = Math.max(0, Math.round(Date.parse(to) - Date.parse(from)));
  if (!Number.isFinite(ms)) return null;
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
};

function StepTiming({ step }: { readonly step: Schemas["OperationStep"] }) {
  if (step.startedAt === null) return "Not started";
  if (step.finishedAt === null) {
    return (
      <>
        Started <Time at={step.startedAt} />
      </>
    );
  }
  const took = durationOf(step.startedAt, step.finishedAt);
  return (
    <>
      Finished <Time at={step.finishedAt} />
      {took === null ? null : ` (${took})`}
    </>
  );
}

function Steps({ operation }: { readonly operation: Operation }) {
  return (
    <ol className="flex flex-col">
      {operation.steps.map((step) => (
        <li key={step.index} className="relative flex gap-3 pb-3 pl-1 last:pb-0">
          <span className="mt-1.5 flex flex-col items-center">
            <StatusDot tone={STEP_TONES[step.state]} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm">
              {humanize(step.tag)}
              {step.attempts > 1 ? (
                <span className="ml-2 text-xs text-muted-foreground">
                  (attempt {step.attempts})
                </span>
              ) : null}
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">
              <StepTiming step={step} />
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

type Notice = Readonly<Parameters<typeof toast>>;

const abandonNotice = (result: Operation | Schemas["ApprovalPending"]): Notice | null => {
  if (isApprovalPending(result)) return null;
  switch (result.state) {
    case "cancelled":
      return ["success", "Operation abandoned"];
    case "needs_attention":
      return [
        "danger",
        "Could not abandon the operation",
        result.error ?? "It still needs attention.",
      ];
    case "running":
      return ["info", "Abandoning operation", "Alloco is stopping its workers."];
    case "done":
    case "failed":
      return ["info", `The operation already ${result.state === "done" ? "finished" : "failed"}`];
  }
};

function RecoveryActions({ operation }: { readonly operation: string }) {
  const recover = useRecoverOperation(operation);
  const [abandoning, setAbandoning] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          loading={recover.isPending && recover.variables === "retry"}
          disabled={recover.isPending}
          onClick={() =>
            recover.mutate("retry", { onSuccess: () => toast("success", "Retrying step") })
          }
        >
          Retry
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={recover.isPending}
          onClick={() => {
            recover.reset();
            setAbandoning(true);
          }}
        >
          Abandon
        </Button>
      </div>
      {abandoning ? null : <ProblemBanner error={recover.error} />}
      {abandoning ? (
        <ConfirmDialog
          title="Abandon operation?"
          confirmLabel="Abandon"
          pending={recover.isPending}
          error={recover.error}
          onClose={() => {
            recover.reset();
            setAbandoning(false);
          }}
          onConfirm={() =>
            recover.mutate("abandon", {
              onSuccess: (result) => {
                const notice = abandonNotice(result);
                if (notice !== null) toast(...notice);
                setAbandoning(false);
              },
            })
          }
        >
          Alloco will stop active workers, skip the remaining steps, and mark this operation as
          cancelled. Start the change again if you still want to apply it.
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

const outcomeOf = (entry: Schemas["OperationOutput"]) =>
  entry.outcome === "timed_out"
    ? { text: "Timed out", className: "text-warning-foreground" }
    : { text: `Exit code ${entry.exitCode ?? "?"}`, className: "text-muted-foreground" };

function LogEntry({ entry }: { readonly entry: Schemas["OperationOutput"] }) {
  const outcome = outcomeOf(entry);
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5 text-xs">
        <span className="font-medium">
          {humanize(entry.tag)}
          <span className="ml-2 font-mono text-muted-foreground">
            {entry.step}:{entry.attempts}
          </span>
        </span>
        <span className={outcome.className}>{outcome.text}</span>
      </div>
      <ScrollArea axis="both" className="max-h-72 bg-background">
        <pre className="px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap">
          {entry.output === "" ? "(no output)" : <AnsiText text={entry.output} />}
        </pre>
      </ScrollArea>
    </div>
  );
}

function LogEntries({ entries }: { readonly entries: ReadonlyArray<Schemas["OperationOutput"]> }) {
  if (entries.length === 0) {
    return <p className="text-xs text-muted-foreground">No step output yet</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {entries.map((entry) => (
        <LogEntry key={`${entry.step}:${entry.attempts}`} entry={entry} />
      ))}
    </div>
  );
}

function OperationLog({ operation }: { readonly operation: string }) {
  const log = useQuery(operationLogQuery(operation));
  return <Loaded query={log}>{({ entries }) => <LogEntries entries={entries} />}</Loaded>;
}

function LogToggle({
  operation,
  opened,
}: {
  readonly operation: string;
  readonly opened: boolean;
}) {
  const [chosen, setOpen] = useState<boolean | null>(null);
  const open = chosen ?? opened;
  return (
    <>
      <div>
        <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>
          {open ? "Hide output" : "Show output"}
        </Button>
      </div>
      {open ? <OperationLog operation={operation} /> : null}
    </>
  );
}

function OperationBody({ operation }: { readonly operation: Operation }) {
  return (
    <div className="flex flex-col gap-3">
      <ProblemBanner error={operation.error} />
      <Steps operation={operation} />
      {operation.state === "needs_attention" ? <RecoveryActions operation={operation.id} /> : null}
      <LogToggle
        operation={operation.id}
        opened={operation.state === "failed" || operation.state === "needs_attention"}
      />
    </div>
  );
}

export function OperationDetail({ operation }: { readonly operation: string }) {
  const snapshot = useQuery(operationQuery(operation));
  return (
    <Loaded query={snapshot}>{(loaded) => <OperationBody operation={loaded.operation} />}</Loaded>
  );
}
