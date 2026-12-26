import type { Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import type { Query } from "effect/ui";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import type { GetOperation } from "../api/sharedQueries.ts";

type Incomplete = NonNullable<Runtime.Volume["incomplete"]>;

const INSTALLS: Readonly<Record<string, string>> = {
  "unit.reinstall": "reinstall",
  "unit.update": "update",
};

/** Null while the write still runs, as the node marks a volume before the first file changes. */
export const stoppedWrite = (incomplete: Incomplete, read: Query.Result<typeof GetOperation>) => {
  const operation = retainedQueryValue(read)?.operation ?? null;
  const hidden = incomplete.operation !== null && operation === null;
  if (operation?.state === "running" || (hidden && !AsyncResult.isFailure(read))) return null;
  const what =
    incomplete.kind === "restore" ? "restore" : (INSTALLS[operation?.kind ?? ""] ?? "install");
  const article = what === "install" || what === "update" ? "An" : "A";
  return {
    what,
    title: `${article} ${what} ${hidden ? "has not finished" : "stopped halfway"}`,
    operationId: operation?.id ?? null,
    /** Its operation still holds the volume, so a restore would be refused. */
    waits: operation?.state === "needs_attention",
  };
};
