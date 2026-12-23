/**
 * Batches same-tick POST /v1/checks queries while caching each (action, targets) pair
 * independently. SSE capabilities.invalidated drops this cache (api/events.ts).
 */
import { MissingRights } from "@alloco/contract/pure";
import { useQueries, useQuery } from "@tanstack/react-query";

import { api, read, type Schemas } from "./client.ts";
import { keys } from "./keys.ts";

type Check = Schemas["Check"];
type Decision = Schemas["CapabilityDecision"];
/** A decision with the cursor its batch was decided at, so events after it decide it again. */
type Decided = Decision & { readonly cursor: string };

interface Pending {
  readonly check: Check;
  readonly signal: AbortSignal;
  readonly resolve: (decision: Decided) => void;
  readonly reject: (error: unknown) => void;
}

const BATCH = 100;
let queue: Pending[] = [];
let scheduled = false;

const flush = async () => {
  scheduled = false;
  const raw = queue.slice(0, BATCH);
  queue = queue.slice(BATCH);
  if (queue.length > 0) schedule();
  const batch = raw.filter((item) => !item.signal.aborted);
  if (batch.length === 0) return;
  try {
    const result = await read(
      api.POST("/v1/checks", { body: { checks: batch.map((item) => item.check) } }),
    );
    batch.forEach((item, index) => {
      const decision = result.decisions[index];
      if (decision === undefined)
        item.reject(new Error("The node returned an incomplete permission check response."));
      else item.resolve({ ...decision, cursor: result.cursor });
    });
  } catch (error) {
    for (const item of batch) item.reject(error);
  }
};

const schedule = () => {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => void flush(), 0);
};

const decide = (check: Check, signal: AbortSignal) =>
  new Promise<Decided>((resolve, reject) => {
    queue.push({ check, signal, resolve, reject });
    schedule();
  });

/**
 * Capability check state: allowed (allow or ask), denied with reason, checking, or failed. A failed
 * check never degrades to denied; callers display the error with retry.
 */
export type Capability =
  | { readonly state: "allowed"; readonly allowed: true; readonly reason: null }
  | {
      readonly state: "denied";
      readonly allowed: false;
      readonly reason: string;
      /** What the node named as missing, for a screen that says where once instead of per row. */
      readonly missing?: ReadonlyArray<Decision["missing"][number]>;
    }
  | { readonly state: "checking"; readonly allowed: false; readonly reason: string }
  | {
      readonly state: "failed";
      readonly allowed: false;
      readonly reason: string;
      readonly error: unknown;
      readonly retry: () => void;
    };

export const ALLOWED: Capability = { state: "allowed", allowed: true, reason: null };

export const CHECKING: Capability = {
  state: "checking",
  allowed: false,
  reason: "Checking permissions…",
};

export const deniedBecause = (reason: string): Capability => ({
  state: "denied",
  allowed: false,
  reason,
});

const failed = (error: unknown, retry: () => void): Capability => ({
  state: "failed",
  allowed: false,
  reason: "Could not verify permissions.",
  error,
  retry,
});

const denied = (decision: Decision): Capability => ({
  state: "denied",
  allowed: false,
  reason: MissingRights.sentence(decision.missing) || decision.reason || "Permission denied.",
  missing: decision.missing,
});

const DECISIONS: Readonly<Record<Decision["status"], (decision: Decision) => Capability>> = {
  allow: () => ALLOWED,
  deny: denied,
};

const keyOf = (check: Check | null) =>
  check === null ? [...keys.checks, "none"] : [...keys.checks, check.action, check.targets];

interface CheckQuery {
  readonly data: Decision | undefined;
  readonly isError: boolean;
  readonly error: unknown;
  readonly isFetching: boolean;
  readonly refetch: () => Promise<unknown>;
}

/**
 * Evaluates a capability check for a control. With strict, cached decisions are rejected while
 * revalidating or failed. Pass null while the target is unknown.
 */
const capabilityOf = (check: Check | null, query: CheckQuery, strict = false) => {
  if (check === null) return CHECKING;
  const retry = () => void query.refetch();
  if (strict && query.isError) return failed(query.error, retry);
  if (strict && query.isFetching) return CHECKING;
  if (query.data !== undefined) return DECISIONS[query.data.status](query.data);
  return query.isError ? failed(query.error, retry) : CHECKING;
};

const unsettled = (gate: Capability) => gate.state === "checking" || gate.state === "failed";

const optionsOf = (check: Check | null) => ({
  queryKey: keyOf(check),
  queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
    check === null
      ? Promise.reject(new Error("No permission check specified."))
      : decide(check, signal),
  enabled: check !== null,
  staleTime: 5 * 60_000,
});

/**
 * Allows when either gate allows. When closed, preserves a pending or failed gate over a denial.
 */
export const anyOf = (first: Capability, second: Capability): Capability => {
  if (first.allowed) return first;
  return second.allowed || unsettled(second) ? second : first;
};

export const useCapability = (
  check: Check | null,
  options: { readonly strict?: boolean } = {},
): Capability => capabilityOf(check, useQuery(optionsOf(check)), options.strict);

export const useCapabilities = (checks: ReadonlyArray<Check>): ReadonlyArray<Capability> =>
  useQueries({ queries: checks.map(optionsOf) }).map((query, index) =>
    capabilityOf(checks[index] ?? null, query),
  );
