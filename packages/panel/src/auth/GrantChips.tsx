import type { Schemas } from "../api/client.ts";
import {
  type Category,
  categoriesOf,
  LEVELS,
  LEVEL_LABELS,
  type Level,
  NODE_HOME,
} from "../org/grid.ts";
import { Badge } from "../ui/Badge.tsx";
import { isLevelGrant, placeLabel, sortGrants } from "./grants.ts";
import type { GrantDirectory } from "./useGrantDirectory.ts";

const CATEGORY_LABELS = new Map(categoriesOf(NODE_HOME).map((each) => [each.id, each.label]));

export const categoryLabel = (category: Category) => CATEGORY_LABELS.get(category) ?? category;

/** `Data write`: one level grant's category and level. */
export const levelText = (grant: { readonly category: Category; readonly level: Level }) =>
  `${categoryLabel(grant.category)} ${LEVEL_LABELS[grant.level].toLowerCase()}`;

// A category at Full does not imply Full access to the whole scope.
const summaryOf = (
  directory: GrantDirectory,
  scope: string,
  entries: ReadonlyArray<Schemas["TokenGrant"]>,
) => {
  const role = entries.find((grant) => "roleId" in grant);
  const levels = entries
    .filter(isLevelGrant)
    .sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level));
  const top = levels[0];
  const labels = [];
  if (role) labels.push(directory.roleName(scope, role.roleId));
  if (top)
    labels.push(
      scope === NODE_HOME && top.category === "node" ? LEVEL_LABELS[top.level] : levelText(top),
    );
  const more = entries.length - labels.length;
  return labels.join(" + ") + (more > 0 ? ` +${more}` : "");
};

/** What a token that follows its owner may do, wherever its grants would show. */
const FOLLOWS_OWNER = "Same as your account";

/** Keep levels grouped by scope. A token can have both a role and individual grants there. */
export function GrantChips({
  directory,
  grants,
  followsOwner = false,
  all = false,
}: {
  readonly directory: GrantDirectory;
  readonly grants: ReadonlyArray<Schemas["TokenGrant"]>;
  /** The token holds no grants and may do whatever its owner may do. */
  readonly followsOwner?: boolean;
  readonly all?: boolean;
}) {
  if (followsOwner) {
    return (
      <span className="text-xs">
        {FOLLOWS_OWNER}
        {all ? (
          <span className="block text-muted-foreground">
            It can do nearly everything you can, as your access stands, until it expires.
          </span>
        ) : null}
      </span>
    );
  }
  if (grants.length === 0) {
    return <span className="text-xs text-muted-foreground">None</span>;
  }
  const byScope = Map.groupBy(sortGrants(directory.places, grants), (grant) => grant.scope);
  const scopes = [...byScope].map(([scope, entries]) => ({
    scope,
    summary: summaryOf(directory, scope, entries),
    place: placeLabel(directory.places, scope),
    grants: entries.map((grant) => ({
      key: "roleId" in grant ? grant.roleId : grant.category,
      label: "roleId" in grant ? directory.roleName(scope, grant.roleId) : levelText(grant),
    })),
  }));
  if (!all) {
    return (
      <span className="flex min-w-0 flex-col gap-0.5 text-xs">
        {scopes.slice(0, 2).map((entry) => (
          <span key={entry.scope} className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-muted-foreground">
              {entry.scope === NODE_HOME ? "Node" : entry.place}
            </span>
            <span className="max-w-3/5 shrink-0 truncate">{entry.summary}</span>
          </span>
        ))}
        {scopes.length > 2 ? (
          <span className="text-muted-foreground">+{scopes.length - 2} more</span>
        ) : null}
      </span>
    );
  }
  return (
    <dl className="@container divide-y">
      {scopes.map((entry) => (
        <div
          key={entry.scope}
          className="flex flex-col gap-2 py-2 first:pt-0 last:pb-0 @lg:flex-row"
        >
          <dt className="text-sm font-medium wrap-anywhere @lg:w-1/3">{entry.place}</dt>
          <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {entry.grants.map((grant) => (
              <Badge
                key={grant.key}
                tone="outline"
                className="h-auto max-w-full py-0.5 wrap-anywhere whitespace-normal"
              >
                {grant.label}
              </Badge>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  );
}
