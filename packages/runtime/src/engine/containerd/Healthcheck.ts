import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import type * as Oci from "./Oci.ts";

export type Health = State["_tag"];

/** An image's `HEALTHCHECK` with Docker's defaults filled in. */
export interface Plan {
  readonly command: ReadonlyArray<string>;
  readonly interval: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly startPeriod: Duration.Duration;
  readonly startInterval: Duration.Duration;
  readonly retries: number;
}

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

const probe = { data: { failing: Schema.Int }, waits: "next health probe" };
const Passed = { to: "healthy", data: () => ({ failing: 0 }) } as const;
const increment = ({ failing }: { readonly failing: number }) => ({ failing: failing + 1 });
const exhausted = {
  if: "enough consecutive failures",
  when: ({ failing }: { readonly failing: number }, { retries }: { readonly retries: number }) =>
    failing + 1 >= retries,
  to: "unhealthy",
  data: increment,
} as const;

const Healthcheck = Machine.define({
  id: "ContainerHealth",
  initial: "starting",
  states: {
    starting: { ...probe, about: "no successful probe yet" },
    healthy: { ...probe, about: "the last success is still valid" },
    unhealthy: { ...probe, about: "the failure threshold was reached" },
  },
  signals: { Passed: {}, Failed: { inStartPeriod: Schema.Boolean, retries: Schema.Int } },
  on: {
    starting: {
      Passed,
      Failed: [
        {
          if: "still warming up",
          when: (_, event) => event.inStartPeriod,
          stay: "ignore early failures",
        },
        exhausted,
        { to: "starting", data: increment },
      ],
    },
    healthy: { Passed, Failed: [exhausted, { to: "healthy", data: increment }] },
    unhealthy: { Passed, Failed: { to: "unhealthy", data: increment } },
  },
});

export type State = Machine.State<typeof Healthcheck>;
export const STARTING: State = { _tag: "starting", failing: 0 };

export const after = (
  state: State,
  { passed, inStartPeriod }: { readonly passed: boolean; readonly inStartPeriod: boolean },
  { retries }: Pick<Plan, "retries">,
): State =>
  Healthcheck.transition(
    state,
    passed ? { _tag: "Passed", at: 0 } : { _tag: "Failed", at: 0, inStartPeriod, retries },
  );
