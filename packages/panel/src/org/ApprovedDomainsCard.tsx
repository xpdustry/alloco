import { ApprovedDomains } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { orgDomainVerificationQuery, useSetOrgDomainVerification } from "../api/network.ts";
import { usePinned } from "../api/seen.ts";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { entryProblem } from "./approvedDomains.ts";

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

function AddForm({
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
  const [typed, setTyped] = useState("");
  const entry = ApprovedDomains.normalize(typed);
  const problem = entryProblem(typed, approved);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (entry === "" || problem !== null) return;
        set.save([...approved, entry], () => setTyped(""));
      }}
    >
      <Field
        label="Approve a domain"
        hint="example.org approves that name alone; *.example.org every name beneath it, but not example.org itself."
        error={problem}
      >
        {(id, hint) => (
          <div className="flex gap-2">
            <Input
              id={id}
              className="min-w-0 flex-1 font-mono"
              aria-describedby={hint}
              autoComplete="off"
              spellCheck={false}
              placeholder="*.example.org"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
            <GatedButton
              gate={gate}
              type="submit"
              className="text-foreground"
              loading={set.isPending}
              disabled={entry === "" || problem !== null}
            >
              Approve
            </GatedButton>
          </div>
        )}
      </Field>
      <ProblemBanner error={set.error} />
    </form>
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
    return (
      <p className="text-xs text-muted-foreground">
        No approved domains: every claim needs its TXT record or a proven zone.
      </p>
    );
  }
  return (
    <>
      <ul aria-label="Approved domains" className="divide-y rounded-lg border">
        {approved.map((entry) => (
          <li key={entry} className="flex items-center gap-3 px-3 py-2">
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
}: {
  readonly org: string;
  readonly verification: Verification;
  readonly gate: Capability;
}) {
  const pinned = usePinned(verification);
  if (pinned.moved) pinned.rebase(verification);
  return (
    <CardBody className="flex flex-col gap-4">
      <Entries org={org} pinned={pinned} gate={gate} />
      {gate.state === "denied" ? null : <AddForm org={org} pinned={pinned} gate={gate} />}
    </CardBody>
  );
}

/** The domains a node admin approved for this organisation, whose claims skip ownership proof. */
export function ApprovedDomainsCard({ org }: { readonly org: string }) {
  const read = useCapability({ action: "network.read", targets: { scope: `org:${org}` } });
  const gate = useCapability({ action: "org.setDomainVerification", targets: { org } });
  const verification = useQuery({ ...orgDomainVerificationQuery(org), enabled: read.allowed });
  if (!read.allowed) return null;
  return (
    <Card>
      <CardHeader
        title="Approved domains"
        description="Claims of these domains are verified as soon as they are made, without a TXT record. Only node admins change this list; removing a domain does not unverify domains already verified."
      />
      <Loaded query={verification} className="m-4">
        {(loaded) => <Approved org={org} verification={loaded} gate={gate} />}
      </Loaded>
    </Card>
  );
}
