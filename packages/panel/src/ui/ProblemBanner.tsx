import { useEffect, useRef } from "react";

import {
  describeProblem,
  problemText,
  ProblemError,
  referenceOf,
  type ProblemSummary,
} from "../api/problem.ts";
import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Icon } from "./Icons.tsx";

const summaryOf = (error: unknown): ProblemSummary =>
  error instanceof ProblemError
    ? describeProblem(error.problem)
    : { title: problemText(error), detail: null, points: [] };

function Explanation({
  detail,
  points,
}: {
  readonly detail: string | null;
  readonly points: ReadonlyArray<string>;
}) {
  return (
    <>
      {detail === null ? null : (
        <p className="mt-0.5 text-xs wrap-anywhere text-muted-foreground">{detail}</p>
      )}
      {points.length === 0 ? null : (
        <ul className="mt-1 list-disc pl-4 text-xs text-muted-foreground">
          {points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      )}
    </>
  );
}

export function ProblemBanner({
  error,
  onRetry,
  retrying = false,
  title,
  hint,
  replaces = false,
  className,
}: {
  readonly error: unknown;
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
  readonly title?: string;
  readonly hint?: string;
  readonly replaces?: boolean;
  readonly className?: string | undefined;
}) {
  if (error === null || error === undefined) return null;
  const problem = summaryOf(error);
  const own =
    problem.detail === null || problem.detail === problem.title
      ? problem.title
      : `${problem.title}: ${problem.detail}`;
  const summary: ProblemSummary =
    title === undefined
      ? problem
      : { title, detail: hint ?? null, points: replaces ? [] : [own, ...problem.points] };
  const detail = summary.detail === summary.title ? null : summary.detail;
  const reference = referenceOf(error);
  const multiLine = detail !== null || summary.points.length > 0 || reference !== null;
  return (
    <div
      role="alert"
      className={cn(
        "flex gap-2.5 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm",
        multiLine ? "items-start" : "items-center",
        className,
      )}
    >
      <Icon name="alert" className={cn("text-destructive-foreground", multiLine && "mt-0.5")} />
      <div className="min-w-0 flex-1">
        <p className="leading-5 font-medium wrap-anywhere text-destructive-foreground">
          {summary.title}
        </p>
        <Explanation detail={detail} points={summary.points} />
        {reference === null ? null : (
          <p className="mt-1 text-2xs text-muted-foreground">
            Reference <span className="font-mono wrap-anywhere select-all">{reference}</span>
          </p>
        )}
      </div>
      {onRetry === undefined ? null : (
        <Button
          size="xs"
          variant="outline"
          loading={retrying}
          onClick={onRetry}
          className={cn(
            "shrink-0 border-destructive/30 bg-background/60 text-foreground hover:bg-destructive/15 pointer-coarse:min-h-10",
            multiLine && "-mt-0.5",
          )}
        >
          Try again
        </Button>
      )}
    </div>
  );
}

/** A failed submission can put the explanation below the last visible field. */
export function FormProblem({ error }: { readonly error: unknown }) {
  const problem = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- scroll the new failure into view after the browser has laid out the error.
  useEffect(() => {
    if (error !== null && error !== undefined)
      problem.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  return error === null || error === undefined ? null : (
    <div ref={problem}>
      <ProblemBanner error={error} />
    </div>
  );
}
