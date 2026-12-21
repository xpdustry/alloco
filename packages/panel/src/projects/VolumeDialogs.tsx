import { Retention } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { useOrgUsageIfReadable } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { usePinned } from "../api/seen.ts";
import {
  backupsQuery,
  useCreateVolume,
  useDeleteVolume,
  useResizeVolume,
  volumeUsageQuery,
} from "../api/storage.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { ceilingIn, freeIn } from "../org/budget.ts";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input, Select } from "../ui/Field.tsx";
import { Frozen } from "../ui/FormSurface.tsx";
import { Icon } from "../ui/Icons.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { DISK_STOPS, stopsAround } from "../ui/sliderStops.ts";
import { SaveFooter, SaveNotice, useUnitSave, type UnitSave } from "../units/UnitSave.tsx";
import { Advanced } from "./Advanced.tsx";
import {
  mountEdit,
  moveEdit,
  moveProblem,
  readOnlyEdit,
  targetProblem,
  unmountEdit,
  type MountEdit,
} from "./mounts.ts";
import { bytesOf, capOf, capProblem, ownerOf, volumeOwnerOf } from "./volumeCap.ts";
import { VolumeUsage } from "./VolumeUsage.tsx";

type Volume = Schemas["Volume"];
type Unit = Schemas["Unit"];

function CapSlider({
  org,
  label,
  cap,
  own,
  error,
  className,
  onChange,
}: {
  readonly org: string;
  readonly label: string;
  readonly cap: string;
  readonly own?: number;
  readonly error?: string | null;
  readonly className?: string | undefined;
  readonly onChange: (cap: string) => void;
}) {
  const { usage } = useOrgUsageIfReadable(org);
  return (
    <ResourceSlider
      label={label}
      unit="GiB"
      stops={stopsAround(DISK_STOPS, ceilingIn(usage, "diskMiB"), cap)}
      available={freeIn(usage, "diskMiB", own)}
      value={cap}
      error={error}
      className={className}
      onChange={onChange}
    />
  );
}

