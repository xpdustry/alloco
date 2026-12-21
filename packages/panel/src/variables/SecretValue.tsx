/** Secret variable cell. Plaintext lives only in component state (never in TanStack Query) and clears on hide, unmount, or loss of reveal permission. */
import { Eye, EyeOff } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { problemText } from "../api/problem.ts";
import { revealSecret, type VariableOwner } from "../api/variables.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { copy, CopyTarget, CopyValue } from "../ui/CopyValue.tsx";
import { Icon } from "../ui/Icons.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { SecretReveal } from "./reveal.ts";

export const SECRET_BADGE = (
  <Badge tone="outline">
    <Icon name="key" className="size-3" />
    Secret
  </Badge>
);

function RevealableSecret({
  owner,
  name,
}: {
  readonly owner: VariableOwner;
  readonly name: string;
}) {
  const reveal = useState(
    () =>
      new SecretReveal(
        () =>
          revealSecret(owner, name).catch((error: unknown) => {
            toast("danger", `Could not reveal ${name}`, problemText(error));
            return null;
          }),
        (text, onCopied) => copy(text, name, onCopied),
      ),
  )[0];
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- holds the revealed plaintext only while mounted: unmounting drops it and any reveal response still in flight.
  useEffect(() => reveal.release, [reveal]);
  const { shown, busy, copied } = useSyncExternalStore(reveal.subscribe, reveal.getSnapshot);
  return (
    <>
      {shown === null ? (
        <CopyTarget
          aria-label={`Copy ${name}`}
          copied={copied}
          disabled={busy !== null}
          onClick={() => void reveal.copyOut()}
          className="items-center py-0"
        >
          {SECRET_BADGE}
        </CopyTarget>
      ) : (
        <CopyValue text={shown} what={name} long="wrap" />
      )}
      <Tooltip content={shown === null ? "Reveal" : "Hide"}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          aria-label={shown === null ? `Reveal ${name}` : `Hide ${name}`}
          aria-pressed={shown !== null}
          loading={busy === "reveal"}
          disabled={busy !== null}
          onClick={() => void reveal.toggle()}
        >
          {shown === null ? <Eye /> : <EyeOff />}
        </Button>
      </Tooltip>
    </>
  );
}

export function SecretValue({
  owner,
  variable,
}: {
  readonly owner: VariableOwner;
  readonly variable: Schemas["Variable"];
}) {
  // Strict mode hides revealed plaintext immediately while permissions revalidate.
  const allowed = useCapability(
    { action: "secret.reveal", targets: { scope: `${owner.kind}:${owner.id}` } },
    { strict: true },
  );
  return (
    <span className="flex min-w-0 items-center gap-2.5 pointer-coarse:gap-3">
      {allowed.allowed ? (
        <RevealableSecret
          key={`${owner.kind}:${owner.id}:${variable.key}`}
          owner={owner}
          name={variable.key}
        />
      ) : (
        SECRET_BADGE
      )}
    </span>
  );
}
