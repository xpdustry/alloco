import { Fragment } from "react";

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

const counted = (count: number, one: string, many: string) =>
  `${count} more ${count === 1 ? one : many}`;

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
  const summary = labels.join(" + ");
  return more > 0 ? `${summary} and ${counted(more, "area", "areas")}` : summary;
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
  /** The token inherits the owner's permissions on each request. */
  readonly followsOwner?: boolean;
  readonly all?: boolean;
}) {
  if (followsOwner) {
    return (
      <span className="text-xs">
        {FOLLOWS_OWNER}
        {all ? (
          <span className="block text-muted-foreground">
            This token follows changes to your permissions until it expires or is revoked.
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
    // Two lines at most, so a row keeps its height; the token's page lists every grant.
    const shown = scopes.slice(0, 2);
    const rest = scopes.length - shown.length;
    return (
      <span className="grid min-w-0 grid-cols-grant-summary items-center gap-x-3 gap-y-0.5 text-xs">
        {shown.map((entry, index) => (
          <Fragment key={entry.scope}>
            <span className="truncate text-muted-foreground">
              {entry.scope === NODE_HOME ? "Node" : entry.place}
            </span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate">{entry.summary}</span>
              {rest > 0 && index === shown.length - 1 ? (
                <span className="shrink-0 text-muted-foreground">
                  +{rest} {rest === 1 ? "place" : "places"}
                </span>
              ) : null}
            </span>
          </Fragment>
        ))}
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
