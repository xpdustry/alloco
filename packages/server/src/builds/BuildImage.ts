import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

import type { Outcome } from "./BuildLifecycle.ts";

export const LOST = "Alloco restarted while it received the built image. Run the build again.";

// A builder may still be using the prepared cache. Its pipe delivers each byte only once.
export const Checkpoint = Schema.Struct({
  attempt: Schema.Int,
  image: Schema.Literals(["expected", "arriving"]),
});

const lost = { to: "lost" } as const;
const ended = { stay: "receipt ended" } as const;
const closed = { Resume: ended, FirstByte: ended, Loaded: ended };

const Receipt = Machine.define({
  id: "BuildImage",
  initial: "expected",
  states: {
    expected: { data: {}, about: "the cache is ready", waits: "first byte" },
    arriving: { data: {}, about: "the pipe has been read", waits: "engine and builder digests" },
    lost: { data: {}, about: "the image cannot be recovered", final: true },
    mismatch: { data: {}, about: "the engine loaded another image", final: true },
    verified: { data: {}, about: "the build may succeed", final: true },
  },
  signals: {
    Resume: {},
    FirstByte: {},
    Loaded: { exported: Schema.String, loaded: Schema.String },
  },
  on: {
    expected: {
      Resume: { stay: "reuse the cache and reconnect to the builder" },
      FirstByte: { to: "arriving" },
      Loaded: lost,
    },
    arriving: {
      Resume: lost,
      FirstByte: { impossible: "the stream has already started" },
      Loaded: [
        { if: "same image", when: (_, e) => e.exported === e.loaded, to: "verified" },
        { to: "mismatch" },
      ],
    },
    lost: closed,
    mismatch: closed,
    verified: closed,
  },
});

export const begin = (saved: typeof Checkpoint.Type | undefined, attempt: number) =>
  saved?.attempt === attempt
    ? Receipt.transition({ _tag: saved.image }, { _tag: "Resume", at: 0 })._tag
    : "prepare";

export const firstByte = (attempt: number): typeof Checkpoint.Type => {
  const image = Receipt.transition({ _tag: "expected" }, { _tag: "FirstByte", at: 0 })._tag;
  if (image !== "arriving") throw new Error("Missing first-byte checkpoint");
  return { attempt, image };
};

export const verify = (bytes: number, exported: string, loaded: string): Outcome => {
  const phase = Receipt.transition(
    { _tag: bytes === 0 ? "expected" : "arriving" },
    { _tag: "Loaded", at: 0, exported, loaded },
  )._tag;
  if (phase === "verified") return { outcome: "succeeded", imageId: loaded, imageBytes: bytes };
  return {
    outcome: "failed",
    error:
      phase === "lost"
        ? "The engine read no bytes from the built image. Run the build again."
        : `BuildKit exported ${exported}, and the engine loaded ${loaded}.`,
  };
};
