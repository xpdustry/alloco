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

export const undoingData = { why: Schema.String };
const why = undoingData;
export const restoredData = { ...why, image: Schema.String, restarted: Schema.Boolean };

const undecided = { impossible: "nothing was decided yet" } as const;
const over = { stay: "the watch has ended" } as const;
const overAll = { Look: over, PutBack: over, Restarted: over };

/** After its restart, a deploy watches its image, and goes back to the one before at most once. */
export const Watch = Machine.define({
  id: "DeployWatch",
  initial: "watching",
  states: {
    watching: { data: {}, about: "the new image runs", waits: "the run to last or fail" },
    undoing: { data: why, about: "the new image failed", waits: "server lock" },
    restored: {
      data: restoredData,
      about: "the previous image is saved",
      waits: "its run to be ready or fail",
    },
    passed: { data: {}, about: "the new image stayed ready", final: true },
    left: { data: {}, about: "the server takes the image at its next start", final: true },
    stopped: { data: {}, about: "the server stopped before the image was proven", final: true },
    replaced: { data: {}, about: "another image is on the server", final: true },
    failed: { data: why, about: "the new image failed and stays", final: true },
    returned: {
      data: { ...why, image: Schema.String, trouble: Schema.NullOr(Schema.String) },
      about: "the server went back to the previous image",
      final: true,
    },
  },
  signals: {
    Look: {
      /** Whether the image is still the one this deploy put on the server. */
      ours: Schema.Boolean,
      wanted: Schema.Boolean,
      /** Whether the server started on the image, or tried to. */
      ran: Schema.Boolean,
      proven: Schema.Boolean,
      trouble: Schema.NullOr(Schema.String),
      canUndo: Schema.Boolean,
    },
    PutBack: { image: Schema.String },
    Restarted: {},
  },
  on: {
    watching: {
      Look: [
        { if: "another image landed", when: (_, e) => !e.ours, to: "replaced" },
        { if: "someone stopped it", when: (_, e) => !e.wanted && e.ran, to: "stopped" },
        { if: "it is not to run yet", when: (_, e) => !e.wanted, to: "left" },
        {
          if: "it failed and there is an image to go back to",
          when: (_, e) => e.trouble !== null && e.canUndo,
          to: "undoing",
          data: (_, e) => ({ why: e.trouble ?? "" }),
        },
        {
          if: "it failed",
          when: (_, e) => e.trouble !== null,
          to: "failed",
          data: (_, e) => ({ why: e.trouble ?? "" }),
        },
        { if: "it stayed ready", when: (_, e) => e.proven, to: "passed" },
        { stay: "not known yet" },
      ],
      PutBack: undecided,
      Restarted: undecided,
    },
    undoing: {
      Look: [
        { if: "another image landed", when: (_, e) => !e.ours, to: "replaced" },
        {
          if: "someone stopped the server",
          when: (_, e) => !e.wanted,
          to: "failed",
          data: (s) => ({ why: s.why }),
        },
        { stay: "the undo is decided" },
      ],
      PutBack: {
        to: "restored",
        data: (s, e) => ({ why: s.why, image: e.image, restarted: false }),
      },
      Restarted: { impossible: "the previous image is not saved yet" },
    },
    restored: {
      Look: [
        { if: "not restarted yet", when: (s) => !s.restarted, stay: "it still runs the old spec" },
        {
          if: "it is ready, or someone took over",
          when: (_, e) => !e.ours || !e.wanted || e.proven || e.trouble !== null,
          to: "returned",
          data: (s, e) => ({
            why: s.why,
            image: s.image,
            trouble: e.ours && e.wanted ? e.trouble : null,
          }),
        },
        { stay: "not known yet" },
      ],
      PutBack: { stay: "goes back once" },
      Restarted: {
        to: "restored",
        data: (s) => ({ why: s.why, image: s.image, restarted: true }),
      },
    },
    passed: overAll,
    left: overAll,
    stopped: overAll,
    replaced: overAll,
    failed: overAll,
    returned: overAll,
  },
});
