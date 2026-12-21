import { Permissions } from "@alloco/contract/pure";
import { type ReactNode, useState } from "react";

import {
  type Capability,
  deniedBecause,
  useCapabilities,
  useCapability,
} from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useUpdateRole } from "../api/orgAdmin.ts";
import { failureOf } from "../api/remote.ts";
import { useEdit } from "../api/seen.ts";
import { guarded, useLeaveGuard } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { Callout } from "../ui/Callout.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { LockedBecause, refusedIn, rowReason } from "./LockedBecause.tsx";
import { quoted } from "./outline.ts";
import { PermissionOutline } from "./PermissionOutline.tsx";
import { GrantScope, RoleHolds } from "./RoleAccess.tsx";
import {
  homeScope,
  homeTargets,
  listedIn,
  rebased,
  type RoleHome,
  roleSummaryOf,
} from "./roles.ts";

type Role = Schemas["Role"];
type Permission = Permissions.PermissionId;

interface SheetProps {
  readonly home: RoleHome;
  readonly role: Role;
  /** Someone else deleted it since it opened: it is shown as last seen, and nothing can be saved. */
  readonly gone: boolean;
  /** Who holds it, linked where they are listed. */
  readonly holders: ReactNode;
  /** Duplicate, rename and delete, as the role allows. */
  readonly actions: ReactNode;
  readonly onClose: () => void;
}

/** One role of `home`: a built-in one to read and duplicate, one of its own to edit. */
export function RoleSheet(props: SheetProps) {
  return props.role.builtIn ? <BuiltInSheet {...props} /> : <CustomSheet {...props} />;
}

