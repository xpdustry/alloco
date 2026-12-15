import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";

import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { usePinnedOrNone, type SeenRevision } from "../api/seen.ts";
import {
  policiesQuery,
  useCreateBackupPolicy,
  useDeleteBackupPolicy,
  useUpdateBackupPolicy,
} from "../api/storage.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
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

/** What a policy is saved with. */
interface Saved {
  readonly name: string;
  readonly tiers: Tiers;
  readonly destination: Destination;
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

function Facts({
  label,
  className,
  children,
}: {
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-sm font-medium">{children}</span>
    </div>
  );
}

const changedFrom = (initial: Draft, draft: Draft) =>
  draft.name.trim() !== initial.name ||
  !sameTiers(draft.tiers, initial.tiers) ||
  !sameDestination(draft.destination, initial.destination);

function StaleDraft({
  stale,
  onRestart,
}: {
  readonly stale: boolean;
  readonly onRestart: () => void;
}) {
  if (!stale) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <span>
        This policy was updated while you were editing. Reload the latest version before saving.
      </span>
      <Button size="sm" variant="ghost" onClick={onRestart}>
        Reload latest
      </Button>
    </div>
  );
}

const readyToSave = (check: {
  readonly problem: string | null;
  readonly changed: boolean;
  readonly ladderValid: boolean;
  readonly stale: boolean;
}) => check.problem === null && check.changed && check.ladderValid && !check.stale;

function EditorActions({
  isNew,
  ready,
  pending,
  onCancel,
  onDelete,
}: {
  readonly isNew: boolean;
  readonly ready: boolean;
  readonly pending: boolean;
  readonly onCancel: () => void;
  readonly onDelete: (() => void) | null;
}) {
  return (
    <div className="flex items-center gap-2 border-t border-border pt-4">
      {onDelete === null ? null : (
        <Button variant="destructive" size="sm" className="touch-target" onClick={onDelete}>
          <Icon name="trash" />
          Delete
        </Button>
      )}
      <Button variant="ghost" size="sm" className="touch-target ml-auto" onClick={onCancel}>
        {isNew ? "Discard" : "Cancel"}
      </Button>
      <Button
        variant="default"
        size="sm"
        type="submit"
        className="touch-target"
        disabled={!ready}
        loading={pending}
      >
        {isNew ? "Create policy" : "Save"}
      </Button>
    </div>
  );
}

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

function Editor({
  org,
  target,
  initial,
  policy,
  others,
  isNew,
  canEdit,
  save,
  onSave,
  onCancel,
  onDelete,
}: {
  readonly org: string;
  readonly target: string;
  readonly initial: Draft;
  readonly policy: Policy | null;
  readonly others: ReadonlyArray<Policy>;
  readonly isNew: boolean;
  readonly canEdit: boolean;
  readonly save: { readonly isPending: boolean; readonly error: unknown };
  readonly onSave: (saved: Saved, revision: SeenRevision | null) => void;
  readonly onCancel: () => void;
  readonly onDelete: (() => void) | null;
}) {
  const { draft, base, round, ladderValid, setLadderValid, edit, restart } = useStoredDraft(
    org,
    target,
    initial,
    policy,
  );
  const problem = nameProblem(draft.name, others);
  const shownProblem = draft.name === initial.name ? null : problem;
  const stale = policy !== null && base !== policy.revision;
  const destination = destinationIn(draft.destination);
  const ready = readyToSave({
    problem: problem ?? destinationProblem(draft.destination),
    changed: isNew || changedFrom(initial, draft),
    ladderValid,
    stale,
  });
  return (
    <form
      className="flex flex-col gap-4 px-4 pt-1 pb-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && destination !== null) {
          onSave({ name: draft.name.trim(), tiers: draft.tiers, destination }, base);
        }
      }}
    >
      <StaleDraft stale={stale} onRestart={restart} />
      <Field label="Name" className="sm:max-w-sm" error={shownProblem}>
        {(id, note) => (
          <Input
            id={id}
            autoFocus={isNew}
            disabled={!canEdit}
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
        disabled={!canEdit}
        onChange={(tiers) => edit({ ...draft, tiers })}
        onValidChange={setLadderValid}
      />
      <div className="border-t border-border pt-4">
        {canEdit ? (
          <DestinationFields
            org={org}
            draft={draft.destination}
            initial={initial.destination}
            onChange={(next) => edit({ ...draft, destination: next })}
          />
        ) : (
          <Facts label="Destination">
            {policy === null ? "This node" : destinationOf(policy.destination)}
          </Facts>
        )}
      </div>
      <ProblemBanner error={save.error} />
      {canEdit ? (
        <EditorActions
          isNew={isNew}
          ready={ready}
          pending={save.isPending}
          onCancel={onCancel}
          onDelete={onDelete}
        />
      ) : null}
    </form>
  );
}

function NewPolicy({
  org,
  others,
  onClose,
}: {
  readonly org: string;
  readonly others: ReadonlyArray<Policy>;
  readonly onClose: () => void;
}) {
  const create = useCreateBackupPolicy(org);
  return (
    <li className="bg-muted/25 pt-3">
      <Editor
        org={org}
        target={NEW}
        initial={{ name: "", tiers: NEW_TIERS, destination: LOCAL_DRAFT }}
        policy={null}
        others={others}
        isNew
        canEdit
        save={create}
        onSave={(saved) => create.mutate(saved, { onSuccess: onClose })}
        onCancel={onClose}
        onDelete={null}
      />
    </li>
  );
}

