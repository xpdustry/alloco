import type { Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";

/** The steps of a check, one per line. */
export const stepsOf = (check: Pick<Catalog.NodeHealthCheck, "fix"> | undefined) =>
  Arr.join(
    Arr.map(check?.fix ?? [], (step) => ("command" in step ? step.command : step.text)),
    "\n",
  );
