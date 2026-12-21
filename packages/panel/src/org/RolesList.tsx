import { BuiltInRoles } from "@alloco/contract/pure";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { flipIn } from "../ui/flipIn.ts";
import { FoldGlyph } from "../ui/FoldGlyph.tsx";
import { SectionBand } from "./FoldSection.tsx";
import { GROUP_IDS, inView, isFloor, type Permission, settled, tallyOf } from "./outline.ts";
import { PermissionOutline } from "./PermissionOutline.tsx";
import { RoleIcon } from "./RoleAccess.tsx";
import {
  catalogOf,
  type Holding,
  homeScope,
  homeTargets,
  listedIn,
  ORG_ROLES,
  type RoleHome,
  splitRoles,
} from "./roles.ts";

type Role = Schemas["Role"];

/** Each role as the filter finds it: by name, or by what it holds. Without a filter, by name. */
export interface Found {
  readonly role: Role;
  readonly by: "name" | "permission";
}

/**
 * What a role's row counts out of: what its catalog can give, an organisation's for one of its
 * built-ins on the node too. The floor comes with any role, so it is no choice and not counted.
 */
const countedIn = (role: Role, home: RoleHome) => {
  const listed = listedIn(catalogOf(role.id, home));
  return (id: Permission) => !isFloor(id) && listed(id);
};

/** What a role's row lists here: what it holds. */
const holdsOf = (role: Role, home: RoleHome) => {
  const held = settled(role.permissions, true);
  const counted = countedIn(role, home);
  return (id: Permission) => counted(id) && held.has(id);
};

/** The roles a filter keeps, in the order given. */
export const findIn = (
  roles: ReadonlyArray<Role>,
  home: RoleHome,
  query: string,
): ReadonlyArray<Found> => {
  const wanted = query.trim().toLowerCase();
  return roles.flatMap((role): ReadonlyArray<Found> => {
    if (role.name.toLowerCase().includes(wanted)) return [{ role, by: "name" }];
    const holds = holdsOf(role, home);
    return GROUP_IDS.some((group) => inView(group, holds, wanted, homeScope(home)).length > 0)
      ? [{ role, by: "permission" }]
      : [];
  });
};

/** What the node's list says under the organisations' built-ins. */
const ORG_ROLES_NOTE =
  "Given on the node, these apply in every organisation. They give no control of the node itself.";

/**
 * The roles of a place its filter keeps, one row each in the order given: on the node, under its
 * own and the organisations' headings. A row unfolds onto what the role holds, and its button
 * opens the role, to edit or to read. The filter finds roles by name or by a permission they
 * hold; found by a permission, a role unfolds onto the rows that match.
 */
export function RolesList({
  home,
  roles: all,
  found,
  query,
  members,
  onOpen,
}: {
  readonly home: RoleHome;
  readonly roles: ReadonlyArray<Role>;
  /** Those of `roles` the filter keeps, in the order they show. */
  readonly found: ReadonlyArray<Found>;
  readonly query: string;
  /** Who holds each role, once known. */
  readonly members: ReadonlyMap<string, Holding> | undefined;
  readonly onOpen: (role: Role) => void;
}) {
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  // Roles the filter unfolded and someone folded again: forgotten as the filter changes.
  const [shut, setShut] = useState<{
    readonly under: string;
    readonly roles: ReadonlySet<string>;
  }>({ under: query, roles: new Set() });
  if (shut.under !== query) setShut({ under: query, roles: new Set() });
  if (found.length === 0) {
    return (
      <EmptyState
        icon="search"
        title={`No role or permission matches “${query.trim()}”`}
        className="py-8"
      />
    );
  }
  const everyone = splitRoles(all, (role) => role.id, home);
  return splitRoles(found, (each) => each.role.id, home).map(({ group, roles }) => (
    <section key={group ?? "all"} aria-label={group ?? "Roles"} className="not-first:border-t">
      {group === null ? null : (
        <SectionBand
          label={group}
          kept={roles.length}
          total={everyone.find((each) => each.group === group)?.roles.length ?? roles.length}
        >
          {group === ORG_ROLES ? ORG_ROLES_NOTE : undefined}
        </SectionBand>
      )}
      <ul
        aria-label={group ?? "Roles"}
        className={cn("divide-y divide-border/60", group !== null && "border-t border-border/60")}
      >
        {roles.map(({ role, by }) => {
          const filtered = by === "permission";
          return (
            <RoleItem
              key={role.id}
              home={home}
              role={role}
              open={filtered ? !shut.roles.has(role.id) : unfolded.has(role.id)}
              query={filtered ? query : ""}
              members={members?.get(role.id)?.people ?? (members === undefined ? undefined : 0)}
              onFold={() =>
                filtered
                  ? setShut({ under: query, roles: flipIn(shut.roles, role.id) })
                  : setUnfolded(flipIn(unfolded, role.id))
              }
              onOpen={() => onOpen(role)}
            />
          );
        })}
      </ul>
    </section>
  ));
}

