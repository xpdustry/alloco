import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { rolesQuery } from "../api/auth.ts";
import { type Capability, deniedBecause, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import {
  membershipsQuery,
  useCreateRole,
  useDeleteRole,
  useDuplicateRole,
  useUpdateRole,
} from "../api/orgAdmin.ts";
import { useEdit, usePinned } from "../api/seen.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { NameDialog } from "../ui/NameDialog.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import {
  builtInRolesOf,
  type Category,
  categoriesOf,
  inRoleOrder,
  LEVEL_LABELS,
  LEVELS,
  LOWEST,
  matrixRows,
  homeScope,
  homeTargets,
  NODE_HOME,
  type RoleHome,
  roleSummaryOf,
  withLevel,
} from "./grid.ts";
import { PermissionMatrix, useMatrixGates } from "./PermissionMatrix.tsx";
import { RoleDetails, RoleIcon } from "./RoleAccess.tsx";

type Role = Schemas["Role"];

const holdersPath = (home: RoleHome, role: string) =>
  home === NODE_HOME ? paths.node("people") : paths.org(home, "members", role);

const levelsOf = (role: Role) => role.levels;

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
  readonly members: number | undefined;
}) {
  if (role.holders === 0) return <span className="text-muted-foreground">No holders</span>;
  if (members === undefined) return <span>{plural(role.holders, "holder")}</span>;
  const others = role.holders - members;
  return (
    <>
      {members > 0 ? (
        <Link
          to={holdersPath(home, role.id)}
          className="flex items-center gap-1.5 text-muted-foreground hover:text-foreground hover:underline"
        >
          <Icon name="users" />
          <span className="text-foreground tabular-nums">{members}</span>
          {members === 1 ? "member" : "members"}
        </Link>
      ) : null}
      {others > 0 ? (
        <span className="flex items-center gap-1.5 text-muted-foreground">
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
  gate: Capability,
  onAsk: (asking: Asking) => void,
): MenuEntry => ({
  key,
  label,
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
      <GatedButton gate={duplicate} size="toolbar" onClick={() => onAsk("duplicate")}>
        <Icon name="copy" />
        Duplicate
      </GatedButton>
    );
  }
  const entries = [
    entryOf("duplicate", "Duplicate", duplicate, onAsk),
    entryOf("rename", "Rename", rename, onAsk),
    entryOf("delete", "Delete", deletable(remove, role), onAsk),
  ];
  return <Menu label={`Actions for ${role.name}`} align="end" toolbar entries={entries} />;
}

function RoleLabel({ role, open }: { readonly role: Role; readonly open: boolean }) {
  const summary = role.builtIn ? roleSummaryOf(role.id) : null;
  return (
    <>
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted/50 text-muted-foreground group-hover:text-foreground">
        <RoleIcon id={role.id} className="size-4.5" />
      </span>
      <span className="min-w-0">
        <span className="flex items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium group-aria-expanded:wrap-anywhere group-aria-expanded:whitespace-normal">
            {role.name}
          </span>
          {role.builtIn ? (
            <Badge className="hidden @xl:inline-flex" tone="outline">
              Built-in
            </Badge>
          ) : null}
          <Icon
            name="chevronDown"
            className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded:rotate-180 motion-safe:transition-transform"
          />
        </span>
        {summary ? (
          <span className="mt-0.5 hidden truncate text-xs text-muted-foreground group-aria-expanded:block group-aria-expanded:whitespace-normal @3xl:block">
            {summary}
          </span>
        ) : null}
        <span className="mt-0.5 flex gap-x-2 text-xs text-muted-foreground @xl:hidden">
          {role.builtIn ? "Built-in" : "Custom"}
          {open && role.holders > 0 ? null : <span>{plural(role.holders, "holder")}</span>}
        </span>
      </span>
    </>
  );
}

function RoleRow({
  home,
  role,
  members,
  onAsk,
}: {
  readonly home: RoleHome;
  readonly role: Role;
  readonly members: number | undefined;
  readonly onAsk: (asking: Asking) => void;
}) {
  const [open, setOpen] = useState(false);
  const update = useUpdateRole(home);
  // Follows the live role directly; each step saves one change immediately.
  const shown = useEdit(role, levelsOf);
  /**
   * The change in flight, shown as already made. Every pick waits for it, as each save advances the
   * role revision.
   */
  const [saving, setSaving] = useState<{
    readonly category: Category;
    readonly levels: Schemas["Levels"];
  } | null>(null);
  const busy = update.isPending;
  const levels = busy && saving !== null ? saving.levels : shown.value;

  const rows = matrixRows({ atNode: home === NODE_HOME, nodeRow: home === NODE_HOME });
  const gateOf = useMatrixGates(
    rows,
    role.builtIn || !open
      ? null
      : (category, level) => ({
          action: "role.update",
          targets: {
            ...homeTargets(home),
            role: role.id,
            levels: withLevel(shown.value, category, level),
          },
        }),
  );
  return (
    <Disclosure.Root
      render={<li />}
      open={open}
      onOpenChange={setOpen}
      className="col-span-full grid grid-cols-subgrid"
    >
      <div className="relative col-span-full grid grid-cols-subgrid items-center px-4 py-2.5">
        <Disclosure.Trigger
          aria-label={`Permissions for ${role.name}`}
          className="group flex min-h-11 min-w-0 items-center gap-3 rounded-sm text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
        >
          <RoleLabel role={role} open={open} />
        </Disclosure.Trigger>
        <span
          data-role-holders=""
          className="hidden flex-col gap-1 text-xs @xl:flex [&_a]:relative"
        >
          <Holders home={home} role={role} members={members} />
        </span>
        <div className="relative justify-self-end">
          <CardActions home={home} role={role} onAsk={onAsk} />
        </div>
      </div>
      <Disclosure.Panel className="col-span-full min-w-0">
        <div className="border-t border-border/60 px-4 py-2 @xl:pl-16">
          {role.holders > 0 && (
            <div className="mb-1 flex flex-wrap items-center gap-3 text-xs @xl:hidden">
              <Holders home={home} role={role} members={members} />
            </div>
          )}
          {role.builtIn ? (
            <RoleDetails levels={role.levels} scope={homeScope(home)} />
          ) : (
            <>
              <p className="pb-2 text-xs text-muted-foreground">
                Changes apply immediately to everyone with this role.
              </p>
              <PermissionMatrix
                label={`Permissions for ${role.name}`}
                rows={rows}
                levels={levels}
                busy={busy ? (saving?.category ?? null) : null}
                gateOf={gateOf}
                onChange={(category, level) => {
                  const next = withLevel(shown.value, category, level);
                  setSaving({ category, levels: next });
                  update.mutate({
                    role: role.id,
                    update: { name: shown.base.name, levels: next, revision: shown.revision },
                  });
                }}
              />
            </>
          )}
        </div>
      </Disclosure.Panel>
      <ProblemBanner error={update.error} className="col-span-full mx-4 mb-3" />
    </Disclosure.Root>
  );
}

function LevelsInfo({ home, onClose }: { readonly home: RoleHome; readonly onClose: () => void }) {
  const builtIns = useId();
  return (
    <Dialog
      open
      side="wide"
      onClose={onClose}
      title="Permission levels"
      description="Higher levels include all lower permissions."
    >
      <div className="divide-y">
        {categoriesOf(home).map((category) => (
          <section
            key={category.id}
            className="flex flex-col gap-2 py-3 first:pt-0 sm:flex-row sm:gap-4"
          >
            <h3 className="flex w-28 shrink-0 items-center gap-2 self-start text-sm font-medium">
              <Icon name={category.icon} className="text-muted-foreground" />
              {category.label}
            </h3>
            <dl className="min-w-0 space-y-1 text-xs">
              {LEVELS.map((level) =>
                level === "none" || !category.means[level] ? null : (
                  <div key={level} className="flex gap-2">
                    <dt className="w-10 shrink-0 font-medium">{LEVEL_LABELS[level]}</dt>
                    <dd className="text-muted-foreground">
                      {category.means[level]}
                      {category.warns?.[level] && (
                        <span className="block text-warning-foreground">
                          {category.warns[level]}
                        </span>
                      )}
                    </dd>
                  </div>
                ),
              )}
            </dl>
          </section>
        ))}
      </div>
      <section aria-labelledby={builtIns} className="mt-4 flex flex-col gap-2">
        <h3 id={builtIns} className="text-sm font-medium">
          Built-in roles
        </h3>
        <dl className="flex flex-col gap-1.5 text-sm">
          {builtInRolesOf(home).map((role) => (
            <div key={role.id} className="flex flex-col sm:flex-row sm:gap-4">
              <dt className="shrink-0 font-medium sm:w-28">{role.name}</dt>
              <dd className="text-muted-foreground">{role.summary}</dd>
            </div>
          ))}
        </dl>
      </section>
    </Dialog>
  );
}

function CreateRoleDialog({
  home,
  onClose,
}: {
  readonly home: RoleHome;
  readonly onClose: () => void;
}) {
  const create = useCreateRole(home);
  return (
    <NameDialog
      title="New role"
      initial=""
      submitLabel="Create role"
      pending={create.isPending}
      error={create.error}
      onSubmit={(name) => create.mutate({ name, levels: LOWEST }, { onSuccess: onClose })}
      onClose={onClose}
    />
  );
}

interface AskProps {
  readonly home: RoleHome;
  readonly role: Role;
  readonly onClose: () => void;
}

function DuplicateDialog({ home, role, onClose }: AskProps) {
  const duplicate = useDuplicateRole(home);
  return (
    <NameDialog
      title={`Duplicate ${role.name}`}
      initial=""
      submitLabel="Duplicate"
      pending={duplicate.isPending}
      error={duplicate.error}
      onSubmit={(name) => duplicate.mutate({ role: role.id, name }, { onSuccess: onClose })}
      onClose={onClose}
    />
  );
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
            update: { name, levels: pinned.base.levels, revision: pinned.revision },
          },
          { onSuccess: onClose },
        )
      }
      onClose={onClose}
    />
  );
}

