import { BuiltInRoles } from "@alloco/contract/pure";
import { ChevronRight, PanelRightOpen, Pencil } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { flipIn } from "../ui/flipIn.ts";
import { QuickFilter } from "../ui/QuickFilter.tsx";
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
  found,
  query,
  onQuery,
  members,
  onOpen,
}: {
  readonly home: RoleHome;
  readonly found: ReadonlyArray<Found>;
  readonly query: string;
  readonly onQuery: (query: string) => void;
  /** Who holds each role, once known. */
  readonly members: ReadonlyMap<string, Holding> | undefined;
  readonly onOpen: (role: Role) => void;
}) {
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  // Roles the filter unfolded and someone folded again: forgotten as the filter changes.
  const [shut, setShut] = useState<ReadonlySet<string>>(new Set());
  return (
    <>
      <div className="flex items-center border-b px-4 py-2.5">
        <QuickFilter
          label="Find a role or permission"
          className="min-w-0 flex-1 @md:max-w-80"
          value={query}
          onChange={(next) => {
            onQuery(next);
            setShut(new Set());
          }}
        />
      </div>
      {found.length === 0 ? (
        <EmptyState
          icon="search"
          title={`No role or permission matches “${query.trim()}”`}
          className="py-8"
        />
      ) : (
        <div className="flex flex-col p-1.5">
          {splitRoles(found, (each) => each.role.id, home).map(({ group, roles }) => (
            <RoleGroup key={group ?? "all"} group={group}>
              {roles.map(({ role, by }) => {
                const filtered = by === "permission";
                return (
                  <RoleItem
                    key={role.id}
                    home={home}
                    role={role}
                    open={filtered ? !shut.has(role.id) : unfolded.has(role.id)}
                    query={filtered ? query : ""}
                    members={
                      members?.get(role.id)?.people ?? (members === undefined ? undefined : 0)
                    }
                    onFold={() =>
                      filtered
                        ? setShut(flipIn(shut, role.id))
                        : setUnfolded(flipIn(unfolded, role.id))
                    }
                    onOpen={() => onOpen(role)}
                  />
                );
              })}
            </RoleGroup>
          ))}
        </div>
      )}
    </>
  );
}

/** One heading's roles: a list of its own, named by its heading. Unheaded, simply the roles. */
function RoleGroup({
  group,
  children,
}: {
  readonly group: string | null;
  readonly children: ReactNode;
}) {
  const id = useId();
  if (group === null) {
    return (
      <ul aria-label="Roles" className="flex flex-col">
        {children}
      </ul>
    );
  }
  return (
    <section aria-labelledby={id} className="flex flex-col not-first:mt-3">
      <h3 id={id} className="px-2 pt-1 text-xs font-medium text-muted-foreground">
        {group}
      </h3>
      {group === ORG_ROLES ? (
        <p className="px-2 text-xs text-muted-foreground">{ORG_ROLES_NOTE}</p>
      ) : null}
      <ul aria-labelledby={id} className="mt-1 flex flex-col">
        {children}
      </ul>
    </section>
  );
}

const TEXT = "min-w-0 py-1.5 text-sm leading-5 pointer-coarse:py-3";
const ROW =
  "flex min-h-8 min-w-0 flex-1 cursor-pointer items-stretch gap-1 rounded-md pr-2 text-left focus-ring-inset pointer-coarse:min-h-11";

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
      <div className="flex items-center gap-1 rounded-md hover:bg-muted/50">
        <Disclosure.Trigger className={ROW}>
          <span className="flex w-6 shrink-0 items-center justify-center">
            <ChevronRight
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground motion-safe:transition-transform",
                open && "rotate-90",
              )}
            />
          </span>
          <span className="flex w-6 shrink-0 items-center justify-center">
            <RoleIcon
              id={role.id}
              className={cn(
                "size-4 shrink-0",
                role.id === BuiltInRoles.OWNER_ROLE_ID ? "text-chart-1" : "text-muted-foreground",
              )}
            />
          </span>
          <span className={cn(TEXT, "flex flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 pl-1")}>
            <span className="min-w-0 font-medium wrap-anywhere">{role.name}</span>
            <span className="flex basis-full flex-wrap gap-x-2.5 text-xs text-muted-foreground tabular-nums @md:ml-auto @md:basis-auto">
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
        </Disclosure.Trigger>
        <OpenButton home={home} role={role} onOpen={onOpen} />
      </div>
      <Disclosure.Panel>
        <PermissionOutline
          label={`What ${role.name} gives`}
          held={given}
          elsewhere
          floor="hidden"
          listed={counted}
          scope={homeScope(home)}
          heldOnly
          query={query}
          className="mt-0.5 mb-2 ml-8 border-border/60 bg-muted/25 @max-md:ml-0"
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
      variant="ghost"
      size="toolbar"
      aria-label={edits ? `Edit ${role.name}` : `Details of ${role.name}`}
      className="w-22 shrink-0 self-start text-muted-foreground pointer-coarse:mt-1.5"
      onClick={onOpen}
    >
      {edits ? <Pencil /> : <PanelRightOpen />}
      {edits ? "Edit" : "Details"}
    </Button>
  );
}
