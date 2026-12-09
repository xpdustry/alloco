import type { Schemas } from "../api/client.ts";
import { type Category, categoriesOf, LEVEL_LABELS, type Level, NODE_HOME } from "../org/grid.ts";
import { Badge } from "../ui/Badge.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { placeLabel, sortGrants } from "./grants.ts";
import type { GrantDirectory } from "./useGrantDirectory.ts";

const SHOWN = 3;

const CATEGORY_LABELS = new Map(categoriesOf(NODE_HOME).map((each) => [each.id, each.label]));

export const categoryLabel = (category: Category) => CATEGORY_LABELS.get(category) ?? category;

/** `Data write`: one level grant's category and level. */
export const levelText = (grant: { readonly category: Category; readonly level: Level }) =>
  `${categoryLabel(grant.category)} ${LEVEL_LABELS[grant.level].toLowerCase()}`;

export function GrantChips({
  directory,
  grants,
  all = false,
}: {
  readonly directory: GrantDirectory;
  readonly grants: ReadonlyArray<Schemas["TokenGrant"]>;
  /** Shows every grant instead of folding the rest behind a count. */
  readonly all?: boolean;
}) {
  if (grants.length === 0) {
    return <span className="text-xs text-muted-foreground">None</span>;
  }
  const chips = sortGrants(directory.places, grants).map((grant) => ({
    key: "roleId" in grant ? grant.scope : `${grant.scope}:${grant.category}`,
    place: placeLabel(directory.places, grant.scope),
    what: "roleId" in grant ? directory.roleName(grant.scope, grant.roleId) : levelText(grant),
  }));
  const shown = all ? chips : chips.slice(0, chips.length > SHOWN ? SHOWN - 1 : SHOWN);
  const rest = chips.slice(shown.length);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {shown.map((chip) => (
        <Badge key={chip.key} tone="outline" className="max-w-full gap-1.5">
          <span className="truncate">{chip.place}</span>
          <span className="text-muted-foreground">{chip.what}</span>
        </Badge>
      ))}
      {rest.length === 0 ? null : (
        <Tooltip
          content={
            <span className="flex flex-col gap-0.5">
              {rest.map((chip) => (
                <span key={chip.key}>
                  {chip.place}: {chip.what}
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
