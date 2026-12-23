import { BuiltInRoles, Permissions, Places } from "@alloco/contract/pure";
import { Box, Building2, ChevronRight, Folder, Server } from "lucide-react";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { GrantMenu } from "./GrantMenu.tsx";
import {
  bringing,
  type Grant,
  grantsOf,
  heldBy,
  moreInside,
  type Names,
  type Person,
  type Place,
  placesFor,
  scopeOf,
  sourcesOn,
} from "./nearest.ts";
import { GROUP_IDS, isFloor } from "./outline.ts";
import { PermissionOutline } from "./PermissionOutline.tsx";
import { RoleIcon } from "./RoleAccess.tsx";
import { homeTargets, NODE_HOME, rolePath } from "./roles.ts";

type Permission = Permissions.PermissionId;

export const KIND: Readonly<Record<Place["kind"], string>> = {
  node: "node",
  org: "organisation",
  project: "project",
  unit: "server",
};

const GLYPHS = { node: Server, org: Building2, project: Folder, unit: Box } as const;

/** A place by name, or by ID where the reader cannot see its name. */
export const nameIn = (names: Names, scope: string) =>
  names(scope) ?? scope.slice(scope.indexOf(":") + 1);

export const roleName = (grant: Grant) => grant.role?.name ?? "Custom role";

/** A grant as a row ends with it: its role, and where, unless that is `at`. */
export const grantPhrase = (grant: Grant, at: string, names: Names) =>
  grant.scope === at
    ? `${roleName(grant)} here`
    : `${roleName(grant)} on ${nameIn(names, grant.scope)}`;

export function GrantRole({ grant }: { readonly grant: Grant }) {
  return (
    <RoleIcon
      id={grant.membership.roleId}
      className={cn(
        "size-3.5 shrink-0",
        grant.membership.roleId === BuiltInRoles.OWNER_ROLE_ID
          ? "text-chart-1"
          : "text-muted-foreground",
      )}
    />
  );
}

/** A grant's role by icon and name, leading to it for whoever may read the roles of where it is held. */
function RoleName({ grant }: { readonly grant: Grant }) {
  const home = grant.place.kind === "node" ? NODE_HOME : grant.place.org;
  const read = useCapability({ action: "role.list", targets: homeTargets(home) });
  // A role the list does not name is gone: there is nothing to open.
  if (grant.role === undefined || !read.allowed) {
    return (
      <>
        <GrantRole grant={grant} />
        <span className="min-w-0 wrap-anywhere">{roleName(grant)}</span>
      </>
    );
  }
  // Under its place on a narrow screen, it answers a finger over its own row, never the next one's.
  return (
    <Link
      to={rolePath(home, grant.membership.roleId)}
      className="group/role touch-pad flex min-w-0 items-center gap-1.5 rounded-sm focus-ring @max-md/person:pointer-coarse:-mt-6 @max-md/person:pointer-coarse:-mb-1 @max-md/person:pointer-coarse:pt-6 @max-md/person:pointer-coarse:pb-1"
    >
      <GrantRole grant={grant} />
      <span className="min-w-0 wrap-anywhere underline-offset-2 group-hover/role:underline">
        {roleName(grant)}
      </span>
      <ChevronRight aria-hidden className="-ml-1 size-3.5 shrink-0 text-muted-foreground" />
    </Link>
  );
}

/** Past this many, the places are counted: the grants above name each of them. */
const NAMED = 3;

const placesPhrase = (places: ReadonlyArray<string>) => {
  if (places.length > NAMED + 1)
    return `${places.slice(0, NAMED).join(", ")} and ${places.length - NAMED} more places`;
  return places.length < 2
    ? places.join("")
    : `${places.slice(0, -1).join(", ")} and ${places.at(-1) ?? ""}`;
};

const NOTE = "text-xs text-pretty text-muted-foreground";

/**
 * One person opened: where they were added, each grant with what may be done to it, then what all
 * of it comes to on the place, or on each part they hold of it.
 */