function IdField({
  label,
  value,
  invalid,
  hint,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly invalid: boolean;
  readonly hint?: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Field
      label={label}
      error={invalid ? "Enter a whole number (0 or higher), or leave both blank." : null}
      hint={hint}
    >
      {(field, described) => (
        <Input
          id={field}
          type="number"
          min="0"
          placeholder="Auto"
          value={value}
          aria-describedby={described}
          aria-invalid={invalid || undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

function OwnerFields({
  uid,
  gid,
  onUid,
  onGid,
}: {
  readonly uid: string;
  readonly gid: string;
  readonly onUid: (uid: string) => void;
  readonly onGid: (gid: string) => void;
}) {
  const invalid = volumeOwnerOf(uid, gid) === null;
  const auto = uid.trim() === "" && gid.trim() === "";
  return (
    <Advanced
      invalid={invalid}
      className="sm:col-span-3"
      summary={auto ? "auto (matches first server)" : `owner ${uid}:${gid}`}
    >
      <IdField
        label="Owner UID"
        value={uid}
        invalid={invalid && ownerOf(uid) === null}
        hint="Numeric user ID. Leave both IDs blank to match the first server."
        onChange={onUid}
      />
      <IdField
        label="Owner GID"
        value={gid}
        invalid={invalid && ownerOf(gid) === null}
        onChange={onGid}
      />
    </Advanced>
  );
}

export function NewVolume({
  org,
  project,
  defaultOwner,
  defaultName = "",
  onCreated,
  onClose,
}: {
  readonly org: string;
  readonly project: string;
  readonly defaultOwner?: { readonly uid: number; readonly gid: number } | null | undefined;
  readonly defaultName?: string;
  readonly onCreated?: (volume: Volume) => void;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const create = useCreateVolume(project);
  const [name, setName] = useState(defaultName);
  const [cap, setCap] = useState("10");
  const [uidText, setUidText] = useState(() => defaultOwner?.uid.toString() ?? "");
  const [gidText, setGidText] = useState(() => defaultOwner?.gid.toString() ?? "");
  const capBytes = bytesOf(cap);
  const owner = volumeOwnerOf(uidText, gidText);
  const valid = name.trim() !== "" && capBytes !== null && owner !== null;
  return (
    <Dialog
      open
      onClose={onClose}
      title="New volume"
      description="The disk limit counts towards your organisation's disk budget."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            type="submit"
            form={formId}
            disabled={!valid}
            loading={create.isPending}
          >
            Create volume
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4 sm:grid-cols-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          create.mutate(
            { name: name.trim(), capBytes, ...owner },
            {
              onSuccess: (volume) => {
                if (volume !== undefined) onCreated?.(volume);
                onClose();
              },
            },
          );
        }}
      >
        <Field label="Name" className="sm:col-span-3">
          {(field) => (
            <Input
              id={field}
              data-autofocus
              value={name}
              placeholder="world"
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </Field>
        <CapSlider
          org={org}
          label="Disk limit"
          className="sm:col-span-3"
          cap={cap}
          onChange={setCap}
        />
        <OwnerFields uid={uidText} gid={gidText} onUid={setUidText} onGid={setGidText} />
        <ProblemBanner className="sm:col-span-3" error={create.error} />
      </form>
    </Dialog>
  );
}

export function ResizeVolume({
  org,
  volume,
  onClose,
}: {
  readonly org: string;
  readonly volume: Volume;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const resize = useResizeVolume();
  const pinned = usePinned(volume);
  const usage = useQuery(volumeUsageQuery(volume.id));
  const reading =
    usage.isError || usage.data?.usage.unmeasured !== undefined ? undefined : usage.data?.usage;
  const [cap, setCap] = useState(() => capOf(volume.capBytes));
  const capBytes = bytesOf(cap);
  const problem = capProblem(capBytes, reading?.bytesUsed, reading?.inodesUsed);
  const changed = capBytes !== volume.capBytes;
  return (
    <Dialog
      open
      onClose={onClose}
      title={<span className="wrap-anywhere">Disk limit for {volume.name}</span>}
      description="Increasing the limit counts towards your organisation's disk budget."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            type="submit"
            form={formId}
            disabled={problem !== null || !changed}
            loading={resize.isPending}
          >
            Save limit
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (problem !== null || capBytes === null || !changed) return;
          resize.mutate(
            { volume: volume.id, capBytes, revision: pinned.revision },
            { onSuccess: onClose },
          );
        }}
      >
        <VolumeUsage volume={volume} query={usage} />
        <CapSlider
          org={org}
          label="New disk limit"
          cap={cap}
          own={volume.capBytes}
          error={problem}
          onChange={setCap}
        />
        <ProblemBanner error={resize.error} />
      </form>
    </Dialog>
  );
}

const whenApplied = (server: Unit) =>
  server.observedState === "running"
    ? `Applies when ${server.name} restarts.`
    : `Applies when ${server.name} starts.`;

const mountDialogDescription = (server: Unit, hasAvailable: boolean) =>
  hasAvailable ? whenApplied(server) : undefined;

function EmptyMountBody({
  org,
  server,
  totalVolumes,
  canCreate,
}: {
  readonly org: string;
  readonly server: Unit;
  readonly totalVolumes: number;
  readonly canCreate: boolean;
}) {
  return (
    <div className="flex flex-col gap-3 text-sm text-muted-foreground">
      <p>
        {totalVolumes === 0
          ? "This project has no volumes yet."
          : `All volumes in this project are already mounted on ${server.name}.`}
      </p>
      {canCreate ? null : (
        <Link
          to={paths.project(org, server.projectId, "volumes")}
          className="self-start text-foreground underline"
        >
          View project volumes
        </Link>
      )}
    </div>
  );
}

export interface MountDraft {
  readonly volumeId: string;
  readonly target: string;
  readonly readOnly: boolean;
}

export const EMPTY_MOUNT_DRAFT: MountDraft = { volumeId: "", target: "", readOnly: false };

const useMountSave = (server: Unit, onClose: () => void) =>
  useUnitSave(server, { restarts: true, onDone: onClose });

const bodyOf = (edit: MountEdit | null) => (edit === null ? null : { mounts: edit.mounts });

/** Builds mount edits against the pinned mount list and revision (not live data) so concurrent mount additions or removals trigger 409 and rebase cleanly. */
const basedOn = (save: UnitSave) => save.basis.config?.mounts ?? [];

const sendMounts = (save: UnitSave, edit: MountEdit | null) => {
  const body = bodyOf(edit);
  if (body !== null) void save.run(body, false);
};

const mountHint = (volume: Volume) => {
  const [first, ...others] = volume.mounters;
  if (first === undefined) return "Not mounted";
  return `Mounted on ${first.unitName}${others.length > 0 ? ` and ${others.length} more` : ""}`;
};

export function MountVolumeDialog({
  org,
  server,
  available,
  totalVolumes,
  draft,
  onDraft,
  onCreateVolume,
  onClose,
}: {
  readonly org: string;
  readonly server: Unit;
  readonly available: ReadonlyArray<Volume>;
  readonly totalVolumes: number;
  readonly draft: MountDraft;
  readonly onDraft: (draft: MountDraft) => void;
  readonly onCreateVolume?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const save = useMountSave(server, onClose);
  const currentMounts = basedOn(save);
  const { target, readOnly, volumeId } = draft;
  const volume = available.find((each) => each.id === volumeId);
  const problem = targetProblem(target, currentMounts);
  const valid = volume !== undefined && problem === null;
  const hasAvailable = available.length > 0;
  const edit = () =>
    volume === undefined || !valid ? null : mountEdit(volume, currentMounts, { target, readOnly });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Mount volume"
      description={mountDialogDescription(server, hasAvailable)}
      dismissible={save.pending === null}
      footer={
        hasAvailable ? (
          <SaveFooter
            save={save}
            valid={valid}
            edit={() => bodyOf(edit())}
            formId={formId}
            onClose={onClose}
          />
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            {onCreateVolume === undefined ? null : (
              <Button variant="default" onClick={onCreateVolume}>
                <Icon name="plus" />
                New volume
              </Button>
            )}
          </>
        )
      }
    >
      {!hasAvailable ? (
        <EmptyMountBody
          org={org}
          server={server}
          totalVolumes={totalVolumes}
          canCreate={onCreateVolume !== undefined}
        />
      ) : (
        <Frozen pending={save.pending !== null}>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              sendMounts(save, edit());
            }}
          >
            <SaveNotice save={save} />
            <Field
              label="Volume"
              hint={volume === undefined ? undefined : mountHint(volume)}
              error={
                volume === undefined && volumeId !== ""
                  ? "This volume is no longer available. Choose another."
                  : null
              }
            >
              {(id, hint) => (
                <div className="flex items-center gap-2">
                  <Select
                    id={id}
                    className="min-w-0 flex-1"
                    aria-describedby={hint}
                    value={volume?.id ?? ""}
                    placeholder="Choose a volume"
                    options={available.map((each) => ({
                      value: each.id,
                      label: each.mounters.length === 0 ? each.name : `${each.name} (in use)`,
                    }))}
                    onValueChange={(next) => onDraft({ ...draft, volumeId: next })}
                  />
                  {onCreateVolume === undefined ? null : (
                    <Button variant="outline" size="sm" onClick={onCreateVolume}>
                      <Icon name="plus" />
                      New
                    </Button>
                  )}
                </div>
              )}
            </Field>
            <Field
              label={`Mount path in ${server.name}`}
              error={target.trim() === "" ? null : problem}
            >
              {(id, hint) => (
                <Input
                  id={id}
                  data-autofocus
                  className="font-mono"
                  placeholder="/data"
                  aria-describedby={hint}
                  aria-invalid={(target.trim() !== "" && problem !== null) || undefined}
                  value={target}
                  onChange={(event) => onDraft({ ...draft, target: event.target.value })}
                />
              )}
            </Field>
            <Checkbox
              label="Mount read-only"
              checked={readOnly}
              onCheckedChange={(checked) => onDraft({ ...draft, readOnly: checked })}
            />
          </form>
        </Frozen>
      )}
    </Dialog>
  );
}

const useHeldBackups = (volume: Volume) =>
  dataOf(
    remoteOf(
      useQuery(backupsQuery(volume.projectId)),
      (body) =>
        body.backups.filter(
          (backup) =>
            backup.state !== "failed" &&
            backup.volume.id === volume.id &&
            !Retention.isTransfer(backup.kind),
        ).length,
      () => false,
    ),
  );

function BackupsChoice({
  held,
  checked,
  onCheckedChange,
}: {
  readonly held: number | undefined;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const counted = held === undefined ? null : `${held} backup${held === 1 ? "" : "s"}`;
  return (
    <>
      <p>
        {counted === null
          ? "Any backups must also be deleted."
          : `Its ${counted} must also be deleted.`}{" "}
        Restore a backup to another volume first to preserve the data.
      </p>
      <Checkbox
        label={counted === null ? "Also delete its backups" : `Also delete its ${counted}`}
        checked={checked}
        onCheckedChange={onCheckedChange}
      />
    </>
  );
}

export function DeleteVolume({
  volume,
  onClose,
}: {
  readonly volume: Volume;
  readonly onClose: () => void;
}) {
  const remove = useDeleteVolume(volume.projectId);
  const held = useHeldBackups(volume);
  const [deleteBackups, setDeleteBackups] = useState(false);
  const undecided = held !== undefined && held > 0 && !deleteBackups;
  return (
    <ConfirmDialog
      title={`Delete ${volume.name}?`}
      confirmLabel={
        deleteBackups ? `Delete ${volume.name} and its backups` : `Delete ${volume.name}`
      }
      typeToConfirm={volume.name}
      pending={remove.isPending}
      confirmDisabled={undecided}
      error={remove.error}
      onClose={onClose}
      onConfirm={() => remove.mutate({ volume: volume.id, deleteBackups }, { onSuccess: onClose })}
    >
      <p>
        All files in <span className="font-mono wrap-anywhere text-foreground">{volume.name}</span>{" "}
        will be deleted. Its disk allocation returns to your organisation’s budget.
      </p>
      <p className="font-medium text-foreground">This cannot be undone.</p>
      {held !== 0 && (
        <BackupsChoice held={held} checked={deleteBackups} onCheckedChange={setDeleteBackups} />
      )}
    </ConfirmDialog>
  );
}

export function MoveMountDialog({
  server,
  volume,
  mount,
  onClose,
}: {
  readonly server: Unit;
  readonly volume: Volume;
  readonly mount: { readonly target: string };
  readonly onClose: () => void;
}) {
  const formId = useId();
  const save = useMountSave(server, onClose);
  const currentMounts = basedOn(save);
  const [target, setTarget] = useState(mount.target);
  const problem = moveProblem(target, mount.target, currentMounts);
  const shown = target.trim() !== "" && target.trim() !== mount.target;
  const edit = () => (problem === null ? moveEdit(volume, currentMounts, target) : null);
  return (
    <Dialog
      open
      onClose={onClose}
      title={<span className="wrap-anywhere">Change mount path for {volume.name}</span>}
      description={mountDialogDescription(server, true)}
      dismissible={save.pending === null}
      footer={
        <SaveFooter
          save={save}
          valid={problem === null}
          edit={() => bodyOf(edit())}
          formId={formId}
          onClose={onClose}
        />
      }
    >
      <Frozen pending={save.pending !== null}>
        <form
          id={formId}
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            sendMounts(save, edit());
          }}
        >
          <SaveNotice save={save} />
          <Field
            label={`Mount path in ${server.name}`}
            error={shown ? problem : null}
            hint={
              <>
                Currently at <span className="font-mono wrap-anywhere">{mount.target}</span>. Files
                are unchanged.
              </>
            }
          >
            {(id, hint) => (
              <Input
                id={id}
                data-autofocus
                className="font-mono"
                placeholder="/data"
                aria-describedby={hint}
                aria-invalid={(shown && problem !== null) || undefined}
                value={target}
                onChange={(event) => setTarget(event.target.value)}
              />
            )}
          </Field>
        </form>
      </Frozen>
    </Dialog>
  );
}

export type MountChange =
  | { readonly kind: "unmount" }
  | { readonly kind: "readOnly"; readonly readOnly: boolean };

const changeWords = (server: Unit, change: MountChange) => {
  if (change.kind === "unmount") {
    return `Disconnects the volume from ${server.name}. Files are unchanged. You can mount it again.`;
  }
  return change.readOnly
    ? `${server.name} can read files, but cannot change them.`
    : `${server.name} can read and write files.`;
};

export function MountChangeDialog({
  server,
  volume,
  change,
  onClose,
}: {
  readonly server: Unit;
  readonly volume: Pick<Volume, "id" | "name">;
  readonly change: MountChange;
  readonly onClose: () => void;
}) {
  const save = useMountSave(server, onClose);
  const mounts = basedOn(save);
  const edit =
    change.kind === "unmount"
      ? unmountEdit(volume, mounts)
      : readOnlyEdit(volume, change.readOnly, mounts);
  const mounted = mounts.some((mount) => mount.volumeId === volume.id);
  return (
    <Dialog
      open
      onClose={onClose}
      title={<span className="wrap-anywhere">{edit.title}</span>}
      description={whenApplied(server)}
      dismissible={save.pending === null}
      footer={
        <SaveFooter save={save} valid={mounted} edit={() => bodyOf(edit)} onClose={onClose} />
      }
    >
      <div className="flex flex-col gap-4 text-sm">
        <SaveNotice save={save} />
        <p className="wrap-anywhere">
          {mounted ? changeWords(server, change) : `${server.name} no longer mounts it.`}
        </p>
      </div>
    </Dialog>
  );
}
