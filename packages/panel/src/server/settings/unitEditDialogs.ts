import { Bytes, Catalog, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { LimitSliders } from "../../org/LimitSliders.ts";
import { Advanced } from "../../ui/Advanced.ts";
import { Glide } from "../../ui/Glide.ts";
import { makeFormDialog } from "../../ui/makeFormDialog.ts";
import { SelectField } from "../../ui/SelectField.ts";
import { ARGUMENTS_HINT, ProcessRunFields } from "./ProcessRunFields.ts";
import { pickGroups, ProjectServers, SharedServer } from "./serverPicks.ts";
import { ServerTree } from "./ServerTree.ts";
import { UnitTextArea, UnitTextField } from "./unitFormFields.ts";
import { LimitsDraft, limitsDraftOf, limitsIn, LIMITS_WORDS } from "./unitLimitsDraft.ts";
import {
  advancedSummary,
  isCustomized,
  PROCESS_WORDS,
  ProcessDraft,
  processDraftOf,
  processPatchOf,
  processProblems,
} from "./unitProcessDraft.ts";
import { SaveUnit, type SaveStep, type UnitPatch } from "./unitSectionsApi.ts";

export const saveUnit = (unit: Catalog.Unit, patch: UnitPatch, step: SaveStep) =>
  SaveUnit.make({
    unitId: unit.id,
    projectId: unit.projectId,
    name: unit.name,
    revision: unit.revision,
    patch,
    step,
  });

export const savedWords = (unit: Catalog.Unit, step: SaveStep) =>
  step === "restart" ? `${unit.name} saved and restarting` : `${unit.name} saved`;

const shmProblem = (unit: Catalog.Unit, memoryMiB: number) => {
  const bytes = unit.config?.process?.shmSizeBytes ?? null;
  return bytes !== null && bytes > memoryMiB * Bytes.MiB
    ? "Memory must be at least the size of shared memory (/dev/shm)."
    : null;
};

const retriesLimits = ({ config }: Catalog.Unit) =>
  config?.pendingRestartReasons.includes("limits_live_failed") === true;

const limitsErrors = (draft: LimitsDraft, unit: Catalog.Unit) => {
  const { cpuMillis, memoryMiB, pidsLimit } = limitsIn(draft, unit.limits);
  return {
    cores: cpuMillis === null ? "Enter 0.01 cores or more." : null,
    memoryGiB:
      memoryMiB === null ? "Enter 6 MiB (0.006 GiB) or more." : shmProblem(unit, memoryMiB),
    processes: pidsLimit === null ? "Enter a whole number from 1 to 4096." : null,
  };
};

export const { definition: LimitsDialog } = makeFormDialog({
  name: "LimitsDialog",
  subject: Schema.Struct({
    unit: Catalog.Unit,
    usage: Schema.NullOr(Runtime.OrganisationUsage),
  }),
  draft: LimitsDraft,
  title: "Edit resources",
  description: ({ unit }) =>
    retriesLimits(unit)
      ? "Save to retry applying these limits without restarting."
      : "No restart needed.",
  submitLabel: "Save",
  words: LIMITS_WORDS,
  nameOf: ({ unit }) => unit.name,
  seed: ({ unit }) => limitsDraftOf(unit.limits),
  startsReady: ({ unit }) => retriesLimits(unit),
  blockedBy: (draft, { unit }) => {
    const errors = limitsErrors(draft, unit);
    return errors.cores ?? errors.memoryGiB ?? errors.processes;
  },
  submit: (draft, { unit }, step) => {
    const { cpuMillis, memoryMiB, pidsLimit } = limitsIn(draft, unit.limits);
    const { limits } = unit;
    return saveUnit(
      unit,
      {
        limits: {
          cpuMillis: cpuMillis ?? limits.cpuMillis,
          memoryMiB: memoryMiB ?? limits.memoryMiB,
          pidsLimit: pidsLimit ?? limits.pidsLimit,
        },
      },
      step,
    );
  },
  done: (_, { unit }, step) => savedWords(unit, step),
  body: (h, { draft, subject: { unit, usage }, disabled, patch }) => [
    LimitSliders(h, {
      usage,
      own: usage?.holds.find(({ unitId }) => unitId === unit.id),
      limits: draft,
      errors: limitsErrors(draft, unit),
      disabled,
      onChange: (limits) => patch(limits),
    }),
  ],
});

const READINESS_OPTIONS = [
  { value: "running", label: "Container running" },
  { value: "tcp", label: "TCP port" },
  { value: "http", label: "HTTP request" },
  { value: "docker", label: "Docker health check" },
  { value: "console", label: "Console line" },
];

const isReadiness = Schema.is(ProcessDraft.fields.readiness);

const NO_PROCESS: ProcessDraft = {
  command: "",
  entrypoint: "",
  workingDir: "",
  user: "",
  scratchPaths: [],
  shmMiB: "",
  stopGrace: "",
  console: false,
  capAdd: [],
  readiness: "running",
  readinessPort: "",
  readinessPath: "/",
  readinessStatus: "",
  readinessLine: "",
  readinessTimeout: "",
};

const draftOfUnit = ({ config }: Catalog.Unit) =>
  config === null || config.process === null ? NO_PROCESS : processDraftOf(config.process);

const firstProcessProblem = (problems: ReturnType<typeof processProblems>) =>
  problems.user ??
  problems.workingDir ??
  problems.scratchPaths ??
  problems.shmMiB ??
  problems.stopGrace ??
  problems.readinessPort ??
  problems.readinessPath ??
  problems.readinessStatus ??
  problems.readinessLine ??
  problems.readinessTimeout;

export const { definition: ProcessDialog } = makeFormDialog({
  name: "ProcessDialog",
  subject: Catalog.Unit,
  draft: ProcessDraft,
  title: "Edit process",
  description: ({ name }) => `Applies when ${name} next starts or restarts.`,
  submitLabel: "Save",
  words: PROCESS_WORDS,
  nameOf: ({ name }) => name,
  seed: draftOfUnit,
  unfolded: isCustomized,
  blockedBy: (draft, unit) =>
    firstProcessProblem(processProblems(draft, draftOfUnit(unit), unit.limits.memoryMiB)),
  submit: (draft, unit, step) =>
    saveUnit(
      unit,
      unit.config === null || unit.config.process === null
        ? {}
        : { process: processPatchOf(draft, unit.config.process) },
      step,
    ),
  done: (_, unit, step) => savedWords(unit, step),
  body: (h, { draft, subject: unit, disabled, dialog, unfolded, patch, toggleAdvanced }) => {
    const problems = processProblems(draft, draftOfUnit(unit), unit.limits.memoryMiB);
    const { readiness } = draft;
    return [
      Glide(h, {
        content: h.div.class("grid gap-4"),
        children: [
          UnitTextArea(h, {
            key: "command",
            label: "Command",
            hint: ARGUMENTS_HINT,
            value: draft.command,
            disabled,
            decorate: (area) => dialog.initialFocus(area),
            onUpdate: (command) => patch({ command }),
          }),
          Advanced(h, {
            key: "advanced",
            summary: advancedSummary(draft),
            open: unfolded,
            onToggle: toggleAdvanced,
            invalid: firstProcessProblem(problems) !== null,
            children: [
              h.div.class("grid min-w-0 gap-4 sm:col-span-3").children(
                h.div
                  .key("run")
                  .class("grid min-w-0 gap-4 sm:grid-cols-3")
                  .children(
                    ProcessRunFields(h, {
                      draft,
                      problems,
                      disabled,
                      onEdit: patch,
                    }),
                  ),
                UnitTextField(h, {
                  key: "stop-grace",
                  label: "Stop timeout (seconds)",
                  hint: "The server is killed if it has not stopped after this long.",
                  numeric: true,
                  placeholder: "Default",
                  value: draft.stopGrace,
                  error: problems.stopGrace,
                  disabled,
                  onUpdate: (stopGrace) => patch({ stopGrace }),
                }),
                SelectField(h, {
                  key: "readiness",
                  props: {
                    labelLook: "plain",
                    label: "Readiness check",
                    hint: "Servers that wait for this one start once it passes.",
                    value: readiness,
                    options: READINESS_OPTIONS,
                    disabled,
                  },
                  onEmit: {
                    Picked: ({ value }) => patch(isReadiness(value) ? { readiness: value } : {}),
                  },
                }),
                readiness === "tcp" || readiness === "http"
                  ? UnitTextField(h, {
                      key: "readiness-port",
                      label: "Readiness port",
                      numeric: true,
                      value: draft.readinessPort,
                      error: problems.readinessPort,
                      disabled,
                      onUpdate: (readinessPort) => patch({ readinessPort }),
                    })
                  : null,
                readiness === "http"
                  ? UnitTextField(h, {
                      key: "readiness-path",
                      label: "Readiness path",
                      mono: true,
                      value: draft.readinessPath,
                      error: problems.readinessPath,
                      disabled,
                      onUpdate: (readinessPath) => patch({ readinessPath }),
                    })
                  : null,
                readiness === "http"
                  ? UnitTextField(h, {
                      key: "readiness-status",
                      label: "Expected status",
                      numeric: true,
                      placeholder: "2xx or 3xx",
                      value: draft.readinessStatus,
                      error: problems.readinessStatus,
                      disabled,
                      onUpdate: (readinessStatus) => patch({ readinessStatus }),
                    })
                  : null,
                readiness === "console"
                  ? UnitTextField(h, {
                      key: "readiness-line",
                      label: "Ready line",
                      hint: "The check passes when the console prints a line that contains this text.",
                      mono: true,
                      value: draft.readinessLine,
                      error: problems.readinessLine,
                      disabled,
                      onUpdate: (readinessLine) => patch({ readinessLine }),
                    })
                  : null,
                readiness === "running"
                  ? null
                  : UnitTextField(h, {
                      key: "readiness-timeout",
                      label: "Readiness timeout (seconds)",
                      numeric: true,
                      placeholder: "Node default",
                      value: draft.readinessTimeout,
                      error: problems.readinessTimeout,
                      disabled,
                      onUpdate: (readinessTimeout) => patch({ readinessTimeout }),
                    }),
              ),
            ],
          }),
        ],
      }),
    ];
  },
});

const StartOrderSubject = Schema.Struct({
  unit: Catalog.Unit,
  projects: Schema.Array(ProjectServers),
  shared: Schema.Array(SharedServer),
});

export const { definition: StartOrderDialog } = makeFormDialog({
  name: "StartOrderDialog",
  subject: StartOrderSubject,
  draft: Schema.Struct({ startsAfter: Schema.Array(Ids.UnitId) }),
  title: "Edit start order",
  description:
    "Wait for these servers on the next start. If a readiness check times out, startup continues.",
  submitLabel: "Save",
  words: { startsAfter: "start order" },
  nameOf: ({ unit }) => unit.name,
  seed: ({ unit }) => ({ startsAfter: unit.startsAfter.toSorted() }),
  submit: ({ startsAfter }, { unit }, step) => saveUnit(unit, { startsAfter }, step),
  done: (_, { unit }, step) => savedWords(unit, step),
  body: (h, { draft, subject: { unit, projects, shared }, disabled, edit }) => [
    h.fieldset
      .key("starts-after")
      .class("min-w-0")
      .disabled(disabled)
      .children(
        ServerTree(h, {
          key: "starts-after",
          props: {
            label: "Wait for",
            groups: pickGroups({
              projects,
              shared,
              unit,
              keep: [...unit.startsAfter, ...draft.startsAfter],
            }),
            selected: draft.startsAfter,
            loading: false,
            failed: false,
          },
          onEmit: {
            Changed: ({ selected }) => edit({ startsAfter: selected.toSorted() }),
          },
        }),
      ),
  ],
});
