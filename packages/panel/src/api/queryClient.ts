import {
  MutationCache,
  QueryCache,
  QueryClient,
  type DefaultError,
  type Query,
  type DefaultedQueryObserverOptions,
  type QueryKey,
  type QueryObserverOptions,
} from "@tanstack/react-query";

import { toast } from "../ui/Toaster.tsx";
import { isApprovalPending } from "./client.ts";
import { forgetConsoles } from "./console.ts";
import { readsGone } from "./gone.ts";
import { keys } from "./keys.ts";
import { describeProblem, problemText, ProblemError, referenceOf, refused } from "./problem.ts";

const retry = (count: number, error: unknown) => !refused(error) && count < 2;

const BACKOFF_MS = [2000, 5000, 10_000, 30_000];

/** Retries essential shell queries (auth, active org) with backoff while mounted so transient outages recover; 4xx refusals do not retry. */
export const whileFailing = (query: {
  readonly state: Pick<Query["state"], "status" | "error" | "errorUpdateCount">;
}): number | false =>
  query.state.status === "error" && !refused(query.state.error)
    ? (BACKOFF_MS[Math.min(query.state.errorUpdateCount, BACKOFF_MS.length) - 1] ?? 2000)
    : false;

/**
 * What a toast adds under a problem's title: its points where the panel words some, else the
 * server's `detail`. A body alloco did not write (a proxy's error page) is not shown.
 */
const explanationOf = (error: ProblemError): ReadonlyArray<string> => {
  const { points, detail } = describeProblem(error.problem);
  if (points.length > 0) return points;
  return detail === null || detail === error.title || error.problem.type === "boundary"
    ? []
    : [detail];
};

/** A failed change's toast: its title, then its explanation if asked for, then its reference. */
export const errorToast = (error: unknown, withDetail: boolean): [string, string | undefined] => {
  const reference = referenceOf(error);
  const lines = [
    ...(withDetail && error instanceof ProblemError ? explanationOf(error) : []),
    ...(reference === null ? [] : [`Reference ${reference}`]),
  ];
  return [problemText(error), lines.length === 0 ? undefined : lines.join("\n")];
};

class PanelQueryClient extends QueryClient {
  override defaultQueryOptions<
    TQueryFnData = unknown,
    TError = DefaultError,
    TData = TQueryFnData,
    TQueryData = TQueryFnData,
    TQueryKey extends QueryKey = QueryKey,
    TPageParam = never,
  >(
    options:
      | QueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey, TPageParam>
      | DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey>,
  ): DefaultedQueryObserverOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey> {
    if (options._defaulted === true) return super.defaultQueryOptions(options);
    const defaulted = super.defaultQueryOptions(options);
    const { enabled } = defaulted;
    return {
      ...defaulted,
      enabled: (query) =>
        !readsGone(this, query.queryKey) &&
        (typeof enabled === "function" ? enabled(query) : enabled !== false),
    };
  }
}

export const createQueryClient = ({
  retryDelay,
}: {
  readonly retryDelay?: number;
} = {}): QueryClient => {
  const onUnauthenticated = (error: unknown) => {
    if (error instanceof ProblemError && error.status === 401) {
      forgetConsoles();
      void client.invalidateQueries({ queryKey: keys.me });
    }
  };
  const client: QueryClient = new PanelQueryClient({
    queryCache: new QueryCache({ onError: onUnauthenticated }),
    mutationCache: new MutationCache({
      onSuccess: (data, _variables, _context, mutation) => {
        if (isApprovalPending(data)) {
          toast("info", "Sent for approval", "Waiting for the token owner’s approval.");
        } else if (mutation.meta?.success !== undefined) {
          toast("success", mutation.meta.success);
        }
      },
      onError: (error, _variables, _context, mutation) => {
        onUnauthenticated(error);
        const inline = mutation.meta?.inline;
        if (inline === true || (typeof inline === "function" && inline(error))) return;
        toast("danger", ...errorToast(error, mutation.meta?.detail === true));
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        refetchOnWindowFocus: false,
        retry,
        ...(retryDelay === undefined ? {} : { retryDelay }),
      },
      // Send mutations immediately instead of letting TanStack Query pause them offline and fire Stop/Delete hours later.
      mutations: { networkMode: "always" },
    },
  });
  return client;
};
