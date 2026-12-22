import { useState } from "react";

import { useUpdateToken } from "../api/auth.ts";
import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Time, useNow } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { EXPIRIES, type Expiry, expiresAtOf } from "./tokenDraft.ts";

/**
 * Moves a live token's expiry to a new date counted from now, or to never: what its expiry warning
 * asks for. Its grants stay as they are.
 */
export function ExtendTokenDialog({
  token,
  onClose,
}: {
  readonly token: Schemas["AgentToken"];
  readonly onClose: () => void;
}) {
  const update = useUpdateToken();
  const now = useNow();
  const [expiry, setExpiry] = useState<Expiry>("30");
  const expiresAt = expiresAtOf(expiry, now);
  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!update.isPending}
      title={`Extend ${token.name}`}
      footer={
        <>
          <DialogCancel disabled={update.isPending} onClick={onClose} />
          <Button
            variant="default"
            loading={update.isPending}
            onClick={() =>
              update.mutate(
                { tokenId: token.id, update: { expiresAt } },
                {
                  onSuccess: () => {
                    toast("success", `Extended ${token.name}`);
                    onClose();
                  },
                },
              )
            }
          >
            Extend
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Pills label="Expires" value={expiry} choices={EXPIRIES} onChange={setExpiry} />
        <p className="text-sm text-muted-foreground">
          {expiresAt === null ? (
            "It stays active until you revoke it."
          ) : (
            <>
              It expires <Time at={expiresAt} className="text-foreground" />, counted from now.
            </>
          )}
        </p>
        <ProblemBanner error={update.error} />
      </div>
    </Dialog>
  );
}
