import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { usePinnedOrNone } from "../api/seen.ts";
import {
  policiesQuery,
  useCreateBackupPolicy,
  useDeleteBackupPolicy,
  useUpdateBackupPolicy,
} from "../api/storage.ts";
import { FormDialog } from "../org/FormDialog.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Group } from "../ui/Group.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { Menu } from "../ui/Menu.tsx";
import {
  type DestinationDraft,
  destinationDraftOf,
  destinationIn,
  destinationProblem,
  LOCAL_DRAFT,
  sameDestination,
} from "./destinationDraft.ts";
import { DestinationFields } from "./DestinationFields.tsx";
import { Glyph, keptTiers, LadderEditor, summaryOf, tierLines, type Tiers } from "./Ladder.tsx";
import { policyDrafts } from "./policyDraft.ts";

type Policy = Schemas["BackupPolicy"];
type Destination = Schemas["BackupDestination"];

export const destinationOf = (destination: Destination) =>
  destination.kind === "local" ? "This node" : `S3: ${destination.bucket}`;

const NEW = "new";

const NEW_TIERS: Tiers = { daily: 7 };

interface Draft {
  readonly name: string;
  readonly tiers: Tiers;
  readonly destination: DestinationDraft;
}

const sameTiers = (a: Tiers, b: Tiers) => JSON.stringify(a) === JSON.stringify(b);

/** The contract's `Name`: trimmed, 1 to 64 characters. */
const MAX_NAME = 64;

const nameProblem = (name: string, others: ReadonlyArray<Policy>) => {
  const trimmed = name.trim();
  if (trimmed === "") return "Enter a policy name.";
  if (trimmed.length > MAX_NAME) return `Keep the name to ${MAX_NAME} characters.`;
  return others.some((other) => other.name === trimmed)
    ? "A policy with this name already exists."
    : null;
};

const changedFrom = (initial: Draft, draft: Draft) =>
  draft.name.trim() !== initial.name ||
  !sameTiers(draft.tiers, initial.tiers) ||
  !sameDestination(draft.destination, initial.destination);

/** Restores any sessionStorage draft and pins the revision it started from so concurrent saves trigger a conflict. */
const useStoredDraft = (org: string, target: string, initial: Draft, policy: Policy | null) => {
  const [stored] = useState(() => {
    const found = policyDrafts.read(org);
    return found?.target === target ? found : null;
  });
  const [draft, setDraft] = useState<Draft>(() =>
    stored === null
      ? initial
      : {
          name: stored.name,
          tiers: stored.tiers,
          destination: stored.destination ?? initial.destination,
        },
  );
  const pinned = usePinnedOrNone(policy);
  const [restored, setRestored] = useState(() => stored?.revision ?? null);
  const base = restored ?? pinned.revision;
  const [ladderValid, setLadderValid] = useState(true);
  // Remounts the ladder editor to reset local input state when restarting the draft.
  const [round, setRound] = useState(0);
  const edit = (next: Draft) => {
    setDraft(next);
    policyDrafts.write(org, { target, ...next, ...(base === null ? {} : { revision: base }) });
  };
  const restart = () => {
    setDraft(initial);
    setRestored(null);
    pinned.rebase(policy);
    setLadderValid(true);
    setRound((previous) => previous + 1);
    policyDrafts.write(org, null);
  };
  return { draft, base, round, ladderValid, setLadderValid, edit, restart };
};

