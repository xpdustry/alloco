import type { Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import type { Query } from "effect/ui";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import type { GetOperation } from "../api/sharedQueries.ts";
import { problemOf } from "../ui/problem.ts";

/** Null while the restore still runs, as the node marks a volume before the first file changes. */
export const stoppedRestore = (
  { incomplete }: Runtime.Volume,
  read: Query.Result<typeof GetOperation>,
) => {
  if (incomplete === undefined) return null;
  const operation = retainedQueryValue(read)?.operation ?? null;
  const waits = incomplete.held && operation?.state === "needs_attention";
  const hidden = incomplete.held && operation === null;
  if (incomplete.held && !waits && !(hidden && AsyncResult.isFailure(read))) return null;
  const status = AsyncResult.isFailure(read) ? problemOf(read.cause).status : null;
  return {
    ...incomplete,
    title: hidden ? "A restore has not finished" : "A restore stopped halfway",
    operationId: operation?.id ?? null,
    /** It still holds the volume, and this person may not read it. */
    hidden: hidden
      ? status === 403 || status === 404
        ? "Ask someone who can see the project's activity to finish it."
        : "Reload the page to see what the restore is doing."
      : null,
    /** Its operation still holds the volume, so another restore would be refused. */
    waits,
  };
};
