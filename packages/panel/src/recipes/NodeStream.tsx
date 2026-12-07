import type { Schemas } from "../api/client.ts";
import { Stream } from "../navigation/Stream.tsx";

export function NodeStream({
  me,
  cursor,
}: {
  readonly me: Schemas["Me"];
  readonly cursor: string | undefined;
}) {
  if (!me.person.nodeAdmin || cursor === undefined) return null;
  return <Stream key="node" scope="node" cursor={cursor} />;
}