/** A policy's name, retention and destination: a new one's, or `policy`'s. */
function PolicyDialog({
  org,
  policy,
  others,
  onClose,
}: {
  readonly org: string;
  readonly policy: Policy | null;
  readonly others: ReadonlyArray<Policy>;
  readonly onClose: () => void;
}) {
  const create = useCreateBackupPolicy(org);
  const update = useUpdateBackupPolicy();
  const isNew = policy === null;
  const initial: Draft = isNew
    ? { name: "", tiers: NEW_TIERS, destination: LOCAL_DRAFT }
    : {
        name: policy.name,
        tiers: keptTiers(policy.tiers),
        destination: destinationDraftOf(policy.destination),
      };
  const { draft, base, round, ladderValid, setLadderValid, edit, restart } = useStoredDraft(
    org,
    policy?.id ?? NEW,
    initial,
    policy,
  );
  const problem = nameProblem(draft.name, others);
  const shownProblem = draft.name === initial.name ? null : problem;
  const stale = policy !== null && base !== policy.revision;
  const destination = destinationIn(draft.destination);
  const submit = () => {
    if (destination === null) return;
    const saved = { name: draft.name.trim(), tiers: draft.tiers };
    if (policy === null) {
      create.mutate({ ...saved, destination }, { onSuccess: onClose });
      return;
    }
    if (base === null) return;
    const moved = !sameDestination(destinationDraftOf(destination), initial.destination);
    update.mutate(
      {
        policy: policy.id,
        update: { ...saved, revision: base, ...(moved ? { destination } : {}) },
      },
      { onSuccess: onClose },
    );
  };
  return (
    <FormDialog
      title={isNew ? "New backup policy" : `Edit ${policy.name}`}
      submitLabel={isNew ? "Create policy" : "Save"}
      side="wide"
      pending={create.isPending || update.isPending}
      ready={
        problem === null &&
        destinationProblem(draft.destination) === null &&
        (isNew || changedFrom(initial, draft)) &&
        ladderValid &&
        !stale
      }
      error={create.error ?? update.error}
      onSubmit={submit}
      onClose={onClose}
    >
      <ChangedSince moved={stale} onRestart={restart} />
      <Field label="Name" className="sm:max-w-sm" error={shownProblem}>
        {(id, note) => (
          <Input
            id={id}
            data-autofocus={isNew || undefined}
            value={draft.name}
            maxLength={MAX_NAME}
            // An emptied name would otherwise read as the one it replaces.
            placeholder={isNew ? "nightly" : undefined}
            aria-invalid={shownProblem !== null || undefined}
            aria-describedby={note}
            onChange={(event) => edit({ ...draft, name: event.target.value })}
          />
        )}
      </Field>
      <LadderEditor
        key={round}
        tiers={draft.tiers}
        onChange={(tiers) => edit({ ...draft, tiers })}
        onValidChange={setLadderValid}
      />
      <div className="border-t border-border pt-4">
        <DestinationFields
          org={org}
          draft={draft.destination}
          initial={initial.destination}
          onChange={(next) => edit({ ...draft, destination: next })}
        />
      </div>
    </FormDialog>
  );
}

function Summary({ policy }: { readonly policy: Policy }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
        <span className="min-w-0 font-medium wrap-anywhere">{policy.name}</span>
        <span className="text-muted-foreground">{summaryOf(policy.tiers)}</span>
      </div>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <Glyph tiers={policy.tiers} />
        {tierLines(policy.tiers).map((line) => (
          <span key={line}>{line}</span>
        ))}
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon
            name={policy.destination.kind === "local" ? "server" : "globe"}
            className="size-3.5 shrink-0"
          />
          <span className="min-w-0 wrap-anywhere">{destinationOf(policy.destination)}</span>
        </span>
      </div>
    </div>
  );
}

const NONE = "";

function DeletePolicyDialog({
  policy,
  others,
  onClose,
}: {
  readonly policy: Policy;
  readonly others: ReadonlyArray<Policy>;
  readonly onClose: () => void;
}) {
  const remove = useDeleteBackupPolicy();
  const [to, setTo] = useState(others[0]?.id ?? NONE);
  const target = others.find((other) => other.id === to);
  return (
    <ConfirmDialog
      title={`Delete ${policy.name}?`}
      confirmLabel="Delete policy"
      pending={remove.isPending}
      error={remove.error}
      onClose={onClose}
      onConfirm={() =>
        remove.mutate(
          { policy: policy.id, replacement: target === undefined ? null : target.id },
          { onSuccess: onClose },
        )
      }
    >
      <p>
        {target === undefined
          ? "Volumes using this policy will no longer be backed up automatically."
          : `Volumes using this policy will switch to ${target.name}.`}{" "}
        Existing backups are kept until you delete them.
      </p>
      <Field label="Reassign volumes to">
        {(id) => (
          <Select
            id={id}
            value={to}
            options={[
              ...others.map((other) => ({ value: other.id, label: other.name })),
              { value: NONE, label: "No scheduled backups" },
            ]}
            onValueChange={setTo}
          />
        )}
      </Field>
    </ConfirmDialog>
  );
}