function DeleteRoleDialog({ home, role, onClose }: AskProps) {
  const remove = useDeleteRole(home);
  return (
    <ConfirmDialog
      title={`Delete ${role.name}?`}
      confirmLabel="Delete role"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate(role.id, { onSuccess: onClose })}
    >
      No members, tokens, or invites use this role. This action cannot be undone.
    </ConfirmDialog>
  );
}

const ASKED = {
  duplicate: DuplicateDialog,
  rename: RenameDialog,
  delete: DeleteRoleDialog,
} as const;

function AskDialog({ asking, ...props }: AskProps & { readonly asking: Asking }) {
  const Asked = ASKED[asking];
  return <Asked {...props} />;
}

const useMemberCounts = (home: RoleHome) => {
  const list = useQuery(membershipsQuery(homeScope(home))).data?.memberships;
  if (list === undefined) return undefined;
  const counts = new Map<string, number>();
  for (const membership of list) {
    counts.set(membership.roleId, (counts.get(membership.roleId) ?? 0) + 1);
  }
  return counts;
};

function RoleRows({
  home,
  roles,
  find,
  onAsk,
}: {
  readonly home: RoleHome;
  readonly roles: ReadonlyArray<Role>;
  readonly find: string;
  readonly onAsk: (role: Role, asking: Asking) => void;
}) {
  const counts = useMemberCounts(home);
  const needle = find.trim().toLowerCase();
  const shownRoles = inRoleOrder(
    roles.filter((role) => role.name.toLowerCase().includes(needle)),
    home,
  );
  if (shownRoles.length === 0) {
    return <p className="p-4 text-sm text-muted-foreground">No roles match your search.</p>;
  }
  return (
    <ul className="grid grid-cols-label-value gap-x-3 divide-y divide-border/60 @xl:grid-cols-roles">
      {shownRoles.map((role) => (
        <RoleRow
          key={role.id}
          home={home}
          role={role}
          members={counts === undefined ? undefined : (counts.get(role.id) ?? 0)}
          onAsk={(asking) => onAsk(role, asking)}
        />
      ))}
    </ul>
  );
}

