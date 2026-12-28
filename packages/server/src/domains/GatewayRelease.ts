import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

const clear = { to: "clear" } as const;
const done = { stay: "nothing to restore" } as const;

const Release = Machine.define({
  id: "GatewayRelease",
  initial: "saved",
  states: {
    saved: {
      data: { step: Schema.String, hash: Schema.String },
      about: "the gateway may be running without its logs",
      waits: "active config or refusal",
    },
    rollback: {
      data: { hash: Schema.String },
      about: "Caddy refused the replacement config",
      waits: "confirmation that the previous config is back",
    },
    clear: { data: {}, about: "the backup can be discarded", final: true },
  },
  signals: {
    Seen: { running: Schema.NullOr(Schema.String) },
    Refused: {},
    Restored: {},
  },
  on: {
    saved: {
      Seen: [
        {
          if: "still on the temporary config",
          when: ({ step }, { running }) => step === running,
          stay: "preserve the original config",
        },
        clear,
      ],
      Refused: { to: "rollback", data: ({ hash }) => ({ hash }) },
      Restored: { stay: "no rollback requested" },
    },
    rollback: {
      Seen: [
        {
          if: "previous config confirmed after a lost reply",
          when: ({ hash }, { running }) => hash === running,
          ...clear,
        },
        { stay: "rollback unconfirmed" },
      ],
      Restored: clear,
      Refused: { stay: "retry next pass" },
    },
    clear: { Seen: done, Refused: done, Restored: done },
  },
});

export type Release = Machine.State<typeof Release>;

export const saved = ({
  hash,
  step,
}: {
  readonly hash: string;
  readonly step: string;
}): Release => ({ _tag: "saved", hash, step });

export const next = Release.transition;
