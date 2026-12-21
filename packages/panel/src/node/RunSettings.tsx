import { useQuery } from "@tanstack/react-query";

import { type Capability, useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { type Based, same, useEdit, type Versioned } from "../api/seen.ts";
import {
  buildSettingsQuery,
  startSettingsQuery,
  useUpdateBuildSettings,
  useUpdateStartSettings,
} from "../api/system.ts";
import { FieldRow } from "../ui/FieldRow.tsx";
import { Group } from "../ui/Group.tsx";
import type { IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { SliderRow } from "../ui/ResourceSlider.tsx";
import { SettingsForm } from "../ui/SettingsForm.tsx";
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

interface Save<S> {
  readonly mutateAsync: (
    body: Based<S>,
    options: { readonly onSuccess: () => void },
  ) => Promise<unknown>;
  readonly error: unknown;
  readonly reset: () => void;
}

/** A group of limits that save together. */
function SliderSettings<S extends Versioned, D extends Readonly<Record<string, string>>>({
  icon,
  title,
  description,
  settings,
  gate,
  save,
  draftOf,
  settingsOf,
  bounds,
  hints,
}: {
  readonly icon: IconName;
  readonly title: string;
  readonly description: string;
  readonly settings: S;
  readonly gate: Capability;
  readonly save: Save<S>;
  readonly draftOf: (settings: S) => D;
  readonly settingsOf: (draft: D, base: S) => Omit<S, "revision"> | string;
  readonly bounds: Readonly<Record<keyof D & string, Bound>>;
  readonly hints: Readonly<Partial<Record<keyof D & string, string>>>;
}) {
  const edit = useEdit(settings, draftOf);
  const body = settingsOf(edit.value, edit.base);
  const changed =
    typeof body === "string" || !same({ ...body, revision: edit.base.revision }, edit.base);
  const keys = Object.keys(bounds).filter((key): key is keyof D & string => key in edit.value);
  return (
    <Group icon={icon} title={title} description={description}>
      <SettingsForm
        name={title}
        dirty={edit.touched && changed}
        problem={typeof body === "string" ? body : null}
        moved={edit.moved}
        save={save}
        onSave={() => {
          if (typeof body === "string") return undefined;
          return save.mutateAsync(
            { ...body, revision: edit.revision },
            { onSuccess: edit.restart },
          );
        }}
        onReset={edit.restart}
      >
        {keys.map((key) => {
          const { label, unit, stops } = bounds[key];
          const value = edit.value[key] ?? "";
          return gate.state === "denied" ? (
            <FieldRow
              key={key}
              label={label}
              description={hints[key]}
              value={
                <span className="tabular-nums">
                  {value} {unit}
                </span>
              }
            />
          ) : (
            <SliderRow
              key={key}
              label={label}
              unit={unit}
              stops={stops}
              available={null}
              value={value}
              info={hints[key]}
              error={problemIn(value, bounds[key])}
              disabled={!gate.allowed}
              onChange={(next) => edit.set({ ...edit.value, [key]: next })}
            />
          );
        })}
      </SettingsForm>
    </Group>
  );
}

const BUILD_HINTS: Partial<Record<keyof BuildDraft, string>> = {
  cores: "Counts against the organisation's budget while a build runs.",
  diskGiB: "Each project's build cache keeps about a quarter of it between builds.",
};

function BuildForm({
  settings,
  gate,
}: {
  readonly settings: Schemas["RevisedBuildSettings"];
  readonly gate: Capability;
}) {
  return (
    <SliderSettings
      icon="hammer"
      title="Builds"
      description="Resource limits per Git build."
      settings={settings}
      gate={gate}
      save={useUpdateBuildSettings()}
      draftOf={buildDraftOf}
      settingsOf={buildSettingsOf}
      bounds={BUILD_BOUNDS}
      hints={BUILD_HINTS}
    />
  );
}

const START_HINTS: Partial<Record<keyof StartDraft, string>> = {
  maxConcurrentStarts: "Manual starts skip the queue.",
  readyTimeoutSeconds: "Unless a server's own readiness check says otherwise.",
};

function StartForm({ settings }: { readonly settings: Schemas["RevisedStartSettings"] }) {
  return (
    <SliderSettings
      icon="play"
      title="Starts"
      description="Automatic starts after a reboot or crash."
      settings={settings}
      gate={useCapability({ action: "node.settings.update", targets: {} })}
      save={useUpdateStartSettings()}
      draftOf={startDraftOf}
      settingsOf={startSettingsOf}
      bounds={START_BOUNDS}
      hints={START_HINTS}
    />
  );
}

/** Node-wide build resources and start pacing. */
export function RunSettings() {
  const building = useCapability({ action: "system.builds.update", targets: {} });
  // Four sliders would fold into text for whoever turns out not to change them.
  const builds = useQuery({ ...buildSettingsQuery, enabled: building.state !== "checking" });
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const starts = useQuery({ ...startSettingsQuery, enabled: gate.allowed });
  return (
    <>
      <Loaded query={builds}>
        {(settings) => <BuildForm settings={settings} gate={building} />}
      </Loaded>
      {gate.allowed ? (
        <Loaded query={starts}>{(settings) => <StartForm settings={settings} />}</Loaded>
      ) : null}
    </>
  );
}
