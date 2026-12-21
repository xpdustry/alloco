import type { ReactNode } from "react";

import { isNotFound } from "../api/problem.ts";
import { remoteOf, type QueryResult, type RemoteData } from "../api/remote.ts";
import { cn } from "./cn.ts";
import { ProblemBanner } from "./ProblemBanner.tsx";
import { Spinner } from "./shadcn/spinner.tsx";

function Waiting({ className }: { readonly className?: string | undefined }) {
  return (
    <div
      data-slot="waiting"
      className={cn("grid place-items-center p-6 text-muted-foreground", className)}
    >
      <Spinner />
    </div>
  );
}

export function Remote<T>({
  data,
  children,
  empty,
  gone,
  retrying = false,
  className,
}: {
  readonly data: RemoteData<T>;
  readonly children: (data: T) => ReactNode;
  readonly empty?: ReactNode;
  readonly gone?: ReactNode;
  readonly retrying?: boolean;
  readonly className?: string | undefined;
}) {
  switch (data.state) {
    case "loading":
      return <Waiting className={className} />;
    case "failed":
      if (isNotFound(data.error)) {
        return gone ?? <ProblemBanner className={className} error={data.error} raised={false} />;
      }
      return (
        <ProblemBanner
          className={className}
          error={data.error}
          onRetry={data.retry}
          retrying={retrying}
          raised={false}
        />
      );
    case "empty":
      return empty === undefined ? children(data.data) : empty;
    case "loaded":
      return children(data.data);
  }
}

export function Loaded<T>({
  query,
  children,
  gone,
  className,
}: {
  readonly query: QueryResult<T> & { readonly isFetching: boolean };
  readonly children: (data: T) => ReactNode;
  readonly gone?: ReactNode;
  readonly className?: string | undefined;
}) {
  return (
    <Remote
      data={remoteOf(
        query,
        (data) => data,
        () => false,
      )}
      gone={gone}
      retrying={query.isFetching}
      className={className}
    >
      {children}
    </Remote>
  );
}
