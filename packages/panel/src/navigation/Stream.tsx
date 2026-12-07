import { useState } from "react";

import { useEventStream } from "../api/events.ts";

/** Opens scope's SSE stream after cursor once; key this component on scope. */
export function Stream({ scope, cursor }: { readonly scope: string; readonly cursor: string }) {
  const [after] = useState(cursor);
  useEventStream(scope, after);
  return null;
}
