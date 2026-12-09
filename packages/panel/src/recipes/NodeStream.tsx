import type { Schemas } from "../api/client.ts";
import { holdsOnNode } from "../navigation/me.ts";
import { Stream } from "../navigation/Stream.tsx";

export function NodeStream({
  me,
  cursor,
}: {
  readonly me: Schemas["Me"];
  readonly cursor: string | undefined;
}) {
  if (!holdsOnNode(me, "node", "read") || cursor === undefined) return null;
  return <Stream key="node" scope="node" cursor={cursor} />;
}
