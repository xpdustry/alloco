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
import { Card } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Table, Td, Tr } from "../ui/DataTable.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { NameDialog } from "../ui/NameDialog.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import {
  builtInRolesOf,
  type Category,
  categoriesOf,
  FULL_MEANS,
  inRoleOrder,
  LEVEL_LABELS,
  LEVELS,
  type Level,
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
import { RoleIcon } from "./RoleAccess.tsx";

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
      <GatedButton
        gate={duplicate}
        size="xs"
        className="ml-auto"
        onClick={() => onAsk("duplicate")}
      >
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
  return (
    <Menu label={`Actions for ${role.name}`} align="end" className="ml-auto" entries={entries} />
  );
}

function RoleCard({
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
  const summary = role.builtIn ? roleSummaryOf(role.id) : null;
  const rows = matrixRows({ atNode: home === NODE_HOME, nodeRow: home === NODE_HOME });
  const gateOf = useMatrixGates(
    rows,
    role.builtIn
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
    <Card className="flex flex-col">
      <header className="flex min-h-14 flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <RoleIcon id={role.id} className="size-4 shrink-0 text-muted-foreground" />
        <h3 className="min-w-0 text-sm font-medium break-words md:truncate">{role.name}</h3>
        {role.builtIn ? <Badge tone="outline">Built-in</Badge> : null}
        <CardActions home={home} role={role} onAsk={onAsk} />
      </header>
      {summary === null ? null : (
        <p className="px-4 pt-3 text-xs text-muted-foreground">{summary}</p>
      )}
      <div className="p-4 pb-3">
        <PermissionMatrix
          label={`Permissions for ${role.name}`}
          rows={rows}
          levels={levels}
          busy={busy ? (saving?.category ?? null) : null}
          {...(role.builtIn
            ? {}
            : {
                gateOf,
                onChange: (category: Category, level: Level) => {
                  const next = withLevel(shown.value, category, level);
                  setSaving({ category, levels: next });
                  update.mutate({
                    role: role.id,
                    update: { name: shown.base.name, levels: next, revision: shown.revision },
                  });
                },
              })}
        />
      </div>
      <ProblemBanner error={update.error} className="mx-4 mb-3" />
      <footer className="mt-auto flex flex-wrap gap-x-4 gap-y-1 border-t border-border px-4 py-3 text-sm">
        <Holders home={home} role={role} members={members} />
      </footer>
    </Card>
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
      description={`Each level includes all permissions from the levels below it. Full: ${FULL_MEANS}`}
    >
      <Table columns={["Category", ...LEVELS.map((level) => LEVEL_LABELS[level])]}>
        {categoriesOf(home).map((category) => (
          <Tr key={category.id}>
            <Td className="font-medium whitespace-nowrap">
              <span className="flex items-center gap-2">
                <Icon name={category.icon} className="text-muted-foreground" />
                {category.label}
              </span>
            </Td>
            {LEVELS.map((level) => (
              <Td key={level} className="min-w-32 text-xs text-muted-foreground">
                {category.means[level] ?? <span aria-label="Not available">–</span>}
                {category.warns?.[level] === undefined ? null : (
                  <span className="mt-1 block text-warning">{category.warns[level]}</span>
                )}
              </Td>
            ))}
          </Tr>
        ))}
      </Table>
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

function RoleCards({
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
    return <p className="text-sm text-muted-foreground">No roles match your search.</p>;
  }
  return (
    <div className="grid items-start gap-4 @2xl:grid-cols-2 @5xl:grid-cols-3">
      {shownRoles.map((role) => (
        <RoleCard
          key={role.id}
          home={home}
          role={role}
          members={counts === undefined ? undefined : (counts.get(role.id) ?? 0)}
          onAsk={(asking) => onAsk(role, asking)}
        />
      ))}
    </div>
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
    <div className="@container flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <InputGroup className="h-8 max-w-64 min-w-0 flex-1">
          <InputGroupAddon>
            <Icon name="search" />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="Search roles"
            placeholder="Search roles"
            value={find}
            onChange={(event) => setFind(event.target.value)}
          />
        </InputGroup>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Permission levels reference"
            onClick={() => setDialog("levels")}
          >
            <Icon name="info" />
          </Button>
          <GatedButton gate={create} variant="outline" onClick={() => setDialog("create")}>
            <Icon name="plus" />
            New role
          </GatedButton>
        </div>
      </div>
      <Loaded query={roles}>
        {({ roles: list }) => (
          <RoleCards
            home={home}
            roles={list}
            find={find}
            onAsk={(role, next) => setAsking({ role, asking: next })}
          />
        )}
      </Loaded>
      <p className="text-xs text-muted-foreground">
        Built-in roles are read-only. Duplicate one to customise.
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
    </div>
  );
}
