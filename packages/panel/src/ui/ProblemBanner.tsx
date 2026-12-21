import { useEffect, useRef } from "react";

import {
  describeProblem,
  problemText,
  ProblemError,
  referenceOf,
  type ProblemSummary,
} from "../api/problem.ts";
import { Button } from "./Button.tsx";
import { Callout } from "./Callout.tsx";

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
      {detail === null ? null : <p className="text-xs text-muted-foreground">{detail}</p>}
      {points.length === 0 ? null : (
        <ul className="list-disc pl-4 text-xs text-muted-foreground">
          {points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** A failed request as a danger Callout: what failed, why, its reference and a retry beside it. */
export function ProblemBanner({
  error,
  onRetry,
  retrying = false,
  title,
  hint,
  replaces = false,
  raised = true,
  className,
}: {
  readonly error: unknown;
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
  readonly title?: string;
  readonly hint?: string;
  readonly replaces?: boolean;
  /** Set false for a read that failed on its own, so it waits its turn instead of interrupting. */
  readonly raised?: boolean;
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
  const explained = detail !== null || summary.points.length > 0 || reference !== null;
  return (
    <Callout
      tone="danger"
      raised={raised}
      title={summary.title}
      className={className}
      actions={
        onRetry === undefined ? undefined : (
          <Button size="sm" loading={retrying} onClick={onRetry}>
            Try again
          </Button>
        )
      }
    >
      {explained ? (
        <>
          <Explanation detail={detail} points={summary.points} />
          {reference === null ? null : (
            <p className="text-2xs text-muted-foreground">
              Reference <span className="font-mono wrap-anywhere select-all">{reference}</span>
            </p>
          )}
        </>
      ) : null}
    </Callout>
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