/** One role: its row folds onto what it holds, and its button opens it. */
function RoleItem({
  home,
  role,
  open,
  query,
  members,
  onFold,
  onOpen,
}: {
  readonly home: RoleHome;
  readonly role: Role;
  readonly open: boolean;
  /** Found by what it holds: only the rows that match show. */
  readonly query: string;
  readonly members: number | undefined;
  readonly onFold: () => void;
  readonly onOpen: () => void;
}) {
  const given = new Set(role.permissions);
  const counted = countedIn(role, home);
  const tally = tallyOf(settled(given, true), counted, true);
  return (
    <Disclosure.Root render={<li />} open={open} onOpenChange={onFold}>
      <div className="relative flex items-center gap-2 px-4 py-2.5 transition-colors hover:bg-accent/40 @md:gap-3">
        <Disclosure.Trigger className="group flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset @md:gap-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted/50 text-muted-foreground @md:size-9">
            <RoleIcon
              id={role.id}
              className={cn("size-4.5", role.id === BuiltInRoles.OWNER_ROLE_ID && "text-chart-1")}
            />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="min-w-0 text-sm font-medium wrap-anywhere">{role.name}</span>
              {role.builtIn ? (
                <Badge className="hidden @md:inline-flex" tone="outline">
                  Built-in
                </Badge>
              ) : null}
            </span>
            <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground tabular-nums @md:gap-x-2.5">
              <span>
                {tally.held} of {tally.total} permissions
              </span>
              {members === undefined ? null : (
                <span>
                  {members === 0 ? "No" : members} {members === 1 ? "member" : "members"}
                </span>
              )}
            </span>
          </span>
          <FoldGlyph />
        </Disclosure.Trigger>
        <OpenButton home={home} role={role} onOpen={onOpen} />
      </div>
      <Disclosure.Panel className="border-t border-border/60 bg-background/40 px-4 py-3 @xl:pl-16">
        <PermissionOutline
          label={`What ${role.name} gives`}
          held={given}
          elsewhere
          floor="hidden"
          listed={counted}
          scope={homeScope(home)}
          heldOnly
          query={query}
          flush
        />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

/** Opens a role: to edit, one of the place's own its viewer may change, else to read. */
function OpenButton({
  home,
  role,
  onOpen,
}: {
  readonly home: RoleHome;
  readonly role: Role;
  readonly onOpen: () => void;
}) {
  const gate = useCapability(
    role.builtIn
      ? null
      : { action: "role.update", targets: { ...homeTargets(home), role: role.id } },
  );
  const edits = !role.builtIn && gate.allowed;
  return (
    <Button
      size="sm"
      aria-label={edits ? `Edit ${role.name}` : `Details of ${role.name}`}
      // One width whatever it says, so the arrows before it stand in one column.
      className="relative w-16"
      onClick={onOpen}
    >
      {edits ? "Edit" : "Details"}
    </Button>
  );
}
