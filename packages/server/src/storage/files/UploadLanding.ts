import * as Machine from "@alloco/core/machines/Machine.ts";

const complete = { to: "landed" } as const;
const refuse = { to: "refused" } as const;
const settled = { stay: "landing has ended" } as const;
const closed = { Allowed: settled, Conflict: settled, Completed: settled };
const noCheck = {
  impossible: "only a conflict after write intent calls for a comparison",
} as const;
const pending = { impossible: "a destination comparison is pending" } as const;
const noComparison = { Same: noCheck, Different: noCheck };

export const Landing = Machine.define({
  id: "UploadLanding",
  initial: "staged",
  states: {
    staged: { data: {}, about: "no write has begun", waits: "destination check" },
    landing: { data: {}, about: "a rename may have completed", waits: "destination check" },
    compare: {
      data: {},
      about: "the destination changed after write intent",
      waits: "staged bytes",
    },
    landed: { data: {}, about: "only staging cleanup remains", final: true },
    refused: { data: {}, about: "preserve the conflicting file", final: true },
  },
  signals: { Allowed: {}, Conflict: {}, Completed: {}, Same: {}, Different: {} },
  on: {
    staged: { ...noComparison, Allowed: { to: "landing" }, Conflict: refuse, Completed: complete },
    landing: {
      ...noComparison,
      Allowed: { to: "landing" },
      Conflict: { to: "compare" },
      Completed: complete,
    },
    compare: {
      Allowed: pending,
      Conflict: pending,
      Completed: pending,
      Same: complete,
      Different: refuse,
    },
    landed: { ...closed, ...noComparison },
    refused: { ...closed, ...noComparison },
  },
});

export const phaseOf = (row: { readonly landing: 0 | 1; readonly completed_at: number | null }) => {
  const phase = row.landing === 1 ? "landing" : "staged";
  return row.completed_at === null ? phase : completed(phase, row.completed_at);
};

export const completed = (phase: "staged" | "landing", at: number) => {
  const next = Landing.transition({ _tag: phase }, { _tag: "Completed", at });
  if (next._tag !== "landed") throw new Error("Upload did not finish");
  return next._tag;
};
