import { ApprovedDomains } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { orgDomainVerificationQuery, useSetOrgDomainVerification } from "../api/network.ts";
import { usePinned } from "../api/seen.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { WideRow } from "../ui/FieldRow.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Group, Words } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { entryProblem } from "./approvedDomains.ts";
import { FormDialog } from "./FormDialog.tsx";

type Verification = Schemas["OrgDomainVerification"];
type Pinned = ReturnType<typeof usePinned<Verification>>;

/**
 * Saves the whole list against one pinned revision, shared by adding and removing: it follows
 * each save and each refetch, so only a change made elsewhere since is refused as stale.
 */
const useSave = (org: string, pinned: Pinned) => {
  const set = useSetOrgDomainVerification(org);
  return {
    ...set,
    save: (approvedDomains: ReadonlyArray<string>, onSaved: () => void) =>
      set.mutate(
        { revision: pinned.revision, approvedDomains: [...approvedDomains] },
        {
          onSuccess: (saved) => {
            pinned.rebase(saved);
            onSaved();
          },
        },
      ),
  };
};

function ApproveDialog({
  org,
  pinned,
  onClose,
}: {
  readonly org: string;
  readonly pinned: Pinned;
  readonly onClose: () => void;
}) {
  const set = useSave(org, pinned);
  const approved = pinned.base.approvedDomains;
  const [typed, setTyped] = useState("");
  const entry = ApprovedDomains.normalize(typed);
  const problem = entryProblem(typed, approved);
  return (
    <FormDialog
      title="Approve a domain"
      submitLabel="Approve"
      pending={set.isPending}
      ready={entry !== "" && problem === null}
      error={set.error}
      onSubmit={() => set.save([...approved, entry], onClose)}
      onClose={onClose}
    >
      <Field
        label="Domain"
        hint="Use example.org for that name alone or *.example.org for its subdomains."
        error={problem}
      >
        {(id, hint) => (
          <Input
            id={id}
            data-autofocus
            className="font-mono"
            aria-describedby={hint}
            aria-invalid={problem !== null || undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder="*.example.org"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}

function Entries({
  org,
  pinned,
  gate,
}: {
  readonly org: string;
  readonly pinned: Pinned;
  readonly gate: Capability;
}) {
  const set = useSave(org, pinned);
  const approved = pinned.base.approvedDomains;
  const [asking, setAsking] = useState<string | null>(null);
  const ask = (entry: string | null) => {
    set.reset();
    setAsking(entry);
  };
  if (approved.length === 0) {
    return <WideRow className="text-sm text-muted-foreground">No approved domains yet.</WideRow>;
  }
  return (
    <>
      <ul aria-label="Approved domains" className="divide-y">
        {approved.map((entry) => (
          <li
            key={entry}
            className="flex min-h-11 items-center gap-3 px-4 py-2 pointer-coarse:py-1.5"
          >
            <span className="min-w-0 flex-1 font-mono text-xs break-all">{entry}</span>
            {gate.state === "denied" ? null : (
              <GatedButton
                gate={gate}
                size="xs"
                variant="ghost"
                aria-label={`Remove ${entry}`}
                onClick={() => ask(entry)}
              >
                Remove
              </GatedButton>
            )}
          </li>
        ))}
      </ul>
      {asking === null ? null : (
        <ConfirmDialog
          title={`Stop approving ${asking}?`}
          confirmLabel="Remove"
          pending={set.isPending}
          error={set.error}
          onClose={() => ask(null)}
          onConfirm={() =>
            set.save(
              approved.filter((each) => each !== asking),
              () => setAsking(null),
            )
          }
        >
          New claims of it need their TXT record again. Domains already verified stay verified.
        </ConfirmDialog>
      )}
    </>
  );
}

function Approved({
  org,
  verification,
  gate,
  approving,
  onClose,
}: {
  readonly org: string;
  readonly verification: Verification;
  readonly gate: Capability;
  readonly approving: boolean;
  readonly onClose: () => void;
}) {
  const pinned = usePinned(verification);
  if (pinned.moved) pinned.rebase(verification);
  return (
    <>
      <Entries org={org} pinned={pinned} gate={gate} />
      {approving ? <ApproveDialog org={org} pinned={pinned} onClose={onClose} /> : null}
    </>
  );
}

/** The domains a node admin approved for this organisation, whose claims skip ownership proof. */
export function ApprovedDomainsCard({ org }: { readonly org: string }) {
  const read = useCapability({ action: "network.read", targets: { scope: `org:${org}` } });
  const gate = useCapability({ action: "org.setDomainVerification", targets: { org } });
  const verification = useQuery({ ...orgDomainVerificationQuery(org), enabled: read.allowed });
  const [approving, setApproving] = useState(false);
  if (!read.allowed) return null;
  return (
    <Group
      icon="globe"
      title="Approved domains"
      description="A node admin can approve domains to skip TXT verification."
      actions={
        gate.state === "denied" ? undefined : (
          <GatedButton gate={gate} onClick={() => setApproving(true)}>
            <Icon name="plus" />
            <Words rest="a domain">Approve</Words>
          </GatedButton>
        )
      }
    >
      <Loaded query={verification} className="m-4">
        {(loaded) => (
          <Approved
            org={org}
            verification={loaded}
            gate={gate}
            approving={approving}
            onClose={() => setApproving(false)}
          />
        )}
      </Loaded>
    </Group>
  );
}
