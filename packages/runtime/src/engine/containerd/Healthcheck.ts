import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";

import type * as Oci from "./Oci.ts";

export type Health = "starting" | "healthy" | "unhealthy";

/** An image's `HEALTHCHECK` with Docker's defaults filled in. */
export interface Plan {
  readonly command: ReadonlyArray<string>;
  readonly interval: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly startPeriod: Duration.Duration;
  readonly startInterval: Duration.Duration;
  readonly retries: number;
}

export interface State {
  readonly health: Health;
  readonly failing: number;
}

export const STARTING: State = { health: "starting", failing: 0 };

const commandOf = ([kind, ...rest]: ReadonlyArray<string>): ReadonlyArray<string> | null => {
  if (rest.length === 0) return null;
  if (kind === "CMD") return rest;
  return kind === "CMD-SHELL" ? ["/bin/sh", "-c", Arr.join(rest, " ")] : null;
};

const orDefault = (nanos: number | undefined, seconds: number) =>
  nanos === undefined || nanos === 0 ? Duration.seconds(seconds) : Duration.nanos(BigInt(nanos));

export const planOf = (healthcheck: Oci.Healthcheck | null | undefined): Plan | null => {
  const command = commandOf(healthcheck?.Test ?? []);
  if (command === null) return null;
  return {
    command,
    interval: orDefault(healthcheck?.Interval, 30),
    timeout: orDefault(healthcheck?.Timeout, 30),
    startPeriod: orDefault(healthcheck?.StartPeriod, 0),
    startInterval: orDefault(healthcheck?.StartInterval, 5),
    retries: healthcheck?.Retries === undefined ? 3 : Math.max(healthcheck.Retries, 1),
  };
};

export const enabled = (healthcheck: Oci.Healthcheck | null | undefined) =>
  planOf(healthcheck) === null ? null : (healthcheck ?? null);

/** Docker's rule: a failure in the start period does not count until a probe has passed. */
export const after = (
  state: State,
  probe: { readonly passed: boolean; readonly inStartPeriod: boolean },
  { retries }: Pick<Plan, "retries">,
): State => {
  if (probe.passed) return { health: "healthy", failing: 0 };
  if (probe.inStartPeriod && state.health === "starting") return state;
  const failing = state.failing + 1;
  return { health: failing >= retries ? "unhealthy" : state.health, failing };
};
