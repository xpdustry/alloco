import { useQuery } from "@tanstack/react-query";

import { useCapability, type Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { volumesQuery } from "../api/storage.ts";
import { ceilingIn, freeIn } from "../org/budget.ts";
import { LimitSliders } from "../org/LimitSliders.tsx";
import { Button } from "../ui/Button.tsx";
import { Field, Input, Select } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Pills } from "../ui/Pills.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import { DISK_STOPS, parseAmount, stopsAround } from "../ui/sliderStops.ts";
import {
  addedMount,
  newVolumeNames,
  ownerWarning,
  shmFitProblem,
  type Draft,
  type MountDraft,
  type MountMode,
  type Owner,
} from "./newServerDraft.ts";
import { REMOVE_MARK, useRowFocus } from "./rowFocus.ts";

type Volume = Schemas["Volume"];
type Usage = Schemas["OrganisationUsage"] | undefined;

function PathField({
  mount,
  onChange,
}: {
  readonly mount: MountDraft;
  readonly onChange: (mount: MountDraft) => void;
}) {
  return (
    <Field label="Mount path" className="min-w-0 @sm/form:flex-1">
      {(id) => (
        <Input
          autoCapitalize="none"
          autoCorrect="off"
          id={id}
          className="font-mono"
          placeholder="/data"
          value={mount.target}
          onChange={(event) => onChange({ ...mount, target: event.target.value })}
        />
      )}
    </Field>
  );
}

const freeFor = (usage: Usage, others: number) => {
  const free = freeIn(usage, "diskMiB");
  return free === null || free === undefined ? free : Math.max(0, free - others);
};

function NewVolumeFields({
  mount,
  name,
  clashes,
  usage,
  others,
  onChange,
}: {
  readonly mount: MountDraft;
  readonly name: string;
  readonly clashes: boolean;
  readonly usage: Usage;
  readonly others: number;
  readonly onChange: (mount: MountDraft) => void;
}) {
  return (
    <>
      <div className="flex flex-col gap-3 @sm/form:flex-row @sm/form:items-start">
        <Field
          label="Volume name"
          error={clashes ? `${name} already exists. Choose another name or use that volume.` : null}
          className="min-w-0 @sm/form:flex-1"
        >
          {(id, note) => (
            <Input
              autoCapitalize="none"
              autoCorrect="off"
              id={id}
              aria-describedby={note}
              aria-invalid={clashes || undefined}
              placeholder="data"
              value={name}
              onChange={(event) => onChange({ ...mount, name: event.target.value })}
            />
          )}
        </Field>
        <PathField mount={mount} onChange={onChange} />
      </div>
      <ResourceSlider
        label="Disk limit"
        unit="GiB"
        stops={stopsAround(DISK_STOPS, ceilingIn(usage, "diskMiB"), mount.sizeGiB)}
        available={freeFor(usage, others)}
        value={mount.sizeGiB}
        onChange={(sizeGiB) => onChange({ ...mount, sizeGiB })}
      />
    </>
  );
}

function ExistingVolumeFields({
  mount,
  volumes,
  taken,
  owner,
  onChange,
}: {
  readonly mount: MountDraft;
  readonly volumes: ReadonlyArray<Volume>;
  readonly taken: ReadonlySet<string>;
  readonly owner: Owner | null;
  readonly onChange: (mount: MountDraft) => void;
}) {
  const warning = ownerWarning(
    volumes.find((volume) => volume.id === mount.volume),
    owner,
  );
  return (
    <div className="flex flex-col gap-3 @sm/form:flex-row @sm/form:items-start">
      <Field label="Volume" hint={warning} className="min-w-0 @sm/form:flex-2">
        {(id, hint) => (
          <Select
            id={id}
            aria-describedby={hint}
            value={mount.volume}
            placeholder={
              volumes.length === 0 ? "This project has no volumes yet" : "Select a volume"
            }
            options={volumes.map((volume) => ({
              value: volume.id,
              label: `${volume.name}${volume.mounters.length > 0 ? " (mounted elsewhere)" : ""}`,
              disabled: taken.has(volume.id),
            }))}
            onValueChange={(next) => onChange({ ...mount, volume: next })}
          />
        )}
      </Field>
      <PathField mount={mount} onChange={onChange} />
    </div>
  );
}

