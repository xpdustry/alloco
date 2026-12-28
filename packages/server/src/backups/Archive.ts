import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

const claim = [
  {
    if: "in use",
    when: (_: unknown, e: { pinned: boolean }) => e.pinned,
    stay: "a restore depends on the archive",
  },
  { to: "deleting" },
] as const;
const ended = { stay: "only a live upload can finish" };
const ignore = { stay: "the listing cannot change this record" };

const Archive = Machine.define({
  id: "BackupArchive",
  initial: "running",
  states: {
    running: { data: {}, about: "an upload owns the object", waits: "upload completion" },
    done: { data: {}, about: "the archive can be restored", waits: "listing or deletion" },
    missing: { data: {}, about: "the destination lost the archive", waits: "listing or deletion" },
    failed: { data: {}, about: "the upload failed", waits: "deletion" },
    deleting: {
      data: {},
      about: "a sweep can finish removing the object",
      waits: "object removal",
    },
  },
  signals: {
    Finish: { stored: Schema.Boolean },
    Delete: { pinned: Schema.Boolean },
    Lost: { reading: Schema.Boolean },
    Found: {},
  },
  on: {
    running: {
      Finish: [{ if: "stored", when: (_, e) => e.stored, to: "done" }, { to: "failed" }],
      Delete: { stay: "still being written" },
      Lost: ignore,
      Found: ignore,
    },
    done: {
      Finish: ended,
      Delete: claim,
      Lost: [
        {
          if: "restore in progress",
          when: (_, e) => e.reading,
          stay: "a restore reads the archive",
        },
        { to: "missing" },
      ],
      Found: ignore,
    },
    missing: { Finish: ended, Delete: claim, Lost: ignore, Found: { to: "done" } },
    failed: { Finish: ended, Delete: claim, Lost: ignore, Found: ignore },
    deleting: { Finish: ended, Delete: claim, Lost: ignore, Found: ignore },
  },
});

export type State = Machine.State<typeof Archive>["_tag"];

export const finished = (stored: boolean) =>
  Archive.transition({ _tag: "running" }, { _tag: "Finish", stored, at: 0 })._tag;

export const canDelete = (state: State, pinned: boolean) => {
  const move = Archive.decide({ _tag: state }, { _tag: "Delete", pinned, at: 0 });
  return move._tag === "Moved" && move.next._tag === "deleting";
};

export const listed = (state: State, present: boolean, reading: boolean) => {
  const next = Archive.transition(
    { _tag: state },
    present ? { _tag: "Found", at: 0 } : { _tag: "Lost", reading, at: 0 },
  );
  return next._tag !== state && (next._tag === "done" || next._tag === "missing")
    ? next._tag
    : null;
};
