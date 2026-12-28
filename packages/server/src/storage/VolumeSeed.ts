// The worker can report a missing optional path before it empties the volume.
// On retry that leaves any partial files from the earlier copy in place.
const missing = (retry: boolean) => (retry ? "partial" : "skipped");

interface Copy {
  readonly _tag: "copying";
  readonly retry: boolean;
}

export const inspect = (before: "started" | undefined, declared: boolean) => {
  const retry = before === "started";
  return declared ? ({ _tag: "copying", retry } as const) : ({ _tag: missing(retry) } as const);
};

export const finish = (copy: Copy, seeded: boolean) => (seeded ? "done" : missing(copy.retry));
