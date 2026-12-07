import type { Schemas } from "../api/client.ts";
import { Badge } from "../ui/Badge.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { placeLabel, sortGrants } from "./grants.ts";
import type { GrantDirectory } from "./useGrantDirectory.ts";

const SHOWN = 3;

export function GrantChips({
  directory,
  grants,
}: {
  readonly directory: GrantDirectory;
  readonly grants: ReadonlyArray<Schemas["TokenGrant"]>;
}) {
  if (grants.length === 0) {
    return <span className="text-xs text-muted-foreground">None (approval required)</span>;
  }
  const all = sortGrants(directory.places, grants).map((grant) => ({
    scope: grant.scope,
    place: placeLabel(directory.places, grant.scope),
    role: directory.roleName(grant.scope, grant.roleId),
  }));
  const shown = all.slice(0, all.length > SHOWN ? SHOWN - 1 : SHOWN);
  const rest = all.slice(shown.length);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {shown.map((grant) => (
        <Badge key={grant.scope} tone="outline" className="max-w-full gap-1.5">
          <span className="truncate">{grant.place}</span>
          <span className="text-muted-foreground">{grant.role}</span>
        </Badge>
      ))}
      {rest.length === 0 ? null : (
        <Tooltip
          content={
            <span className="flex flex-col gap-0.5">
              {rest.map((grant) => (
                <span key={grant.scope}>
                  {grant.place}: {grant.role}
                </span>
              ))}
            </span>
          }
        >
          <Badge tone="outline">+{rest.length}</Badge>
        </Tooltip>
      )}
    </span>
  );
}
