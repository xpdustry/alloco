import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { rolesQuery } from "../api/auth.ts";
import { type Capability, deniedBecause, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { membershipsQuery, useDeleteRole, useUpdateRole } from "../api/orgAdmin.ts";
import { usePinned } from "../api/seen.ts";
import { Link } from "../navigation/Link.tsx";
import { guarded, navigate, paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { countOf } from "../ui/count.ts";
import { AddButton, GatedButton } from "../ui/GatedButton.tsx";
import { Group, Words } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { NameDialog } from "../ui/NameDialog.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { BLANK, NewRoleSheet, type Seed } from "./NewRoleSheet.tsx";
import { FLOOR_NOTE } from "./PermissionOutline.tsx";
import {
  type Holding,
  holdingsOf,
  homeScope,
  homeTargets,
  inRoleOrder,
  NODE_HOME,
  type RoleHome,
  rolePath,
} from "./roles.ts";
import { RoleSheet } from "./RoleSheet.tsx";
import { findIn, RolesList } from "./RolesList.tsx";

type Role = Schemas["Role"];

const holdersPath = (home: RoleHome, role: string) =>
  home === NODE_HOME ? paths.node("people") : paths.org(home, "members", role);

const HOLDERS = "flex items-center gap-1.5 text-muted-foreground";

/** How many people hold a role, leading to them: whoever reads the roles may read the people. */
function PeopleHolding({
  home,
  role,
  people,
}: {
  readonly home: RoleHome;
  readonly role: string;
  readonly people: number;
}) {
  return (
    <Link
      to={holdersPath(home, role)}
      className={cn(HOLDERS, "touch-pad hover:text-foreground hover:underline")}
    >
      <Icon name="users" />
      <span className="text-foreground tabular-nums">{people}</span>
      {people === 1 ? "member" : "members"}
    </Link>
  );
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const deletable = (gate: Capability, role: Role): Capability =>
  gate.allowed && role.holders > 0
    ? deniedBecause(
        `Reassign ${plural(role.holders, "holder")} or withdraw pending invites before deleting this role.`,
      )
    : gate;

function Holders({
  home,
  role,
  members,
}: {
  readonly home: RoleHome;
  readonly role: Role;
  readonly members: Holding | undefined;
}) {
  if (role.holders === 0) return <span className="text-muted-foreground">No holders</span>;
  if (members === undefined) return <span>{plural(role.holders, "holder")}</span>;
  // `holders` counts each membership, token grant and invite: what memberships leave is the rest.
  const others = Math.max(0, role.holders - members.memberships);
  const people = members.people;
  return (
    <>
      {people > 0 ? <PeopleHolding home={home} role={role.id} people={people} /> : null}
      {others > 0 ? (
        <span className={HOLDERS}>
          <Icon name="key" />
          <span className="text-foreground tabular-nums">{others}</span>
          {others === 1 ? "token or invite" : "tokens or invites"}
        </span>
      ) : null}
    </>
  );
}

type Asking = "duplicate" | "rename" | "delete";

const entryOf = (
  key: Asking,
  label: string,
  icon: NonNullable<MenuEntry["icon"]>,
  gate: Capability,
  onAsk: (asking: Asking) => void,
): MenuEntry => ({
  key,
  label,
  icon,
  onSelect: () => onAsk(key),
  disabled: !gate.allowed,
  reason: gate.reason,
  ...(key === "delete" ? { danger: true } : {}),
});

function CardActions({
  home,
  role,
  onAsk,
}: {
  readonly home: RoleHome;
  readonly role: Role;
  readonly onAsk: (asking: Asking) => void;
}) {
  const at = homeTargets(home);
  const duplicate = useCapability({ action: "role.create", targets: at });
  const rename = useCapability({ action: "role.update", targets: { ...at, role: role.id } });
  const remove = useCapability({ action: "role.delete", targets: { ...at, role: role.id } });
  if (role.builtIn) {
    return (
      <GatedButton gate={duplicate} onClick={() => onAsk("duplicate")}>
        <Icon name="duplicate" />
        Duplicate
      </GatedButton>
    );
  }
  const entries = [
    entryOf("duplicate", "Duplicate", "duplicate", duplicate, onAsk),
    entryOf("rename", "Rename", "edit", rename, onAsk),
    entryOf("delete", "Delete", "trash", deletable(remove, role), onAsk),
  ];
  // Nothing in it for whoever may do nothing to the role.
  if (entries.every((entry) => entry.disabled === true)) return null;
  return (
    <Menu
      label={`Actions for ${role.name}`}
      align="end"
      className="ends-row"
      toolbar
      entries={entries}
    />
  );
}

interface AskProps {
  readonly home: RoleHome;
  readonly role: Role;
  readonly onClose: () => void;
  /** The role is deleted: its sheet closes with the dialog. */
  readonly onDeleted: () => void;
}

function RenameDialog({ home, role, onClose }: AskProps) {
  const update = useUpdateRole(home);
  const pinned = usePinned(role);
  return (
    <NameDialog
      title={`Rename ${role.name}`}
      initial={role.name}
      submitLabel="Rename"
      pending={update.isPending}
      error={update.error}
      onSubmit={(name) =>
        update.mutate(
          {
            role: role.id,
            update: { name, permissions: pinned.base.permissions, revision: pinned.revision },
          },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    />
  );
}

function DeleteRoleDialog({ home, role, onClose, onDeleted }: AskProps) {
  const remove = useDeleteRole(home);
  return (
    <ConfirmDialog
      title={`Delete ${role.name}?`}
      confirmLabel="Delete role"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(role.id, { onSuccess: onDeleted })}
    >
      No members, tokens, or invites use this role. This action cannot be undone.
    </ConfirmDialog>
  );
}

const ASKED = {
  rename: RenameDialog,
  delete: DeleteRoleDialog,
} as const;

function AskDialog({ asking, ...props }: AskProps & { readonly asking: keyof typeof ASKED }) {
  const Asked = ASKED[asking];
  return <Asked {...props} />;
}

/** The role a sheet shows, as last seen in the list, and when it opened. */
interface Opened {
  readonly id: string;
  readonly role: Role;
  readonly at: number;
}

/** The roles a filter keeps, in the list's order, once there are roles. */
const keptOf = (list: ReadonlyArray<Role> | undefined, home: RoleHome, query: string) =>
  list === undefined ? undefined : findIn(inRoleOrder(list, home), home, query);

const useMemberCounts = (home: RoleHome) => {
  const list = useQuery(membershipsQuery(homeScope(home))).data?.memberships;
  return list === undefined ? undefined : holdingsOf(list, home);
};

/** A copy of `role` to make: the same permissions under a new name, made by Create role. */
const copyOf = (role: Role): Seed => ({
  name: `${role.name} copy`,
  permissions: role.permissions,
  from: role.name,
});

const NOBODY: Holding = { people: 0, memberships: 0 };

/** What the page of a place's roles is headed by. */
export const ROLES_NOTE = `${FLOOR_NOTE} Built-in roles are fixed: duplicate one to customise it.`;

/**
 * The role a sheet shows: picked from the list, or named by the address once the list holds it,
 * and kept up with the list while open. Closing one the address named takes it off the address.
 */
const useOpened = (
  home: RoleHome,
  roles: UseQueryResult<Schemas["RoleList"]>,
  role: string | null,
) => {
  const [open, setOpen] = useState<Opened | null>(null);
  const live = open === null ? undefined : roles.data?.roles.find((each) => each.id === open.id);
  // Kept up with the list, so a role renamed and then deleted elsewhere shows as it last was.
  if (open !== null && live !== undefined && live !== open.role) setOpen({ ...open, role: live });
  // A role the list has stopped holding since it opened was deleted by someone else: it stays in
  // view, as last seen, so a draft is not swept away unexplained.
  const gone = open !== null && live === undefined && roles.dataUpdatedAt > open.at;
  // The address asks for a role once per role: closing it leaves the list, as it would anyway.
  const [asked, setAsked] = useState<string | null>(null);
  if (role !== asked && (role === null || roles.data !== undefined)) {
    setAsked(role);
    const named = roles.data?.roles.find((each) => each.id === role);
    if (named !== undefined) setOpen({ id: named.id, role: named, at: roles.dataUpdatedAt });
  }
  return {
    opened: live ?? (gone ? open.role : undefined),
    gone,
    openRole: (picked: Role) => setOpen({ id: picked.id, role: picked, at: Date.now() }),
    close: () => {
      setOpen(null);
      // The sheet asked about its draft already: only the address is left to tidy.
      if (role !== null) navigate(rolePath(home, null), { replace: true, unguarded: true });
    },
  };
};

/**
 * The roles of `home`: an organisation's id, or `"node"` for the node's own roles. Each is a row
 * that unfolds onto what it holds, and opens to be read in full or changed. `role`, from the
 * address, opens once the list holds it: where a member's access links to the role they hold.
 */
export function RolesTab({
  home,
  role = null,
}: {
  readonly home: RoleHome;
  readonly role?: string | null;
}) {
  const roles = useQuery(rolesQuery(home));
  const counts = useMemberCounts(home);
  const create = useCapability({ action: "role.create", targets: homeTargets(home) });
  const [drafting, setDrafting] = useState<Seed | null>(null);
  const [query, setQuery] = useState("");
  const [asking, setAsking] = useState<{
    readonly role: Role;
    readonly asking: keyof typeof ASKED;
  } | null>(null);
  const { opened, gone, openRole, close } = useOpened(home, roles, role);
  // A copy of an edited role starts once its draft is let go: the sheet asks first.
  const draft = (seed: Seed) =>
    guarded(() => {
      close();
      setDrafting(seed);
    });
  const found = keptOf(roles.data?.roles, home, query);
  return (
    <Group
      className="@container"
      label="Roles"
      counts={{ one: "role", many: "roles" }}
      count={found && roles.data && countOf(found.length, roles.data.roles.length)}
      toolbar={
        <QuickFilter
          label="Find a role or permission"
          placeholder="Role or permission"
          value={query}
          onChange={setQuery}
        />
      }
      actions={
        <AddButton gate={create} variant="default" onClick={() => draft(BLANK)}>
          <Icon name="plus" />
          <Words rest="role">New</Words>
        </AddButton>
      }
    >
      <Loaded query={roles}>
        {({ roles: all }) => (
          <RolesList
            home={home}
            roles={all}
            found={found ?? []}
            query={query}
            members={counts}
            onOpen={openRole}
          />
        )}
      </Loaded>
      {opened === undefined ? null : (
        <RoleSheet
          // A sheet is one role's: another role starts with its own draft, filter and groups.
          key={opened.id}
          home={home}
          role={opened}
          gone={gone}
          holders={
            <Holders
              home={home}
              role={opened}
              members={counts === undefined ? undefined : (counts.get(opened.id) ?? NOBODY)}
            />
          }
          actions={
            gone ? null : (
              <CardActions
                home={home}
                role={opened}
                onAsk={(next) =>
                  next === "duplicate"
                    ? draft(copyOf(opened))
                    : setAsking({ role: opened, asking: next })
                }
              />
            )
          }
          onClose={close}
        />
      )}
      {drafting === null ? null : (
        <NewRoleSheet home={home} seed={drafting} gate={create} onClose={() => setDrafting(null)} />
      )}
      {asking === null ? null : (
        <AskDialog
          home={home}
          role={asking.role}
          asking={asking.asking}
          onClose={() => setAsking(null)}
          onDeleted={() => {
            setAsking(null);
            close();
          }}
        />
      )}
    </Group>
  );
}
