import { type Access, System } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { GetBuildSettings, GetStartSettings } from "../account/shared/accountOrgNodeApi.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { settingsForm, thenRefetched } from "../account/shared/settingsForm.ts";
import { TitledGroup } from "../account/shared/TitledGroup.ts";
import { RetryReads } from "../api/refetch.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { ValueRow } from "../ui/FormRows.ts";
import { SliderRow } from "../ui/ResourceSlider.ts";
import { Awaited } from "../ui/Together.ts";
import { UpdateBuildSettings, UpdateStartSettings } from "./nodeCommands.ts";
import {
  BUILD_FIELDS,
  BuildDraft,
  buildDraftOf,
  buildSettingsOf,
  firstLimitProblem,
  type LimitField,
  limitProblem,
  START_FIELDS,
  StartDraft,
  startDraftOf,
  startSettingsOf,
} from "./runSettingsDraft.ts";

const LimitRows = <M, K extends string>(
  h: Html.H<M>,
  options: {
    readonly fields: ReadonlyArray<LimitField<K>>;
    readonly draft: Readonly<Record<K, string>>;
    readonly disabled: boolean;
    readonly onChange: (key: K, value: string) => M;
  },
) =>
  options.fields.map((field) =>
    SliderRow(h, {
      key: field.key,
      label: field.label,
      unit: field.unit,
      stops: field.stops,
      value: options.draft[field.key],
      disabled: options.disabled,
      error: limitProblem(options.draft[field.key], field),
      info: field.info,
      onChange: (value) => options.onChange(field.key, value),
    }),
  );

const BuildSettingsForm = settingsForm({
  name: "BuildSettingsForm",
  what: "Builds",
  done: "Build settings saved",
  saved: System.RevisedBuildSettings,
  draft: BuildDraft,
  seed: buildDraftOf,
  words: {
    cores: "CPU",
    memoryGiB: "memory",
    diskGiB: "disk",
    timeoutMinutes: "the time limit",
  },
  blockedBy: (draft) => firstLimitProblem(draft, BUILD_FIELDS),
  changes: (draft, base) =>
    !Equal.equals(buildSettingsOf(draft, base), Struct.omit(base, ["revision"])),
  save: (base, draft) =>
    UpdateBuildSettings.make({
      payload: { ...buildSettingsOf(draft, base), revision: base.revision },
    }).pipe(thenRefetched),
  rows: (h, { draft, disabled, edit }) =>
    LimitRows(h, {
      fields: BUILD_FIELDS,
      draft,
      disabled,
      onChange: (key, value) => edit({ [key]: value }),
    }),
});

const StartSettingsForm = settingsForm({
  name: "StartSettingsForm",
  what: "Starts",
  done: "Start settings saved",
  saved: System.RevisedStartSettings,
  draft: StartDraft,
  seed: startDraftOf,
  words: { maxConcurrentStarts: "starts at once", readyTimeoutSeconds: "the ready timeout" },
  blockedBy: (draft) => firstLimitProblem(draft, START_FIELDS),
  changes: (draft, base) => !Equal.equals(startSettingsOf(draft), Struct.omit(base, ["revision"])),
  save: (base, draft) =>
    UpdateStartSettings.make({
      payload: { ...startSettingsOf(draft), revision: base.revision },
    }).pipe(thenRefetched),
  rows: (h, { draft, disabled, edit }) =>
    LimitRows(h, {
      fields: START_FIELDS,
      draft,
      disabled,
      onChange: (key, value) => edit({ [key]: value }),
    }),
});

const Message = UiSchema.TaggedEnum({ ClickedRetry: {} });

const BUILDS: Access.Check = { action: "system.builds.update", targets: {} };
const STARTS: Access.Check = { action: "node.settings.update", targets: {} };

export const BuildAndStartSettings = Html.component({
  name: "BuildAndStartSettings",
  model: Schema.Struct({}),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [BUILDS, STARTS] }) },
    builds: { query: GetBuildSettings, args: () => ({}) },
    starts: {
      query: GetStartSettings,
      args: ({ queries }) => (gateOf(queries.gates, STARTS).allowed ? {} : undefined),
    },
  },
}).make({
  init: () => ({}),
  update: { ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)) },
  view: (h) => {
    const { gates, builds, starts } = h.queries;
    const building = gateOf(gates, BUILDS);
    const starting = gateOf(gates, STARTS);
    return h.div.class("contents").children(
      TitledGroup(h, {
        id: "builds",
        icon: "hammer",
        title: "Builds",
        description: "Resource limits per Git build.",
        children: ReadState(h, {
          result: builds,
          what: "the build settings",
          className: "p-4",
          onRetry: Message.ClickedRetry(),
          children: (settings) =>
            building.state === "denied"
              ? BUILD_FIELDS.map(({ key, label, unit, info }) =>
                  ValueRow(h, {
                    key,
                    label,
                    description: info,
                    children: [
                      h.span
                        .class("text-sm tabular-nums")
                        .children(`${buildDraftOf(settings)[key]} ${unit}`),
                    ],
                  }),
                )
              : [
                  BuildSettingsForm(h, {
                    key: "build-form",
                    props: { saved: settings, locked: !building.allowed },
                  }),
                ],
        }),
      }),
      starting.allowed
        ? TitledGroup(h, {
            id: h.id("starts"),
            icon: "play",
            title: "Starts",
            description: "Automatic starts after a reboot or crash.",
            children: ReadState(h, {
              result: starts,
              what: "the start settings",
              className: "p-4",
              onRetry: Message.ClickedRetry(),
              children: (settings) => [
                StartSettingsForm(h, {
                  key: "start-form",
                  props: { saved: settings, locked: false },
                }),
              ],
            }),
          })
        : Awaited(h, starting.state === "checking"),
    );
  },
});