export function PersonAccess({
  person,
  target,
  here,
  names,
  named,
  me,
  can = null,
  recipesOnly = false,
}: {
  readonly person: Person;
  readonly target: Place;
  readonly here: string;
  readonly names: Names;
  readonly named: Schemas["MembershipList"]["roles"];
  readonly me: string | undefined;
  /** What the list was asked who can do: shown wherever they can, whatever was folded before. */
  readonly can?: Permission | null;
  /** The organisation only runs recipes: some of what is held does nothing here. */
  readonly recipesOnly?: boolean;
}) {
  const grants = grantsOf(person);
  // On the node, what someone holds inside an organisation is that organisation's to show.
  const shown =
    target.kind === "node" && person.reaching.length === 0 ? [] : placesFor(person, target, can);
  const more = moreInside(person)
    .filter((scope) => !shown.some((place) => scopeOf(place) === scope))
    .map((scope) => nameIn(names, scope));
  return (
    <div className="@container/person flex min-w-0 flex-col gap-5">
      <div className="text-sm">
        <p className={NOTE}>
          Added in {grants.length} {grants.length === 1 ? "place" : "places"}
        </p>
        <ul aria-label={`Where ${person.person.username} was added`}>
          {grants.map((grant) => {
            const Glyph = GLYPHS[grant.place.kind];
            return (
              <li
                key={grant.membership.id}
                className="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11"
              >
                <Glyph aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 py-1">
                  <span className="min-w-0 font-medium wrap-anywhere">
                    {grant.scope === "node" ? "This node" : nameIn(names, grant.scope)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {grant.scope === here ? "here" : KIND[grant.place.kind]}
                  </span>
                  {/* A long role goes under a long place on a narrow screen, rather than squeeze it. */}
                  <span className="flex min-w-0 items-center gap-1.5 text-xs @max-md/person:basis-full @md/person:ml-auto">
                    <RoleName grant={grant} />
                  </span>
                </span>
                <GrantMenu grant={grant} named={named} me={me} />
              </li>
            );
          })}
        </ul>
      </div>
      {person.person.disabled ? (
        <p className={NOTE}>
          {person.person.username}&apos;s account is disabled: they can do nothing until it is
          enabled again.
        </p>
      ) : shown.length === 0 ? (
        <p className={NOTE}>
          Nothing on the node itself: all they hold is in the places listed above.
        </p>
      ) : (
        shown.map((place, index) => (
          <Holds
            key={scopeOf(place)}
            can={can}
            last={index === shown.length - 1}
            person={person}
            place={place}
            here={here}
            names={names}
            recipesOnly={recipesOnly && place.kind !== "node"}
            more={scopeOf(place) === here ? more : []}
          />
        ))
      )}
    </div>
  );
}

/**
 * What someone holds on one place, as the role editor draws it, each permission with its source:
 * only what they hold, until asked for all there is to hold there.
 */
function Holds({
  can,
  last,
  person,
  place,
  here,
  names,
  recipesOnly,
  more,
}: {
  readonly can: Permission | null;
  /** The last place shown: what any access brings is said once, under it. */
  readonly last: boolean;
  readonly person: Person;
  readonly place: Place;
  readonly here: string;
  readonly names: Names;
  readonly recipesOnly: boolean;
  /** The places inside this one where they hold more than what is counted here, by name. */
  readonly more: ReadonlyArray<string>;
}) {
  const [all, setAll] = useState(false);
  const scope = scopeOf(place);
  const onNode = place.kind === "node";
  // Only what can work here and was given: nothing of the node off it, no creating projects on a
  // server, and not what any access brings.
  const listed = (id: Permission) => !isFloor(id) && Places.reaches(id, place.kind);
  const held = heldBy(grantsOf(person), place);
  const sources = sourcesOn(person, place);
  const [single] = sources.length === 1 ? sources : [];
  const total = Permissions.PERMISSION_IDS.filter(listed).length;
  const count = [...held].filter(listed).length;
  const name =
    scope === here ? (onNode ? "this node" : `this ${KIND[place.kind]}`) : nameIn(names, scope);
  // Held, yet refused to everyone here: said once, and marked on each row it touches.
  const refused = recipesOnly && [...held].some((id) => Permissions.RECIPES_ONLY_REFUSED.has(id));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-h-8 items-center gap-2 text-sm text-muted-foreground">
        <p className="min-w-0 flex-1 wrap-anywhere">
          <span className="font-medium text-foreground tabular-nums">
            {count} of {total}
          </span>{" "}
          on {name}
          {single === undefined ? null : (
            <>
              , all through{" "}
              <span className="text-foreground">{grantPhrase(single, here, names)}</span>
            </>
          )}
        </p>
        {count === total ? null : (
          <Button size="toolbar" className="touch-target shrink-0" onClick={() => setAll(!all)}>
            {all ? "Show held only" : "Show all"}
          </Button>
        )}
      </div>
      {more.length === 0 ? null : (
        <p className={cn(NOTE, "wrap-anywhere")}>
          They hold more on {placesPhrase(more)}, through their{" "}
          {more.length === 1 ? "role" : "roles"} there.
        </p>
      )}
      {refused ? (
        <p className={NOTE}>
          This organisation runs recipes only, so nobody can run commands, custom servers or builds
          here yet.
        </p>
      ) : null}
      <PermissionOutline
        // Asked anew who can, what they were found by shows even in a group folded before.
        key={can ?? "any"}
        label={`What ${person.person.username} holds on ${name}`}
        held={held}
        elsewhere={held.size > 0}
        groups={GROUP_IDS}
        floor={last ? "noted" : "hidden"}
        heldOnly={!all}
        listed={listed}
        scope={scope}
        blocked={(id) =>
          refused && held.has(id) && Permissions.RECIPES_ONLY_REFUSED.has(id)
            ? "Recipes only"
            : null
        }
        through={
          single === undefined
            ? (id) =>
                bringing(person, id, place)
                  .map((grant) => grantPhrase(grant, here, names))
                  .join(", ")
            : undefined
        }
        flush
      />
    </div>
  );
}