function MountRow({
  mount,
  name,
  volumes,
  taken,
  owner,
  usage,
  others,
  createGate,
  onChange,
  onRemove,
}: {
  readonly mount: MountDraft;
  readonly name: string;
  readonly volumes: ReadonlyArray<Volume>;
  readonly taken: ReadonlySet<string>;
  readonly owner: Owner | null;
  readonly usage: Usage;
  readonly others: number;
  readonly createGate: Capability;
  readonly onChange: (mount: MountDraft) => void;
  readonly onRemove: () => void;
}) {
  const refused = mount.mode === "create" && createGate.state === "denied";
  return (
    <li className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2 pointer-coarse:[&_button]:min-h-9">
        <Pills<MountMode>
          label="Volume source"
          value={mount.mode}
          choices={[
            { value: "create", label: "New volume" },
            { value: "existing", label: "Use existing" },
          ]}
          onChange={(mode) => onChange({ ...mount, mode })}
        />
        <Button
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground hover:text-destructive pointer-coarse:size-10"
          aria-label={
            mount.target.trim() === "" ? "Remove mount" : `Remove mount at ${mount.target.trim()}`
          }
          {...REMOVE_MARK}
          onClick={onRemove}
        >
          <Icon name="trash" />
        </Button>
      </div>
      {mount.mode === "create" ? (
        <NewVolumeFields
          mount={mount}
          name={name}
          clashes={volumes.some((volume) => volume.name === name)}
          usage={usage}
          others={others}
          onChange={onChange}
        />
      ) : (
        <ExistingVolumeFields
          mount={mount}
          volumes={volumes}
          taken={taken}
          owner={owner}
          onChange={onChange}
        />
      )}
      {refused ? (
        <p role="alert" className="text-xs text-destructive">
          {createGate.reason ?? "You cannot create volumes in this project."} Use an existing volume
          instead.
        </p>
      ) : null}
    </li>
  );
}

const sizesOf = (mounts: ReadonlyArray<MountDraft>) =>
  mounts.map((mount) => (mount.mode === "create" ? (parseAmount(mount.sizeGiB) ?? 0) : 0));

function Storage({
  project,
  usage,
  owner,
  unitName,
  mounts,
  onChange,
}: {
  readonly project: string;
  readonly usage: Usage;
  readonly owner: Owner | null;
  readonly unitName: string;
  readonly mounts: ReadonlyArray<MountDraft>;
  readonly onChange: (
    next: (mounts: ReadonlyArray<MountDraft>) => ReadonlyArray<MountDraft>,
  ) => void;
}) {
  const read = remoteOf(useQuery(volumesQuery(project)), (data) => data.volumes);
  const volumes = answered(read) ? read.data : [];
  const createGate = useCapability({ action: "volume.create", targets: { project } });
  const names = newVolumeNames(mounts, unitName);
  const sizes = sizesOf(mounts);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const mayCreate = createGate.state !== "denied";
  const focus = useRowFocus();
  return (
    <section className="flex min-w-0 flex-col gap-4 border-t pt-4 @4xl/form:border-t-0 @4xl/form:border-l @4xl/form:pt-0 @4xl/form:pl-6">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">Volumes</h3>
          <Button
            ref={focus.add}
            size="sm"
            className="w-fit pointer-coarse:h-10"
            disabled={!mayCreate && volumes.length === 0}
            onClick={() =>
              onChange((list) => [...list, addedMount(list, mayCreate ? "create" : "existing")])
            }
          >
            <Icon name="plus" />
            Mount volume
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Only files on volumes survive a container replacement.
        </p>
      </div>
      {read.state === "failed" ? (
        <ProblemBanner
          title="Could not load this project's volumes"
          hint="You can still create new volumes."
          error={read.error}
          onRetry={read.retry}
        />
      ) : null}
      {mounts.length === 0 ? null : (
        <ul ref={focus.list} aria-label="Mounts" className="divide-y">
          {mounts.map((mount, index) => (
            <MountRow
              // oxlint-disable-next-line react/no-array-index-key -- rows have no identity but their place
              key={index}
              mount={mount}
              name={names[index] ?? ""}
              volumes={volumes}
              taken={
                new Set(
                  mounts
                    .filter((each, other) => other !== index && each.mode === "existing")
                    .map((each) => each.volume),
                )
              }
              owner={owner}
              usage={usage}
              others={total - (sizes[index] ?? 0)}
              createGate={createGate}
              onChange={(next) =>
                onChange((list) => list.map((each, other) => (other === index ? next : each)))
              }
              onRemove={() => {
                onChange((list) => list.filter((_, other) => other !== index));
                focus.removed(index);
              }}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

export function ResourcesStep({
  project,
  usage,
  owner,
  draft,
  change,
}: {
  readonly project: string;
  readonly usage: Usage;
  readonly owner: Owner | null;
  readonly draft: Draft;
  readonly change: (next: (draft: Draft) => Draft) => void;
}) {
  return (
    <div className="grid gap-5 @4xl/form:grid-cols-2 @4xl/form:gap-6">
      <section className="flex flex-col gap-3">
        <h3 className="flex min-h-7 items-center text-sm font-medium">Limits</h3>
        <LimitSliders
          usage={usage}
          draft={draft}
          memoryError={shmFitProblem(draft)}
          onChange={(limits) => change((previous) => ({ ...previous, ...limits }))}
        />
      </section>
      <Storage
        project={project}
        usage={usage}
        owner={owner}
        unitName={draft.name}
        mounts={draft.mounts}
        onChange={(next) => change((previous) => ({ ...previous, mounts: next(previous.mounts) }))}
      />
    </div>
  );
}
