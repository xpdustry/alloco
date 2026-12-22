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

/** The choices that end later than `expiresAt`, counted from `now`: never one that shortens it. */
const laterThan = (expiresAt: string, now: number) =>
  EXPIRIES.filter((choice) => {
    const until = expiresAtOf(choice.value, now);
    return until === null || Date.parse(until) > Date.parse(expiresAt);
  });

/**
 * Moves a live token's expiry to a later date counted from now, or to never: what its expiry
 * warning asks for. Its grants stay as they are.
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
  const current = token.expiresAt ?? "";
  // Counted from when it opened, so a choice does not slip under the current date as time passes.
  const [choices] = useState(() => laterThan(current, now));
  const [expiry, setExpiry] = useState<Expiry>(choices[0]?.value ?? "never");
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
        <Pills label="Expires" value={expiry} choices={choices} onChange={setExpiry} />
        <p className="text-sm text-muted-foreground">
          Now it expires <Time at={current} className="text-foreground" />.{" "}
          {expiresAt === null ? (
            "Extended, it stays active until you revoke it."
          ) : (
            <>
              Extended, it expires <Time at={expiresAt} className="text-foreground" />.
            </>
          )}
        </p>
        <ProblemBanner error={update.error} />
      </div>
    </Dialog>
  );
}