type Asking =
  | { readonly kind: "new" }
  | { readonly kind: "edit" | "delete"; readonly policy: string };

/** A reload brings back the dialog whose draft it kept. */
const draftIn = (org: string): Asking | null => {
  const target = policyDrafts.read(org)?.target;
  if (target === undefined) return null;
  return target === NEW ? { kind: "new" } : { kind: "edit", policy: target };
};

/** Finds the policy in the live list, so a change made elsewhere reaches an open edit. */
function AskDialog({
  org,
  asking,
  list,
  onClose,
}: {
  readonly org: string;
  readonly asking: Asking;
  readonly list: ReadonlyArray<Policy>;
  readonly onClose: () => void;
}) {
  if (asking.kind === "new") {
    return <PolicyDialog org={org} policy={null} others={list} onClose={onClose} />;
  }
  const policy = list.find((each) => each.id === asking.policy);
  if (policy === undefined) return null;
  const others = list.filter((each) => each !== policy);
  return asking.kind === "edit" ? (
    <PolicyDialog org={org} policy={policy} others={others} onClose={onClose} />
  ) : (
    <DeletePolicyDialog policy={policy} others={others} onClose={onClose} />
  );
}

export function BackupPolicies({ org }: { readonly org: string }) {
  const policies = useQuery(policiesQuery(org));
  const creating = useCapability({ action: "org.update", targets: { org } });
  const editing = useCapability({ action: "backupPolicy.update", targets: { org } });
  const removing = useCapability({ action: "backupPolicy.delete", targets: { org } });
  const [asking, setAsking] = useState(() => draftIn(org));
  const read = remoteOf(policies, (data) => data.policies);
  const list = dataOf(read);
  const readOnly = editing.state === "denied" && removing.state === "denied";
  const add =
    creating.state === "denied" ? undefined : (
      <GatedButton gate={creating} size="sm" onClick={() => setAsking({ kind: "new" })}>
        <Icon name="plus" />
        New policy
      </GatedButton>
    );
  return (
    <Group
      icon="archive"
      title="Backup policies"
      count={list?.length}
      description="Shared across all volumes in this organisation. Automatic pruning only removes scheduled backups."
      actions={add}
    >
      <Remote
        data={read}
        retrying={policies.isFetching}
        className="m-4"
        empty={
          <EmptyState icon="history" title="No backup policies">
            Create a policy to back up volumes on a schedule and automatically prune old backups.
          </EmptyState>
        }
      >
        {(list) => (
          <ul className="divide-y divide-border/60">
            {list.map((policy) => (
              <li key={policy.id} className="flex items-center gap-3 px-4 py-3">
                <Summary policy={policy} />
                {readOnly ? null : (
                  <Menu
                    label={`Actions for ${policy.name}`}
                    align="end"
                    className="ends-row"
                    entries={[
                      {
                        key: "edit",
                        label: "Edit",
                        disabled: !editing.allowed,
                        reason: editing.reason,
                        onSelect: () => setAsking({ kind: "edit", policy: policy.id }),
                      },
                      {
                        key: "delete",
                        label: "Delete",
                        danger: true,
                        disabled: !removing.allowed,
                        reason: removing.reason,
                        onSelect: () => setAsking({ kind: "delete", policy: policy.id }),
                      },
                    ]}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </Remote>
      {asking === null || list === undefined ? null : (
        <AskDialog
          org={org}
          asking={asking}
          list={list}
          onClose={() => {
            policyDrafts.write(org, null);
            setAsking(null);
          }}
        />
      )}
    </Group>
  );
}
