import {
  queryOptions,
  useMutation,
  useQueryClient,
  type QueryClient,
  type QueryKey,
  type UseMutationResult,
} from "@tanstack/react-query";
import createClient from "openapi-fetch";
import { useRef } from "react";

import { pageBuild } from "./build.ts";
import { confirmDeleted, deleting, giveBack } from "./gone.ts";
import { keys } from "./keys.ts";
import { isStale, ProblemError } from "./problem.ts";
import type { components, paths } from "./schema.d.ts";
import { aimAt } from "./sync.ts";
import { heldBack } from "./viewing.ts";
import { isObject } from "./wire.ts";

export type Schemas = components["schemas"];

declare module "@tanstack/react-query" {
  interface Register {
    mutationMeta: {
      /** Toast message shown on success. */
      readonly success?: string;
      /** Suppresses error toasts when the screen handles the error inline. */
      readonly inline?: boolean | ((error: unknown) => boolean);
      /** Adds the server's `detail` to the error toast, for refusals the title alone cannot name. */
      readonly detail?: boolean;
    };
  }
}

export const api = createClient<paths>({
  baseUrl:
    typeof globalThis.location === "undefined" ? "http://127.0.0.1" : globalThis.location.origin,
  // Look up globalThis.fetch per call so hook tests can stub individual requests.
  fetch: async (request) => heldBack(request) ?? globalThis.fetch(request),
});

const referenceOf = (response: Response) => response.headers.get("x-request-id");

interface Result<D> {
  readonly data?: D;
  readonly error?: unknown;
  readonly response: Response;
}

const isAbort = (cause: unknown) => cause instanceof DOMException && cause.name === "AbortError";

const unreachable = (cause: unknown): never => {
  throw isAbort(cause) ? cause : new ProblemError(undefined, 0);
};

const settle = async <D>(request: Promise<Result<D>>): Promise<Result<D>> => {
  const result = await request.catch(unreachable);
  if (result.error !== undefined || !result.response.ok) {
    throw new ProblemError(result.error, result.response.status, referenceOf(result.response));
  }
  return result;
};

export const read = async <D>(request: Promise<Result<D>>): Promise<D> => {
  const result = await settle(request);
  if (result.data === undefined) {
    throw new ProblemError(undefined, result.response.status, referenceOf(result.response));
  }
  return result.data;
};

/** Query a JSON endpoint, forwarding TanStack's abort signal and preserving the typed key. */
export const readQuery = <K extends QueryKey, D>(
  queryKey: K,
  request: (signal: AbortSignal) => Promise<Result<D>>,
) => queryOptions({ queryKey, queryFn: ({ signal }) => read(request(signal)) });

/**
 * Reads raw bytes (arrayBuffer or blob) with response headers. Empty 200 responses have no body in
 * openapi-fetch and return empty.
 */
export const readBytes = async <D>(
  request: Promise<Result<D>>,
  empty: () => D,
): Promise<{ readonly data: D; readonly response: Response }> => {
  const result = await settle(request);
  return { data: result.data ?? empty(), response: result.response };
};

export const send = async <D>(request: Promise<Result<D>>): Promise<D | undefined> =>
  (await settle(request)).data;

export class AlreadySending extends Error {
  constructor() {
    super("This change is already being sent.");
    this.name = "AlreadySending";
  }
}

/**
 * Drops concurrent duplicate invocations with AlreadySending until the in-flight request and its
 * invalidations settle.
 */
export const useOneAtATime = <D, E, V, C>(
  mutation: UseMutationResult<D, E, V, C>,
): UseMutationResult<D, E, V, C> => {
  const flying = useRef(false);
  const mutateAsync: typeof mutation.mutateAsync = (...call) => {
    if (flying.current) return Promise.reject(new AlreadySending());
    flying.current = true;
    return mutation.mutateAsync(...call).finally(() => {
      flying.current = false;
    });
  };
  const mutate: typeof mutation.mutate = (...call) => {
    mutateAsync(...call).catch(() => undefined);
  };
  return { ...mutation, mutate, mutateAsync };
};

/**
 * Removes id from cached lists under list immediately so screens do not refetch a deleted resource
 * while lists reload.
 */
export const dropListed = (client: QueryClient, list: QueryKey, field: string, id: string) =>
  client.setQueriesData<unknown>({ queryKey: list }, (data: unknown) => {
    const items = isObject(data) ? data[field] : undefined;
    if (!isObject(data) || !Array.isArray(items)) return data;
    return { ...data, [field]: items.filter((each) => !(isObject(each) && each["id"] === id)) };
  });

export const useAction = <V = void, D = unknown>(
  mutationFn: (variables: V) => Promise<D>,
  options: {
    readonly invalidates?: (variables: V, data: D) => ReadonlyArray<QueryKey>;
    /** Read again once the node refuses the change as made over an older revision. */
    readonly outdates?: ReadonlyArray<QueryKey>;
    /** Read again once the node refuses the change with 403, e.g. after rights or the record moved. */
    readonly refused?: ReadonlyArray<QueryKey>;
    readonly success?: string;
    readonly inline?: boolean | ((error: unknown) => boolean);
    readonly detail?: boolean;
    readonly after?: (data: D, variables: V) => void | Promise<void>;
    /**
     * Runs after success and before invalidations, even if the caller unmounts. Deletions navigate
     * away and evict cached list entries here, and a save can show what the node answered at once.
     */
    readonly landed?: (data: D, variables: V, client: QueryClient) => void;
    /** Resource id being deleted; suppresses all queries referencing it while in flight and after deletion (gone.ts). */
    readonly deletes?: (variables: V) => string;
  } = {},
) => {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn,
    meta: {
      ...(options.success === undefined ? {} : { success: options.success }),
      ...(options.inline === undefined ? {} : { inline: options.inline }),
      ...(options.detail === undefined ? {} : { detail: options.detail }),
    },
    onMutate: (variables) => {
      const id = options.deletes?.(variables);
      if (id !== undefined) deleting(client, id);
    },
    onError: (error, variables) => {
      const id = options.deletes?.(variables);
      if (id !== undefined) giveBack(client, id);
      const stale = isStale(error);
      const forbidden = error instanceof ProblemError && error.status === 403;
      const keysToRefresh = [
        ...(stale ? (options.outdates ?? []) : []),
        ...(forbidden ? (options.refused ?? []) : []),
      ];
      void aimAt(client, keysToRefresh, null);
    },
    onSuccess: async (data, variables) => {
      const id = options.deletes?.(variables);
      if (id !== undefined) confirmDeleted(client, id);
      options.landed?.(data, variables, client);
      // As an event does, and whichever lands first: never cancel the other's read, and read
      // once more what was already being read when the change landed.
      await aimAt(client, options.invalidates?.(variables, data) ?? [], null);
      await options.after?.(data, variables);
    },
  });
  return useOneAtATime(mutation);
};

export const healthzQuery = queryOptions({
  queryKey: keys.healthz,
  queryFn: async ({ signal }) => {
    const health = await read(api.GET("/v1/healthz", { signal }));
    pageBuild(health.buildId);
    return health;
  },
  refetchInterval: 30_000,
});
