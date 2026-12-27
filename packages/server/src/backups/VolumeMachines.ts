import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CopySource, Measured, Unsaved } from "./BackupStepStates.ts";

const attempt = { attempt: Schema.Int };

export const Restore = Machine.define({
  id: "VolumeRestore",
  initial: "fetching",
  states: {
    fetching: {
      data: {},
      about: "the archive may need downloading",
      asks: Machine.question("stage", { Ready: {} }),
    },
    fetched: {
      data: {},
      about: "the archive is staged and the volume is unchanged",
      asks: Machine.question("prepare", { Created: attempt }),
    },
    writing: {
      data: attempt,
      about: "the first worker or a retry may have changed the volume",
      asks: Machine.question("replace", { Created: attempt, Unchanged: attempt, Verified: {} }),
    },
    replaced: { data: {}, about: "the volume was verified and the upload expired", final: true },
  },
  signals: {},
  on: {
    fetching: { Ready: { to: "fetched" }, Unknown: { stay: "no worker has written" } },
    fetched: {
      Created: { to: "writing", data: (_, event) => ({ attempt: event.attempt }) },
      Unknown: { stay: "a worker cannot start before the write marker commits" },
    },
    writing: {
      Created: { stay: "a resumed worker or a retry keeps the first attempt" },
      Unchanged: [
        {
          if: "the first attempt refused",
          when: (state, event) => state.attempt === event.attempt,
          to: "fetched",
        },
        { stay: "a retry cannot speak for an earlier worker" },
      ],
      Unknown: { stay: "keep the volume blocked and the safety backup pinned" },
      Verified: { to: "replaced" },
    },
    replaced: {},
  },
});

type Answer<M extends Machine.Untyped, S extends Machine.State<M>> =
  | Machine.AnswerOf<
      Extract<Machine.StatesOf<M>[S["_tag"]], { readonly asks: Machine.Question }>["asks"]
    >
  | { readonly _tag: "Unknown"; readonly why: string };

/** The operation runner already owns the step and commits its checkpoint with the domain rows. */
export const into = Effect.fnUntraced(function* <
  M extends Machine.Untyped,
  const S extends Machine.State<M>,
  T extends Machine.State<M>["_tag"],
>(machine: M, state: S, answer: Answer<M, S>, ...tags: ReadonlyArray<T>) {
  const move = yield* machine.plan(state, { ...answer, at: yield* Clock.currentTimeMillis });
  const next =
    move._tag === "Stayed"
      ? state
      : yield* Effect.orDie(Machine.decode(machine, { ...move.next, format: machine.version }));
  const expected = (value: Machine.State<M>): value is Extract<Machine.State<M>, { _tag: T }> =>
    tags.some((tag) => value._tag === tag);
  if (!expected(next))
    return yield* Effect.die(`${machine.id} expected ${tags.join(" or ")}, got ${next._tag}`);
  return next;
});

const saving = { unsaved: Unsaved };
const measured = { measured: Measured };
const copied = { source: CopySource };
const pack = Machine.question("pack", { Packed: {} });
const packing = {
  Packed: { to: "packed" },
  Unknown: { stay: "the snapshot stays until the archive commits" },
} as const;

export const Backup = Machine.define({
  id: "VolumeBackup",
  initial: "saving",
  states: {
    saving: {
      data: saving,
      about: "writers that may still owe a save",
      asks: Machine.question("save", { Asked: saving, Measured: measured }),
    },
    measured: {
      data: measured,
      about: "the worker has its limits and exclusions",
      asks: Machine.question("copy", { Surveyed: { running: Schema.Boolean }, Copied: copied }),
    },
    copied: {
      data: copied,
      about: "the capture has its place in backup order",
      asks: Machine.question("store", {
        Inspect: {
          done: Schema.Boolean,
          packed: Schema.Boolean,
          local: Schema.Boolean,
          retry: Schema.Boolean,
        },
      }),
    },
    checking: {
      data: {},
      about: "a worker may have left an archive in scratch",
      asks: Machine.question("inspect", { Present: {}, Missing: {} }),
    },
    packing: { data: {}, about: "finish compression before uploading", asks: pack },
    streaming: { data: {}, about: "upload while the first archive grows", asks: pack },
    packed: {
      data: {},
      about: "upload the complete archive",
      asks: Machine.question("upload", { Stored: {} }),
    },
    done: { data: {}, about: "the verified backup is recorded and scratch can go", final: true },
  },
  signals: {},
  on: {
    saving: {
      Asked: { to: "saving", data: (_, event) => ({ unsaved: event.unsaved }) },
      Measured: { to: "measured", data: (_, event) => ({ measured: event.measured }) },
      Unknown: { stay: "ask unconfirmed writers again" },
    },
    measured: {
      Surveyed: [
        {
          if: "a pause was or is needed",
          when: (state, event) => state.measured.pauses || event.running,
          to: "saving",
          data: (state) => ({ unsaved: state.measured.unsaved }),
        },
        { stay: "the copy can resume without a pause" },
      ],
      Copied: { to: "copied", data: (_, event) => ({ source: event.source }) },
      Unknown: { stay: "survey writers again before resuming" },
    },
    copied: {
      Inspect: [
        {
          if: "the backup was stored",
          when: (_, event) => event.done,
          to: "done",
        },
        {
          if: "the archive is complete",
          when: (state, event) => event.packed || state.source.snapshot === undefined,
          to: "packed",
        },
        {
          if: "local destination or retry",
          when: (_, event) => event.local || event.retry,
          to: "packing",
        },
        { to: "checking" },
      ],
      Unknown: { stay: "the capture survives an interrupted upload" },
    },
    checking: {
      Present: { to: "packing" },
      Missing: { to: "streaming" },
      Unknown: { stay: "a replacement worker can truncate an earlier archive" },
    },
    packing,
    streaming: packing,
    packed: { Stored: { to: "done" }, Unknown: { stay: "retry with the recorded key" } },
    done: {},
  },
});
