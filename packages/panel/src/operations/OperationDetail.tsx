import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { operationLogQuery, operationQuery, useRecoverOperation } from "../api/operations.ts";
import { AnsiText } from "../console/ConsoleLine.tsx";
import { LogArea, LogLine, LogToggles, useLogLook, type LogLook } from "../console/LogView.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { stepLabel } from "./words.ts";

type Operation = Schemas["Operation"];
type Step = Schemas["OperationStep"];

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

function StepTiming({ step }: { readonly step: Step }) {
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

const stepTime = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
});

function StepDuration({ step }: { readonly step: Step }) {
  if (step.startedAt === null || step.finishedAt === null) return null;
  const duration = durationOf(step.startedAt, step.finishedAt);
  if (duration === null) return null;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={300}
        aria-label={`Timing for ${stepLabel(step.tag)} (${duration})`}
        className="-my-1 min-h-7 min-w-10 shrink-0 rounded text-right text-xs text-muted-foreground tabular-nums underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 focus-ring hover:text-foreground"
      >
        {duration}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        aria-label="Step timing"
        className="w-fit max-w-(--available-width) px-3 py-2 text-xs tabular-nums"
      >
        <dl className="grid gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">Started</dt>
          <dd className="col-start-2">
            <time dateTime={step.startedAt}>{stepTime.format(Date.parse(step.startedAt))}</time>
          </dd>
          <dt className="text-muted-foreground">Finished</dt>
          <dd className="col-start-2">
            <time dateTime={step.finishedAt}>{stepTime.format(Date.parse(step.finishedAt))}</time>
          </dd>
        </dl>
      </PopoverContent>
    </Popover>
  );
}

function StepStatus({ step }: { readonly step: Step }) {
  if (step.state === "done") return <span className="sr-only">Done</span>;
  return (
    <p
      className={cn(
        "text-xs text-muted-foreground",
        step.state === "failed" && "text-destructive-foreground",
        step.state === "needs_attention" && "text-warning-foreground",
      )}
    >
      {step.state === "waiting" ? "Waiting" : OPERATION_STATES[step.state].label}
      {step.startedAt !== null && step.finishedAt === null ? (
        <span className="ml-2">
          Started <Time at={step.startedAt} />
        </span>
      ) : null}
    </p>
  );
}

interface BodyProps {
  readonly operation: Operation;
  readonly timeline: boolean;
}

function Steps({ operation, timeline }: BodyProps) {
  return (
    <ol aria-label="Operation steps" className={timeline ? "max-w-lg" : undefined}>
      {operation.steps.map((step) => (
        <li
          key={step.index}
          className={cn(
            "flex items-start",
            timeline
              ? "activity-branch gap-2 text-xs text-foreground/90 @sm:text-sm"
              : "gap-3 pb-3 pl-1 text-sm last:pb-0",
          )}
        >
          <StatusDot tone={STEP_TONES[step.state]} className="mt-1.5" />
          <div className="min-w-0 flex-1 wrap-anywhere">
            <p className="leading-5">
              {stepLabel(step.tag)}
              {step.attempts > 1 ? (
                <span className="ml-2 text-xs text-muted-foreground">
                  (attempt {step.attempts})
                </span>
              ) : null}
            </p>
            {timeline ? (
              <StepStatus step={step} />
            ) : (
              <p className="text-xs text-muted-foreground tabular-nums">
                <StepTiming step={step} />
              </p>
            )}
          </div>
          {timeline ? <StepDuration step={step} /> : null}
        </li>
      ))}
    </ol>
  );
}

type Notice = Readonly<Parameters<typeof toast>>;

const abandonNotice = (result: Operation): Notice => {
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
                toast(...abandonNotice(result));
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

function LogEntry({
  entry,
  look,
}: {
  readonly entry: Schemas["OperationOutput"];
  readonly look: LogLook;
}) {
  const outcome = outcomeOf(entry);
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5 text-xs">
        <span className="min-w-0 font-medium wrap-anywhere">
          {stepLabel(entry.tag)}
          <span className="ml-2 font-mono text-muted-foreground">
            {entry.step}:{entry.attempts}
          </span>
        </span>
        <span className={cn("shrink-0", outcome.className)}>{outcome.text}</span>
      </div>
      <LogArea wrap={look.wrap} label="Step output" className="max-h-72 bg-background">
        {entry.output === "" ? (
          <p className="text-muted-foreground">(no output)</p>
        ) : (
          entry.output.split("\n").map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- lines are positional within one finished output.
            <LogLine key={index} wrap={look.wrap} stamps={false}>
              <AnsiText text={line} />
            </LogLine>
          ))
        )}
      </LogArea>
    </div>
  );
}

function LogEntries({
  entries,
  look,
}: {
  readonly entries: ReadonlyArray<Schemas["OperationOutput"]>;
  readonly look: LogLook;
}) {
  if (entries.length === 0) {
    return <p className="text-xs text-muted-foreground">No step output yet</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {entries.map((entry) => (
        <LogEntry key={`${entry.step}:${entry.attempts}`} entry={entry} look={look} />
      ))}
    </div>
  );
}

function LogToggle({ operation, timeline }: BodyProps) {
  const [chosen, setOpen] = useState<boolean | null>(null);
  const open = chosen ?? (operation.state === "failed" || operation.state === "needs_attention");
  const log = useQuery({ ...operationLogQuery(operation.id), enabled: open });
  const look = useLogLook();
  return (
    <div className={cn("flex flex-col gap-2", timeline && "ml-5 max-w-3xl")}>
      <div className="flex items-center justify-between gap-2">
        <Button
          size="sm"
          variant="ghost"
          className={
            timeline ? "-ml-3.5 gap-1.5 text-muted-foreground pointer-coarse:h-10" : undefined
          }
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {timeline ? <Icon name="terminal" className="size-3.5" /> : null}
          {open ? "Hide output" : "Show output"}
        </Button>
        {open ? (
          <div className="flex items-center gap-1">
            <LogToggles look={look} stamps={false} />
          </div>
        ) : null}
      </div>
      {open ? (
        <Loaded query={log}>{({ entries }) => <LogEntries entries={entries} look={look} />}</Loaded>
      ) : null}
    </div>
  );
}

function OperationBody({ operation, timeline }: BodyProps) {
  return (
    <div className={cn("flex flex-col", !timeline && "gap-3")}>
      {operation.error !== null ? (
        <div className={timeline ? "border-l border-input pb-1.5 pl-5" : undefined}>
          <ProblemBanner error={operation.error} />
        </div>
      ) : null}
      <Steps operation={operation} timeline={timeline} />
      {operation.state === "needs_attention" ? (
        <div className={timeline ? "my-2 ml-5" : undefined}>
          <RecoveryActions operation={operation.id} />
        </div>
      ) : null}
      {operation.outputCursor !== null ? (
        <LogToggle operation={operation} timeline={timeline} />
      ) : null}
    </div>
  );
}

export function OperationDetail({
  operation,
  timeline = false,
}: {
  readonly operation: string;
  readonly timeline?: boolean;
}) {
  const snapshot = useQuery(operationQuery(operation));
  return (
    <Loaded query={snapshot} className={timeline ? "ml-5" : undefined}>
      {(loaded) => <OperationBody operation={loaded.operation} timeline={timeline} />}
    </Loaded>
  );
}