/** The roles of `home`: an organisation's id, or `"node"` for the node's own roles. */
export function RolesTab({ home }: { readonly home: RoleHome }) {
  const roles = useQuery(rolesQuery(home));
  const create = useCapability({ action: "role.create", targets: homeTargets(home) });
  const [find, setFind] = useState("");
  const [dialog, setDialog] = useState<"create" | "levels" | null>(null);
  const [asking, setAsking] = useState<{ readonly role: Role; readonly asking: Asking } | null>(
    null,
  );
  return (
    <Card className="@container">
      <CardHeader
        title="Roles"
        count={roles.data?.roles.length}
        actions={
          <>
            <Button
              variant="ghost"
              size="toolbar-icon"
              aria-label="Permission levels reference"
              onClick={() => setDialog("levels")}
            >
              <Icon name="info" />
            </Button>
            <GatedButton
              gate={create}
              size="toolbar"
              variant="outline"
              onClick={() => setDialog("create")}
            >
              <Icon name="plus" />
              New role
            </GatedButton>
          </>
        }
      />
      {find || (roles.data && roles.data.roles.length > 5) ? (
        <div className="border-b px-4 py-2">
          <QuickFilter label="Search roles" value={find} onChange={setFind} className="max-w-sm" />
        </div>
      ) : null}
      <Loaded query={roles}>
        {({ roles: list }) => (
          <RoleRows
            home={home}
            roles={list}
            find={find}
            onAsk={(role, next) => setAsking({ role, asking: next })}
          />
        )}
      </Loaded>
      <p className="border-t px-4 py-3 text-xs text-muted-foreground">
        Duplicate a built-in role to customise it.
      </p>
      {dialog === "create" ? (
        <CreateRoleDialog home={home} onClose={() => setDialog(null)} />
      ) : null}
      {dialog === "levels" ? <LevelsInfo home={home} onClose={() => setDialog(null)} /> : null}
      {asking === null ? null : (
        <AskDialog
          home={home}
          role={asking.role}
          asking={asking.asking}
          onClose={() => setAsking(null)}
        />
      )}
    </Card>
  );
}
