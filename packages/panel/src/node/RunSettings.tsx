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

interface Save<S> {
  readonly mutate: (body: Based<S>, options: { readonly onSuccess: () => void }) => void;
  readonly error: unknown;
  readonly isPending: boolean;
}

/** One card-high form of sliders, so paired forms side by side keep their save rows level. */
function SliderSettings<S extends Versioned, D extends Readonly<Record<string, string>>>({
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
  readonly title: string;
  readonly description: string;
  readonly settings: S;
  readonly gate: Capability;
  readonly save: Save<S>;
  readonly draftOf: (settings: S) => D;
  readonly settingsOf: (draft: D) => Omit<S, "revision"> | string;
  readonly bounds: Readonly<Record<keyof D & string, Bound>>;
  readonly hints: Readonly<Partial<Record<keyof D & string, string>>>;
}) {
  const edit = useEdit(settings, draftOf);
  const body = settingsOf(edit.value);
  const keys = Object.keys(bounds).filter((key): key is keyof D & string => key in edit.value);
  return (
    <Card className="h-full">
      <form
        className="flex h-full flex-col"
        onSubmit={(event) => {
          event.preventDefault();
          if (typeof body !== "string") {
            save.mutate(
              { ...body, revision: edit.revision },
              {
                onSuccess: edit.restart,
              },
            );
          }
        }}
      >
        <CardHeader title={title} description={description} className="phone:py-1.5" />
        <CardBody className="flex flex-col gap-4">
          <div className="flex flex-col gap-5">
            {keys.map((key) => {
              const bound = bounds[key];
              const value = edit.value[key] ?? "";
              return (
                <ResourceSlider
                  className="phone:sticky-resource"
                  key={key}
                  label={bound.label}
                  unit={bound.unit}
                  stops={bound.stops}
                  available={null}
                  value={value}
                  info={hints[key]}
                  error={problemIn(value, bound)}
                  disabled={!gate.allowed}
                  onChange={(value) => edit.set({ ...edit.value, [key]: value })}
                />
              );
            })}
          </div>
          <ChangedSince moved={edit.moved} onRestart={edit.restart} />
          <ProblemBanner error={save.error} />
        </CardBody>
        {gate.state === "denied" ? null : (
          <div className="mt-auto flex flex-wrap items-center justify-end gap-3 border-t bg-muted/30 px-4 py-3">
            <GatedButton
              gate={gate}
              type="submit"
              variant="default"
              loading={save.isPending}
              disabled={
                typeof body === "string" || edit.moved || same(edit.value, draftOf(edit.base))
              }
            >
              Save
            </GatedButton>
          </div>
        )}
      </form>
    </Card>
  );
}

const BUILD_HINTS: Partial<Record<keyof BuildDraft, string>> = {
  cores: "Counts against the organisation's budget while a build runs.",
  diskGiB: "Each project's build cache keeps about a quarter of it between builds.",
};

function BuildForm({ settings }: { readonly settings: Schemas["RevisedBuildSettings"] }) {
  return (
    <SliderSettings
      title="Builds"
      description="Resource limits per Git build."
      settings={settings}
      gate={useCapability({ action: "system.builds.update", targets: {} })}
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

/** Node-wide build resources and start pacing, side by side only once each track is wide enough to keep its stop labels apart. */
export function RunSettings() {
  const builds = useQuery(buildSettingsQuery);
  const gate = useCapability({ action: "node.settings.update", targets: {} });
  const starts = useQuery({ ...startSettingsQuery, enabled: gate.allowed });
  return (
    <div className="grid gap-2 xl:grid-cols-2 desk:gap-6">
      <Loaded query={builds}>{(settings) => <BuildForm settings={settings} />}</Loaded>
      {gate.allowed ? (
        <Loaded query={starts}>{(settings) => <StartForm settings={settings} />}</Loaded>
      ) : null}
    </div>
  );
}
