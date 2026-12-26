import type { Catalog } from "@alloco/contract";
import * as Arr from "effect/Array";

/** The steps of a check, one per line. */
export const stepsOf = (check: Pick<Catalog.NodeHealthCheck, "fix"> | undefined) =>
  Arr.join(
    Arr.flatMap(check?.fix ?? [], (step) => {
      if ("command" in step) return [step.command];
      if ("path" in step) return [`${step.name}: ${step.path}`];
      if ("choices" in step) return step.choices;
      return ["heading" in step ? step.heading : step.text];
    }),
    "\n",
  );
