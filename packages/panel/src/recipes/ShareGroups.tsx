import type { Schemas } from "../api/client.ts";
import { Badge } from "../ui/Badge.tsx";

export function ShareGroups({
  groups,
  empty = "None",
}: {
  readonly groups: ReadonlyArray<Schemas["ShareGroup"]>;
  readonly empty?: string;
}) {
  if (groups.length === 0) return <span className="text-muted-foreground">{empty}</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {groups.map((group) => (
        <Badge key={group.name} tone="outline" className="font-mono">
          {group.name}:{group.gid}
        </Badge>
      ))}
    </span>
  );
}
