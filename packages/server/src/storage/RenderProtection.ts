import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

const impossible = { impossible: "the render is in another phase" } as const;
const closed = { Claim: impossible, Written: impossible, Failed: impossible, Compared: impossible };
const preserve = { to: "preserve" } as const;
const writing = {
  ...closed,
  Written: [
    {
      if: "same destination",
      when: (_: unknown, event: { readonly here: boolean }) => event.here,
      to: "commit",
    },
    preserve,
  ],
} as const;

export const Protection = Machine.define({
  id: "RenderProtection",
  initial: "checking",
  states: {
    checking: { data: {}, about: "no write yet", waits: "current secret mark" },
    writing: { data: {}, about: "keep the previous mark", waits: "write result" },
    raised: { data: {}, about: "mark secret before writing", waits: "write result" },
    compare: { data: {}, about: "the write may have landed", waits: "read back" },
    preserve: { data: {}, about: "leave marks and redactions alone", final: true },
    commit: { data: {}, about: "replace the old mark and retire older redactions", final: true },
    revert: { data: {}, about: "undo only this attempt's protection", final: true },
  },
  signals: {
    Claim: { marked: Schema.NullOr(Schema.Boolean), secret: Schema.Boolean },
    Written: { here: Schema.Boolean },
    Failed: {},
    Compared: { same: Schema.Boolean },
  },
  on: {
    checking: {
      ...closed,
      Claim: [
        {
          if: "the file moved or was dropped",
          when: (_, event) => event.marked === null,
          ...preserve,
        },
        {
          if: "first secret render",
          when: (_, event) => event.secret && event.marked === false,
          to: "raised",
        },
        { to: "writing" },
      ],
    },
    writing: { ...writing, Failed: preserve },
    raised: { ...writing, Failed: { to: "compare" } },
    compare: {
      ...closed,
      Compared: [
        { if: "the render landed", when: (_, event) => event.same, ...preserve },
        { to: "revert" },
      ],
    },
    preserve: closed,
    commit: closed,
    revert: closed,
  },
});

export const claim = (marked: boolean | null, secret: boolean) =>
  Protection.transition({ _tag: "checking" }, { _tag: "Claim", marked, secret, at: 0 });
export type Writing = Extract<Machine.State<typeof Protection>, { _tag: "writing" | "raised" }>;
