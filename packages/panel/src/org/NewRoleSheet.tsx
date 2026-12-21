import { Permissions } from "@alloco/contract/pure";
import { useId, useState } from "react";

import type { Capability } from "../api/capabilities.ts";
import { useCreateRole } from "../api/orgAdmin.ts";
import { guarded, useLeaveGuard } from "../navigation/router.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { PermissionOutline } from "./PermissionOutline.tsx";
import { homeScope, listedIn, type RoleHome } from "./roles.ts";
import { DiscardDraft } from "./RoleSheet.tsx";

type Permission = Permissions.PermissionId;

/** The longest name a role takes. */
const MAX_NAME = 64;

/** What a new role starts as: nothing for a new one, a copy of what a duplicated one gives. */
export interface Seed {
  readonly name: string;
  readonly permissions: ReadonlyArray<Permission>;
  /** The role it copies, named in the sheet's title. */
  readonly from: string | null;
}

export const BLANK: Seed = { name: "", permissions: [], from: null };

/** Whether `name` and `held` hold anything the person put there: closing would throw it away. */
const changed = (seed: Seed, name: string, held: ReadonlySet<Permission>) =>
  name.trim() !== seed.name ||
  held.size !== seed.permissions.length ||
  seed.permissions.some((id) => !held.has(id));

/**
 * A role of `home` not made yet: named and filled in as a draft, and made whole by Create role.
 * Closing it makes nothing, and asks first when the draft holds anything.
 */
export function NewRoleSheet({
  home,
  seed,
  gate,
  onClose,
}: {
  readonly home: RoleHome;
  readonly seed: Seed;
  /** Whether roles may be made here. A role held nowhere can be given anything: no row is locked. */
  readonly gate: Capability;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const create = useCreateRole(home);
  const [name, setName] = useState(seed.name);
  const [held, setHeld] = useState<ReadonlySet<Permission>>(() => new Set(seed.permissions));
  const [along, setAlong] = useState<ReadonlySet<Permission>>(new Set());
  const trimmed = name.trim();
  const leave = useLeaveGuard(changed(seed, name, held));
  const submit = () => {
    if (trimmed === "" || create.isPending) return;
    create.mutate(
      { name: trimmed, permissions: [...Permissions.sorted(held)] },
      { onSuccess: onClose },
    );
  };
  return (
    <Dialog
      open
      side="right"
      onClose={() => guarded(onClose)}
      title={seed.from === null ? "New role" : `Duplicate ${seed.from}`}
      description="Nothing is made until you create it. You can change it afterwards."
      footer={
        <>
          {/* In sight beside Create role, however long the outline is. */}
          {create.error === null ? null : (
            <div className="basis-full">
              <ProblemBanner error={create.error} />
            </div>
          )}
          <DialogCancel onClick={() => guarded(onClose)} />
          <GatedButton
            gate={gate}
            variant="default"
            type="submit"
            form={formId}
            disabled={trimmed === ""}
            loading={create.isPending}
          >
            Create role
          </GatedButton>
        </>
      }
    >
      <div className="flex flex-col gap-3" inert={create.isPending}>
        {/* The name alone is the form: Enter in the outline's filter must not make the role. */}
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Field label="Name">
            {(id) => (
              <Input
                id={id}
                data-autofocus
                maxLength={MAX_NAME}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            )}
          </Field>
        </form>
        <PermissionOutline
          label="Permissions for the new role"
          held={held}
          elsewhere
          floor="noted"
          listed={listedIn(home)}
          scope={homeScope(home)}
          along={along}
          onChange={(next, came) => {
            setHeld(next);
            setAlong(came);
          }}
        />
      </div>
      <DiscardDraft leave={leave}>
        {trimmed === "" ? "This new role" : trimmed} has not been created.
      </DiscardDraft>
    </Dialog>
  );
}
