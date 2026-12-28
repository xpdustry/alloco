import { Ids } from "@alloco/contract";
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * The volume as `copy` found it: everything `store` needs. A standalone backup releases the
 * volume after copying, so the volume may be deleted before the archive is uploaded.
 */
export const CopySource = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  projectId: Ids.ProjectId,
  organisationId: Ids.OrgId,
  /** Whether the copy includes the volume's managed files; the backup record keeps this. */
  managedFiles: Schema.Boolean,
  /** Whether a server that saves for backups ran and did not confirm that it had. */
  unsaved: Schema.optionalKey(Schema.Boolean),
  /** The backup's place among copies, and when its copy was taken: the record keeps both. */
  seq: Schema.Int,
  capturedAt: Schema.Int,
  /**
   * A snapshot `store` archives first: the tar size `copy` measured, the most disk the snapshot
   * can hold, and its worker.
   */
  snapshot: Schema.optionalKey(
    Schema.Struct({ tarBytes: Schema.Int, heldBytes: Schema.Int, workerImage: Schema.String }),
  ),
});

export type CopySource = typeof CopySource.Type;

/** The writers this operation found with a process and that did not confirm a save in it. */
export const Unsaved = Schema.Array(Ids.UnitId);

/** What `copy` decided before its worker was made: a resumed copy keeps all of it. */
export const Measured = Schema.Struct({
  tarBytes: Schema.Int,
  /** The most disk a snapshot can hold, `null` when the copy archives directly. */
  heldBytes: Schema.NullOr(Schema.Int),
  /** Whether running servers are paused for the copy, which bounds how long it may take. */
  pauses: Schema.Boolean,
  unsaved: Unsaved,
  exclude: Schema.Array(Schema.String),
  /** Root entries left out: the scratch of a recipe that installs into the volume. */
  leaveOut: Schema.Array(Schema.String),
  managedFiles: Schema.Boolean,
});

export type Measured = typeof Measured.Type;

const attempt = { attempt: Schema.Int };
const failed = { ...attempt, unchanged: Schema.Boolean };

export const Restore = Machine.define({
  id: "VolumeRestore",
  initial: "fetching",
  states: {
    fetching: {
      data: {},
      about: "the archive may need downloading",
      asks: Machine.question("stage", { Ready: {}, Failed: failed }),
    },
    fetched: {
      data: {},
      about: "the archive is staged and the volume is unchanged",
      asks: Machine.question("prepare", { Created: attempt, Failed: failed }),
    },
    writing: {
      data: attempt,
      about: "the first worker or a retry may have changed the volume",
      asks: Machine.question("replace", { Created: attempt, Failed: failed, Verified: {} }),
    },
    refused: { data: {}, about: "no worker could have written", final: true },
    replaced: { data: {}, about: "the volume was verified and the upload expired", final: true },
  },
  signals: {},
  on: {
    fetching: {
      Failed: { to: "refused" },
      Ready: { to: "fetched" },
      Unknown: { stay: "no worker has written" },
    },
    fetched: {
      Failed: { to: "refused" },
      Created: { to: "writing", data: (_, event) => ({ attempt: event.attempt }) },
      Unknown: { stay: "a worker cannot start before the write marker commits" },
    },
    writing: {
      Created: { stay: "a resumed worker or a retry keeps the first attempt" },
      Failed: [
        {
          if: "the first attempt refused",
          when: (state, event) => event.unchanged && state.attempt === event.attempt,
          to: "fetched",
        },
        { stay: "only a refusal from the first worker can clear the write marker" },
      ],
      Unknown: { stay: "keep the volume blocked and the safety backup pinned" },
      Verified: { to: "replaced" },
    },
    refused: {},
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
  const next: Pick<Machine.Tagged, "_tag"> = move._tag === "Stayed" ? state : move.next;
  const expected = (value: typeof next): value is Extract<Machine.State<M>, { _tag: T }> =>
    tags.some((tag) => value._tag === tag);
  if (!expected(next))
    return yield* Effect.die(`${machine.id} expected ${tags.join(" or ")}, got ${next._tag}`);
  return next;
});

export const StorePhase = Schema.Literals(["packed", "done"]);

const surveyed = { running: Schema.Boolean };
const saving = { unsaved: Unsaved };
const measured = { measured: Measured };
const copied = { source: CopySource };
/** The final states select how to store the copy. The store step owns upload and cleanup. */
export const Backup = Machine.define({
  id: "VolumeBackup",
  initial: "saving",
  states: {
    saving: {
      data: saving,
      about: "writers that may still owe a save",
      asks: Machine.question("save", { Surveyed: surveyed, Asked: saving, Measured: measured }),
    },
    measured: {
      data: measured,
      about: "the worker has its limits and exclusions",
      asks: Machine.question("copy", { Surveyed: surveyed, Copied: copied }),
    },
    copied: {
      data: copied,
      about: "the capture has its place in backup order",
      asks: Machine.question("store", {
        Inspect: {
          phase: Schema.NullOr(StorePhase),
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
    packing: { data: {}, about: "finish compression before uploading", final: true },
    streaming: { data: {}, about: "upload while the first archive grows", final: true },
    packed: { data: {}, about: "upload the complete archive", final: true },
    done: { data: {}, about: "the verified backup is recorded and scratch can go", final: true },
  },
  signals: {},
  on: {
    saving: {
      Surveyed: { stay: "a copy needs a measurement before a worker can run" },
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
          when: (_, event) => event.phase === "done",
          to: "done",
        },
        {
          if: "the archive is complete",
          when: (state, event) => event.phase === "packed" || state.source.snapshot === undefined,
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
    packing: {},
    streaming: {},
    packed: {},
    done: {},
  },
});
