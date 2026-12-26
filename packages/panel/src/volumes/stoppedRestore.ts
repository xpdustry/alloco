import type { Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import type { Query } from "effect/ui";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import type { GetOperation } from "../api/sharedQueries.ts";

/** Null while the restore still runs, as the node marks a volume before the first file changes. */
export const stoppedRestore = (
  { incomplete }: Runtime.Volume,
  read: Query.Result<typeof GetOperation>,
) => {
  if (incomplete === undefined) return null;
  const operation = retainedQueryValue(read)?.operation ?? null;
  const hidden = incomplete.operation !== null && operation === null;
  if (operation?.state === "running" || (hidden && !AsyncResult.isFailure(read))) return null;
  return {
    ...incomplete,
    title: hidden ? "A restore has not finished" : "A restore stopped halfway",
    operationId: operation?.id ?? null,
    /** Its operation still holds the volume, so another restore would be refused. */
    waits: operation?.state === "needs_attention",
  };
};