function Holders({ children }: { readonly children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-3 text-xs">{children}</div>;
}

function BuiltInSheet({ home, role, holders, actions, onClose }: SheetProps) {
  return (
    <Dialog
      open
      side="right"
      onClose={onClose}
      title={role.name}
      description={roleSummaryOf(role.id) ?? "Built-in role"}
      footer={actions}
    >
      <div className="flex flex-col gap-3">
        <Holders>{holders}</Holders>
        <Callout inline>
          Built-in roles are fixed. Duplicate this one to change what it gives.
        </Callout>
        <RoleHolds role={role} scope={homeScope(home)} />
      </div>
    </Dialog>
  );
}

/** In catalog order, as the draft is kept, so a draft back where it started reads as no change. */
const permissionsOf = (role: Role): ReadonlyArray<Permission> =>
  Permissions.sorted(role.permissions);

/** What saving would change, as the footer says it. */
const changeText = (base: ReadonlyArray<Permission>, draft: ReadonlySet<Permission>) => {
  const added = [...draft].filter((id) => !base.includes(id)).length;
  const removed = base.filter((id) => !draft.has(id)).length;
  return [
    ...(added > 0 ? [`${added} to add`] : []),
    ...(removed > 0 ? [`${removed} to take away`] : []),
  ].join(", ");
};

/**
 * Why each permission may not be ticked: adding it would hand out more than the editor holds
 * wherever the role is held now. What the role holds already is never theirs to answer for, so it
 * can be kept, or cleared and ticked again. Each is judged on its own, so one the draft adds that
 * they may no longer give, as once the role is given somewhere new, marks its own row rather than
 * locking every other: `stuck` lists those, which can only be cleared and keep Save off. A tick
 * not judged yet, or whose check failed, keeps Save off too, since the node may still refuse it:
 * `unsure` says so, and `failure` offers to check again. A refusal names the places the editor
 * lacks it, which `places` gathers so the sheet says them once.
 */
const useBlocked = (
  home: RoleHome,
  role: Role,
  draft: ReadonlySet<Permission>,
  editable: boolean,
) => {
  const judged = editable
    ? Permissions.PERMISSION_IDS.filter(
        (id) => listedIn(home)(id) && !Permissions.permissionOf(id).floor,
      )
    : [];
  const gates = useCapabilities(
    judged.map((id) => ({
      action: "role.update",
      targets: {
        ...homeTargets(home),
        role: role.id,
        permissions: [...Permissions.sorted(Permissions.closed([id]))],
      },
    })),
  );
  const gateOf = (id: Permission): Capability | undefined => gates[judged.indexOf(id)];
  const reason = (id: Permission): string | null => {
    const gate = gateOf(id);
    // Still checking, or the check failed: one ticked can be cleared either way.
    return draft.has(id) && gate?.state !== "denied" ? null : rowReason(gate);
  };
  const ticked = judged.filter((id) => draft.has(id));
  const stuck = ticked.filter((id) => gateOf(id)?.state === "denied");
  const unsure = ticked.some(
    (id) => gateOf(id)?.allowed !== true && gateOf(id)?.state !== "denied",
  );
  // One Try again checks again every tick whose check failed.
  const failure = failureOf(
    ticked.flatMap((id) => {
      const gate = gateOf(id);
      return gate?.state === "failed" ? [gate] : [];
    }),
  );
  return { reason, stuck, unsure, failure, ...refusedIn(gates) };
};

/**
 * Ticks the draft adds that the editor may not give where the role is held now, as once it is given
 * somewhere new. Saving would be refused, so they are named, never dropped.
 */
function Stuck({
  home,
  ids,
}: {
  readonly home: RoleHome;
  readonly ids: ReadonlyArray<Permission>;
}) {
  if (ids.length === 0) return null;
  return (
    <Callout inline tone="warning">
      You can't add {quoted(ids.map((id) => Permissions.labelOn(id, homeScope(home))))} where this
      role is held, so untick {ids.length === 1 ? "it" : "them"} to save.
    </Callout>
  );
}

/**
 * Someone else saved the role under an open draft. Saving would be refused as stale, never laid
 * over theirs: their change can be loaded under the draft, or the draft discarded for it.
 */
function Moved({ onLoad }: { readonly onLoad: () => void }) {
  return (
    <Callout
      inline
      tone="warning"
      actions={
        <Button size="sm" variant="ghost" onClick={onLoad}>
          Load their change
        </Button>
      }
    >
      Someone else changed this role since you opened it. Load their change to keep your edits on
      top of it, or discard yours to start again from theirs.
    </Callout>
  );
}

/** Why nothing was saved, or why saving waits. */
function SheetNotice({
  moved,
  error,
  onLoad,
}: {
  readonly moved: boolean;
  readonly error: unknown;
  readonly onLoad: () => void;
}) {
  return moved ? <Moved onLoad={onLoad} /> : <ProblemBanner error={error} />;
}

/** What the sheet says of its marked rows: ticks to clear before saving, and where they are lacked. */
function Marked({
  home,
  locks,
}: {
  readonly home: RoleHome;
  readonly locks: ReturnType<typeof useBlocked>;
}) {
  return (
    <>
      {locks.failure === null ? null : (
        <ProblemBanner
          error={locks.failure.error}
          title="Couldn't check what you can add"
          hint="Saving waits until it is checked."
          onRetry={locks.failure.retry}
        />
      )}
      <Stuck home={home} ids={locks.stuck} />
      <LockedBecause
        lead="You can only add what you hold yourself where this role is held."
        places={locks.places}
        others={locks.others}
        name={(scope) => <GrantScope org={home} scope={scope} direct={false} />}
      />
    </>
  );
}

/**
 * What saving would change, and the buttons that save or drop it; Save `waits` while it would be
 * refused. Discard drops a `held` draft even one with no change of its own: one the role moved under
 * is a way back to the role as it is.
 */
function SheetFooter({
  notice,
  change,
  held,
  gate,
  pending,
  waits,
  onDiscard,
  onSave,
}: {
  /** Why nothing was saved, or cannot be: in sight beside Save however long the outline is. */
  readonly notice: ReactNode;
  readonly change: string;
  readonly held: boolean;
  readonly gate: Capability;
  readonly pending: boolean;
  readonly waits: boolean;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
}) {
  return (
    <>
      <div className="basis-full empty:hidden">{notice}</div>
      <span role="status" className="mr-auto text-xs text-muted-foreground phone:basis-full">
        {change === "" ? "No changes" : change}
      </span>
      <Button variant="ghost" disabled={!held || pending} onClick={onDiscard}>
        Discard
      </Button>
      <GatedButton
        gate={gate}
        variant="default"
        disabled={change === "" || waits}
        loading={pending}
        onClick={onSave}
      >
        Save changes
      </GatedButton>
    </>
  );
}

/** Whether `role` may be saved: not once someone else deleted it, whoever asks. */
const useSaveGate = (home: RoleHome, role: Role, gone: boolean): Capability => {
  const checked = useCapability(
    gone ? null : { action: "role.update", targets: { ...homeTargets(home), role: role.id } },
  );
  return gone
    ? deniedBecause("Someone else deleted this role. Nothing here can be saved.")
    : checked;
};

/**
 * A role of `home`'s own, edited as a draft and saved whole: a tick brings what it includes, and
 * what the editor may not hand out shows off with the reason the checks gave.
 */
function CustomSheet({ home, role, gone, holders, actions, onClose }: SheetProps) {
  const gate = useSaveGate(home, role, gone);
  const update = useUpdateRole(home);
  const edit = useEdit(role, permissionsOf);
  // What came with a tick since the draft last started over: unticking what brought it undoes it.
  const [along, setAlong] = useState<ReadonlySet<Permission>>(new Set());
  const restart = () => {
    setAlong(new Set());
    edit.restart();
  };
  const editable = gate.allowed;
  // Once it cannot be saved any more, a draft would pass for what the role gives.
  const lost = !editable && gate.state !== "checking";
  const draft: ReadonlySet<Permission> = new Set(lost ? role.permissions : edit.value);
  const locks = useBlocked(home, role, draft, editable);
  const change = changeText(edit.base.permissions, draft);
  // Every way out of the sheet, a page left behind included, asks first while there is a change
  // that could still be saved.
  const leave = useLeaveGuard(change !== "" && !lost);
  const save = () =>
    update.mutate(
      {
        role: role.id,
        update: {
          name: edit.base.name,
          permissions: [...Permissions.sorted(draft)],
          revision: edit.revision,
        },
      },
      { onSuccess: restart },
    );
  const notice = (
    <SheetNotice
      moved={edit.moved && !gone}
      error={update.error}
      onLoad={() => {
        setAlong(new Set());
        edit.rebase(rebased(edit.base.permissions, edit.value, role.permissions));
      }}
    />
  );
  const footer = editable ? (
    <SheetFooter
      notice={notice}
      change={change}
      held={edit.touched}
      gate={gate}
      pending={update.isPending}
      waits={edit.moved || locks.stuck.length > 0 || locks.unsure}
      onDiscard={restart}
      onSave={save}
    />
  ) : undefined;
  return (
    <Dialog
      open
      side="right"
      onClose={() => guarded(onClose)}
      title={role.name}
      description={
        lost
          ? "What this role gives everyone who holds it."
          : "Saved changes apply at once to everyone with this role."
      }
      footer={footer}
    >
      <div className="flex flex-col gap-3" inert={update.isPending}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <Holders>{holders}</Holders>
          {actions}
        </div>
        {lost ? (
          <Callout inline icon="lock">
            {gate.reason}
            {edit.touched ? " Your unsaved changes are not shown." : null}
          </Callout>
        ) : null}
        {editable ? null : notice}
        {editable ? <Marked home={home} locks={locks} /> : null}
        <PermissionOutline
          label={`Permissions for ${role.name}`}
          held={draft}
          elsewhere
          listed={listedIn(home)}
          scope={homeScope(home)}
          floor="noted"
          along={new Set([...along].filter((id) => draft.has(id)))}
          blocked={locks.reason}
          onChange={
            editable
              ? (next, came) => {
                  setAlong(came);
                  edit.set([...Permissions.sorted(next)]);
                }
              : undefined
          }
        />
        <DiscardDraft leave={leave}>Your changes to {role.name} have not been saved.</DiscardDraft>
      </div>
    </Dialog>
  );
}

/** Asks before a way out of the sheet throws an unsaved draft away. */
export function DiscardDraft({
  leave,
  children,
}: {
  readonly leave: ReturnType<typeof useLeaveGuard>;
  readonly children: ReactNode;
}) {
  if (!leave.asking) return null;
  return (
    <ConfirmDialog
      title="Discard unsaved changes?"
      confirmLabel="Discard changes"
      cancelLabel="Keep editing"
      pending={false}
      onConfirm={leave.discard}
      onClose={leave.keep}
    >
      {children}
    </ConfirmDialog>
  );
}
