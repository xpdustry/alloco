import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

export const pinnedData = { imageDigest: Schema.String };
export const savedData = { saved: Schema.Literal(true), upToDate: Schema.Boolean };

const observation = {
  buildError: Schema.NullOr(Schema.String),
  newer: Schema.Boolean,
  unchanged: Schema.Boolean,
  undo: Schema.Boolean,
  follows: Schema.Boolean,
};
type Observation = Schema.Struct.Type<typeof observation>;

const veto = [
  {
    if: "build withdrawn",
    when: (_: unknown, e: Observation) => e.buildError !== null,
    to: "cancelled",
    data: (_: unknown, e: Observation) => ({ reason: e.buildError ?? "The deploy was cancelled." }),
  },
  {
    if: "newer deploy landed, even if it kept the image",
    when: (_: unknown, e: Observation) => e.newer,
    to: "cancelled",
    data: () => ({ reason: "A newer deploy is already on the server." }),
  },
  {
    if: "source changed under this deploy",
    when: (_: unknown, e: Observation) => !e.unchanged && (e.undo || !e.follows),
    to: "cancelled",
    data: () => ({
      reason:
        "The server's source changed after this deploy was started. The change was kept. Deploy again to use it.",
    }),
  },
] as const;

const check = [...veto, { stay: "still wanted" }] as const;
const save = [
  ...veto,
  {
    to: "saved",
    data: (_: unknown, e: { upToDate: boolean }) => ({
      saved: true as const,
      upToDate: e.upToDate,
    }),
  },
] as const;
const already = { stay: "reuse the checkpoint" } as const;
const ended = { stay: "the deploy has ended" } as const;
const closed = { Check: ended, Pin: ended, Resolve: ended, Save: ended };
const unpinned = { impossible: "no image has been pinned" } as const;

export const Deploy = Machine.define({
  id: "Deploy",
  initial: "requested",
  states: {
    requested: { data: {}, about: "the source is known", waits: "image digest" },
    pinned: { data: pinnedData, about: "the image is fixed", waits: "server lock" },
    resolved: { data: pinnedData, about: "the image user is known", waits: "source check" },
    saved: { data: savedData, about: "the server accepted this deploy", final: true },
    cancelled: { data: { reason: Schema.String }, about: "leave the server alone", final: true },
  },
  signals: {
    Check: observation,
    Pin: pinnedData,
    Resolve: {},
    Save: { ...observation, upToDate: Schema.Boolean },
  },
  on: {
    requested: {
      Check: check,
      Pin: { to: "pinned", data: (_, e) => ({ imageDigest: e.imageDigest }) },
      Resolve: unpinned,
      Save: unpinned,
    },
    pinned: {
      Check: check,
      Pin: already,
      Resolve: { to: "resolved", data: (s) => ({ imageDigest: s.imageDigest }) },
      Save: save,
    },
    resolved: { Check: check, Pin: already, Resolve: already, Save: save },
    saved: closed,
    cancelled: closed,
  },
});
