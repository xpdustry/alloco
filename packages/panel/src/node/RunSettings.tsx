import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { same, useEdit } from "../api/seen.ts";
import {
  buildSettingsQuery,
  startSettingsQuery,
  useUpdateBuildSettings,
  useUpdateStartSettings,
} from "../api/system.ts";
import { Card, CardBody, CardHeader } from "../ui/Card.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { ResourceSlider } from "../ui/ResourceSlider.tsx";
import {
  BUILD_BOUNDS,
  type Bound,
  type BuildDraft,
  buildDraftOf,
  buildSettingsOf,
  problemIn,
  START_BOUNDS,
  type StartDraft,
  startDraftOf,
  startSettingsOf,
} from "./settingsDraft.ts";

/** One slider per field of `draft`, bounded by `bounds`. */
function SliderFields<D extends Readonly<Record<string, string>>>({
  draft,
  bounds,
  hints,
  disabled,
  onChange,
}: {
  readonly draft: D;
  readonly bounds: Readonly<Record<keyof D & string, Bound>>;
  readonly hints: Readonly<Partial<Record<keyof D & string, string>>>;
  readonly disabled: boolean;
  readonly onChange: (draft: D) => void;
}) {
  const keys = Object.keys(bounds).filter((key): key is keyof D & string => key in draft);
  return (
    <div className="flex flex-col gap-5">
      {keys.map((key) => {
        const bound = bounds[key];
        const value = draft[key] ?? "";
        return (
          <ResourceSlider
            key={key}
            label={bound.label}
            unit={bound.unit}
            stops={bound.stops}
            available={null}
            value={value}
            hint={hints[key]}
            error={problemIn(value, bound)}
            disabled={disabled}
            onChange={(value) => onChange({ ...draft, [key]: value })}
          />
        );
      })}
    </div>
  );
}

function SaveRow({
  gate,
  ready,
  pending,
}: {
  readonly gate: Capability;
  /** Changed, and every field valid. */
  readonly ready: boolean;
  readonly pending: boolean;
}) {
  if (gate.state === "denied") return null;
  return (
    <div className="mt-auto flex flex-wrap items-center justify-end gap-3 border-t bg-muted/30 px-4 py-3">
      <GatedButton gate={gate} type="submit" variant="default" loading={pending} disabled={!ready}>
        Save
      </GatedButton>
    </div>
  );
}

/** A card-high form, so paired forms side by side keep their save rows level. */
function SettingsForm({
  title,
  description,
  onSubmit,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly onSubmit: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Card className="h-full">
      <form
        className="flex h-full flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <CardHeader title={title} description={description} />
        {children}
      </form>
    </Card>
  );
}

const BUILD_HINTS: Partial<Record<keyof BuildDraft, string>> = {
  cores: "Counts against the organisation's budget while a build runs.",
  diskGiB: "Each project's build cache keeps about a quarter of it between builds.",
};

function BuildForm({ settings }: { readonly settings: Schemas["RevisedBuildSettings"] }) {
  const gate = useCapability({ action: "system.builds.update", targets: {} });
  const save = useUpdateBuildSettings();
  const edit = useEdit(settings, buildDraftOf);
  const body = buildSettingsOf(edit.value);
  return (
    <SettingsForm
      title="Builds"
      description="Resource limits per Git build."
      onSubmit={() => {
        if (typeof body !== "string") {
          save.mutate({ ...body, revision: edit.revision }, { onSuccess: edit.restart });
        }
      }}
    >
      <CardBody className="flex flex-col gap-4">
        <SliderFields
          draft={edit.value}
          bounds={BUILD_BOUNDS}
          hints={BUILD_HINTS}
          disabled={!gate.allowed}
          onChange={edit.set}
        />
        <ChangedSince moved={edit.moved} onRestart={edit.restart} />
        <ProblemBanner error={save.error} />
      </CardBody>
      <SaveRow
        gate={gate}
        ready={
          typeof body !== "string" && !edit.moved && !same(edit.value, buildDraftOf(edit.base))
        }
        pending={save.isPending}
      />
    </SettingsForm>
  );
}

const START_HINTS: Partial<Record<keyof StartDraft, string>> = {
  maxConcurrentStarts: "Manual starts skip the queue.",
  readyTimeoutSeconds: "Unless a server's own readiness check says otherwise.",
};

function StartForm({ settings }: { readonly settings: Schemas["RevisedStartSettings"] }) {
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const save = useUpdateStartSettings();
  const edit = useEdit(settings, startDraftOf);
  const body = startSettingsOf(edit.value);
  return (
    <SettingsForm
      title="Starts"
      description="Automatic starts after a reboot or crash."
      onSubmit={() => {
        if (typeof body !== "string") {
          save.mutate({ ...body, revision: edit.revision }, { onSuccess: edit.restart });
        }
      }}
    >
      <CardBody className="flex flex-col gap-4">
        <SliderFields
          draft={edit.value}
          bounds={START_BOUNDS}
          hints={START_HINTS}
          disabled={!gate.allowed}
          onChange={edit.set}
        />
        <ChangedSince moved={edit.moved} onRestart={edit.restart} />
        <ProblemBanner error={save.error} />
      </CardBody>
      <SaveRow
        gate={gate}
        ready={
          typeof body !== "string" && !edit.moved && !same(edit.value, startDraftOf(edit.base))
        }
        pending={save.isPending}
      />
    </SettingsForm>
  );
}

/** Node-wide build resources and start pacing, side by side only once each track is wide enough to keep its stop labels apart. */
export function RunSettings() {
  const builds = useQuery(buildSettingsQuery);
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const starts = useQuery({ ...startSettingsQuery, enabled: gate.allowed });
  return (
    <div className="grid gap-2 md:gap-6 xl:grid-cols-2">
      <Loaded query={builds}>{(settings) => <BuildForm settings={settings} />}</Loaded>
      {gate.allowed ? (
        <Loaded query={starts}>{(settings) => <StartForm settings={settings} />}</Loaded>
      ) : null}
    </div>
  );
}