function PolicyEditor({
  org,
  policy,
  others,
  canEdit,
  onClose,
  onDelete,
}: {
  readonly org: string;
  readonly policy: Policy;
  readonly others: ReadonlyArray<Policy>;
  readonly canEdit: boolean;
  readonly onClose: () => void;
  readonly onDelete: (() => void) | null;
}) {
  const update = useUpdateBackupPolicy();
  const initial: Draft = {
    name: policy.name,
    tiers: keptTiers(policy.tiers),
    destination: destinationDraftOf(policy.destination),
  };
  return (
    <Editor
      org={org}
      target={policy.id}
      initial={initial}
      policy={policy}
      others={others}
      isNew={false}
      canEdit={canEdit}
      save={update}
      onSave={({ name, tiers, destination }, revision) => {
        const moved = !sameDestination(destinationDraftOf(destination), initial.destination);
        if (revision !== null) {
          update.mutate(
            {
              policy: policy.id,
              update: { name, tiers, revision, ...(moved ? { destination } : {}) },
            },
            { onSuccess: onClose },
          );
        }
      }}
      onCancel={onClose}
      onDelete={onDelete}
    />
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
        <Tooltip
          content={
            <span className="flex flex-col">
              {tierLines(policy.tiers).map((line) => (
                <span key={line}>{line}</span>
              ))}
            </span>
          }
        >
          <span className="flex items-center gap-1.5">
            <Glyph tiers={policy.tiers} />
            <span className="sr-only">{tierLines(policy.tiers).join(". ")}</span>
          </span>
        </Tooltip>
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

function PolicyRow({
  org,
  policy,
  others,
  open,
  canEdit,
  onOpenChange,
  onDelete,
}: {
  readonly org: string;
  readonly policy: Policy;
  readonly others: ReadonlyArray<Policy>;
  readonly open: boolean;
  readonly canEdit: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly onDelete: (() => void) | null;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <Disclosure.Root
      render={<li />}
      open={open}
      onOpenChange={onOpenChange}
      className={cn(open && "bg-muted/25")}
    >
      <Disclosure.Trigger
        ref={trigger}
        className="flex w-full items-center gap-3 px-4 py-3 text-left focus-ring-inset transition-colors hover:bg-accent/40"
      >
        <Summary policy={policy} />
        <Icon
          name="chevronDown"
          className={cn(
            "shrink-0 text-muted-foreground motion-safe:transition-transform",
            open && "rotate-180",
          )}
        />
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <PolicyEditor
          org={org}
          policy={policy}
          others={others}
          canEdit={canEdit}
          onClose={() => {
            if (trigger.current?.getAttribute("aria-expanded") !== "true") return;
            trigger.current.focus({ preventScroll: true });
            onOpenChange(false);
          }}
          onDelete={onDelete}
        />
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

const NONE = "";

function DeletePolicyDialog({
  policy,
  others,
  onDeleted,
  onClose,
}: {
  readonly policy: Policy;
  readonly others: ReadonlyArray<Policy>;
  readonly onDeleted: () => void;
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
          { onSuccess: onDeleted },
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

export function BackupPolicies({ org }: { readonly org: string }) {
  const policies = useQuery(policiesQuery(org));
  const creating = useCapability({ action: "org.update", targets: { org } });
  const editing = useCapability({ action: "backupPolicy.update", targets: { org } });
  const removing = useCapability({ action: "backupPolicy.delete", targets: { org } });
  const [open, setOpen] = useState<string | null>(() => {
    const target = policyDrafts.read(org)?.target;
    return target === undefined || target === NEW ? null : target;
  });
  const [fresh, setFresh] = useState(() => policyDrafts.read(org)?.target === NEW);
  const drop = (target: string | null) => {
    if (target !== null && policyDrafts.read(org)?.target === target) policyDrafts.write(org, null);
  };
  const openRow = (policy: string | null) => {
    drop(open);
    setOpen(policy);
  };
  const [deleting, setDeleting] = useState<Policy | null>(null);
  const read = remoteOf(policies, (data) => data.policies);
  const list = dataOf(read);
  const othersOf = (policy: Policy) => (list ?? []).filter((other) => other.id !== policy.id);
  const add = (
    <GatedButton
      gate={creating}
      size="sm"
      className="touch-target"
      disabled={fresh}
      onClick={() => {
        openRow(null);
        setFresh(true);
      }}
    >
      <Icon name="plus" />
      New policy
    </GatedButton>
  );
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            Backup policies
            {list === undefined ? null : <Badge className="tabular-nums">{list.length}</Badge>}
          </span>
        }
        description="Shared across all volumes in this organisation. Automatic pruning only removes scheduled backups."
        actions={add}
      />
      <Remote
        data={read}
        retrying={policies.isFetching}
        className="m-4"
        empty={
          fresh ? undefined : (
            <EmptyState icon="history" title="No backup policies" action={add}>
              Create a policy to back up volumes on a schedule and automatically prune old backups.
            </EmptyState>
          )
        }
      >
        {(list) => (
          <ul className="divide-y divide-border/60">
            {fresh ? (
              <NewPolicy
                org={org}
                others={list}
                onClose={() => {
                  drop(NEW);
                  setFresh(false);
                }}
              />
            ) : null}
            {list.map((policy) => (
              <PolicyRow
                key={policy.id}
                org={org}
                policy={policy}
                others={othersOf(policy)}
                open={open === policy.id}
                canEdit={editing.allowed}
                onOpenChange={(next) => {
                  if (next) openRow(policy.id);
                  else if (open === policy.id) openRow(null);
                }}
                onDelete={removing.allowed ? () => setDeleting(policy) : null}
              />
            ))}
          </ul>
        )}
      </Remote>
      {deleting === null ? null : (
        <DeletePolicyDialog
          policy={deleting}
          others={othersOf(deleting)}
          onDeleted={() => {
            setDeleting(null);
            openRow(null);
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </Card>
  );
}
