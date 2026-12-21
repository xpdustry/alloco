import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { operationLogQuery, operationQuery, useRecoverOperation } from "../api/operations.ts";
import { problemText } from "../api/problem.ts";
import { stripAnsi } from "../console/ansi.ts";
import { AnsiText } from "../console/ConsoleLine.tsx";
import { LogArea, LogLine, LogToggles, useLogLook } from "../console/LogView.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyAction } from "../ui/CopyValue.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/shadcn/popover.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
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

const hasIssue = (step: Step) => step.state === "failed" || step.state === "needs_attention";

function StepLogButton({
  step,
  expanded,
  last,
}: {
  readonly step: Step;
  readonly expanded: boolean;
  /** Ends the row: a timeline has the duration after it. */
  readonly last: boolean;
}) {
  const issue = hasIssue(step);
  const action = expanded ? "Hide log" : "View log";
  return (
    <Tooltip content={issue ? null : action}>
      <Disclosure.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            size={issue ? "xs" : "icon-sm"}
            aria-label={`${action} for ${stepLabel(step.tag)}`}
            className={cn(
              "text-muted-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
              issue
                ? "-my-0.5 h-6 px-1.5 text-foreground pointer-coarse:my-0"
                : "-my-1 pointer-coarse:my-0",
              last && !issue && "ends-row",
            )}
          />
        }
      >
        <FileText aria-hidden />
        {issue ? action : null}
      </Disclosure.Trigger>
    </Tooltip>
  );
}

function StepRow({
  operation,
  step,
  timeline,
  error,
}: BodyProps & { readonly step: Step; readonly error: string | null }) {
  const [open, setOpen] = useState(false);
  const issue = hasIssue(step);
  const log = step.hasLogs ? <StepLogButton step={step} expanded={open} last={!timeline} /> : null;
  return (
    <Disclosure.Root
      render={<li />}
      open={open}
      onOpenChange={setOpen}
      className={
        timeline
          ? "activity-branch text-xs text-foreground/90 @sm:text-sm"
          : "pb-3 pl-1 text-sm last:pb-0"
      }
    >
      <div className={cn("flex items-start", timeline ? "max-w-lg gap-2" : "gap-3")}>
        <StatusDot tone={STEP_TONES[step.state]} className="mt-1.5" />
        <div className="min-w-0 flex-1 wrap-anywhere">
          <p className="leading-5">
            {stepLabel(step.tag)}
            {step.attempts > 1 ? (
              <span className="ml-2 text-xs text-muted-foreground">(attempt {step.attempts})</span>
            ) : null}
          </p>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            {timeline ? (
              <StepStatus step={step} />
            ) : (
              <p className="text-xs text-muted-foreground tabular-nums">
                <StepTiming step={step} />
              </p>
            )}
            {issue ? log : null}
          </div>
        </div>
        {issue ? null : log}
        {timeline ? <StepDuration step={step} /> : null}
      </div>
      {error !== null ? (
        <p
          role="alert"
          className={cn(
            "mt-1 max-w-prose text-xs leading-4.5 wrap-anywhere",
            timeline ? "ml-4" : "ml-5",
            step.state === "needs_attention"
              ? "text-warning-foreground"
              : "text-destructive-foreground",
          )}
        >
          {problemText(error)}
        </p>
      ) : null}
      {step.hasLogs ? (
        <Disclosure.Panel>
          <StepLog operation={operation.id} step={step} />
        </Disclosure.Panel>
      ) : null}
    </Disclosure.Root>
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

function LogEntry({ entry }: { readonly entry: Schemas["OperationOutput"] }) {
  const look = useLogLook();
  const outcome = outcomeOf(entry);
  return (
    <>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className={outcome.className}>{outcome.text}</span>
        <div className="flex items-center gap-1">
          <CopyAction text={stripAnsi(entry.output)} what="Log" />
          <LogToggles look={look} stamps={false} />
        </div>
      </div>
      <LogArea
        wrap={look.wrap}
        label={`Log for ${stepLabel(entry.tag)}`}
        className="max-h-72 overflow-hidden rounded-md bg-background"
      >
        {entry.output
          .trimEnd()
          .split("\n")
          .map((line, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- lines are positional within one finished output.
            <LogLine key={index} wrap={look.wrap} stamps={false}>
              <AnsiText text={line} />
            </LogLine>
          ))}
      </LogArea>
    </>
  );
}

function StepLog({ operation, step }: { readonly operation: string; readonly step: Step }) {
  const log = useQuery(operationLogQuery(operation));
  return (
    <div className="mt-1 mb-2 ml-4 flex max-w-3xl flex-col gap-1">
      <Loaded query={log}>
        {({ entries }) => {
          const entry = entries.find(
            (item) => item.step === step.index && item.attempts === step.attempts,
          );
          return entry === undefined ? (
            <p className="text-xs text-muted-foreground">
              Log no longer available for this attempt.
            </p>
          ) : (
            <LogEntry entry={entry} />
          );
        }}
      </Loaded>
    </div>
  );
}

function OperationBody({ operation, timeline }: BodyProps) {
  // Cleanup can leave a failed step behind while the operation itself needs attention.
  const issues = operation.steps.filter(hasIssue);
  const source =
    issues.length === 1 && issues[0]?.state === operation.state ? issues[0] : undefined;
  return (
    <div className={cn("flex flex-col", !timeline && "gap-3")}>
      {operation.error !== null && source === undefined ? (
        <div className={timeline ? "border-l border-input pb-1.5 pl-5" : undefined}>
          <ProblemBanner error={operation.error} />
        </div>
      ) : null}
      <ol aria-label="Operation steps">
        {operation.steps.map((step) => (
          <StepRow
            key={`${operation.id}:${step.index}:${step.attempts}`}
            operation={operation}
            step={step}
            timeline={timeline}
            error={step === source ? operation.error : null}
          />
        ))}
      </ol>
      {operation.state === "needs_attention" ? (
        <div className={timeline ? "my-2 ml-5" : undefined}>
          <RecoveryActions operation={operation.id} />
        </div>
      ) : null}
    </div>
  );
}

export function OperationDetail({
  operation,
  known,
  timeline = false,
}: {
  readonly operation: string;
  /** What a list already read of it, so its steps are there at once. */
  readonly known?: Operation;
  readonly timeline?: boolean;
}) {
  const snapshot = useQuery({
    ...operationQuery(operation),
    ...(known === undefined ? {} : { placeholderData: { cursor: "", operation: known } }),
  });
  return (
    <Loaded query={snapshot} className={timeline ? "ml-5" : undefined}>
      {(loaded) => <OperationBody operation={loaded.operation} timeline={timeline} />}
    </Loaded>
  );
}
