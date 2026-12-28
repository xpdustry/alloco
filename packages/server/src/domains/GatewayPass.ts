import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

const begin = { to: "unknown" } as const;
const replaced = { to: "stale" } as const;
const ignored = { stay: "result belongs to a previous gateway" } as const;
const current = {
  Begin: begin,
  Consumed: begin,
  Restart: replaced,
  Read: {
    to: "observed",
    data: (_: unknown, { config }: { readonly config: string | null }) => ({ config }),
  },
  Load: [
    {
      if: "Caddy refused the load",
      when: (_: unknown, e: { readonly refused: boolean }) => e.refused,
      stay: "the previous config is still running",
    },
    begin,
  ],
} as const;

// The gateway driver mutex admits one pass at a time, including the final fence transaction.
const Pass = Machine.define({
  id: "GatewayPass",
  initial: "stale",
  states: {
    stale: { data: {}, about: "gateway replaced", waits: "new pass" },
    unknown: { data: {}, about: "no evidence for lifting fences", waits: "read from Caddy" },
    observed: {
      data: { config: Schema.NullOr(Schema.String) },
      about: "current running config known",
      waits: "load or fence release",
    },
  },
  signals: {
    Begin: {},
    Consumed: {},
    Restart: {},
    Read: { config: Schema.NullOr(Schema.String) },
    Load: { refused: Schema.Boolean },
  },
  on: {
    stale: { Begin: begin, Consumed: ignored, Restart: ignored, Read: ignored, Load: ignored },
    unknown: current,
    observed: current,
  },
});

export type Observation = Machine.State<typeof Pass>;
export const next = Pass.transition;
