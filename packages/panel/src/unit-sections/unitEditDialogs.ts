import { Bytes, Catalog, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { makeUnitDialog } from "./makeUnitDialog.ts";
import { ARGUMENTS_HINT } from "./ProcessRunFields.ts";
import { pickGroups, ProjectServers, SharedServer } from "./serverPicks.ts";
import type { PlainField } from "./unitFormSpec.ts";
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

export const { definition: LimitsDialog } = makeUnitDialog({
  name: "LimitsDialog",
  subject: Schema.Struct({
    unit: Catalog.Unit,
    usage: Schema.NullOr(Runtime.OrganisationUsage),
  }),
  draft: LimitsDraft,
  title: () => "Edit resources",
  description: ({ unit }) =>
    retriesLimits(unit)
      ? "Save to retry applying these limits without restarting."
      : "No restart needed.",
  submitLabel: "Save",
  words: LIMITS_WORDS,
  nameOf: ({ unit }) => unit.name,
  revisionOf: ({ unit }) => unit.revision,
  draftOf: ({ unit }) => limitsDraftOf(unit.limits),
  freshen: (base, { usage }) => ({ ...base, usage }),
  startsReady: ({ unit }) => retriesLimits(unit),
  fields: (draft, { unit, usage }) => {
    const { cpuMillis, memoryMiB, pidsLimit } = limitsIn(draft, unit.limits);
    return [
      {
        kind: "limits",
        key: "limits",
        usage,
        own: usage?.holds.find(({ unitId }) => unitId === unit.id),
        value: draft,
        errors: {
          cores: cpuMillis === null ? "Enter 0.01 cores or more." : null,
          memoryGiB:
            memoryMiB === null ? "Enter 6 MiB (0.006 GiB) or more." : shmProblem(unit, memoryMiB),
          processes: pidsLimit === null ? "Enter a whole number from 1 to 4096." : null,
        },
        set: (limits) => limits,
      },
    ];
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
  image: "",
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

type ProcessProblems = ReturnType<typeof processProblems>;

const readinessFields = (
  draft: ProcessDraft,
  problems: ProcessProblems,
): ReadonlyArray<PlainField<ProcessDraft>> => {
  const { readiness } = draft;
  const port: PlainField<ProcessDraft> = {
    kind: "text",
    key: "readiness-port",
    label: "Readiness port",
    numeric: true,
    value: draft.readinessPort,
    error: problems.readinessPort,
    set: (readinessPort) => ({ ...draft, readinessPort }),
  };
  return [
    {
      kind: "select",
      key: "readiness",
      label: "Readiness check",
      hint: "Servers that wait for this one start once it passes.",
      value: readiness,
      options: READINESS_OPTIONS,
      set: (next) => (isReadiness(next) ? { ...draft, readiness: next } : draft),
    },
    ...(readiness === "tcp" || readiness === "http" ? [port] : []),
    ...(readiness === "http"
      ? ([
          {
            kind: "text",
            key: "readiness-path",
            label: "Readiness path",
            mono: true,
            value: draft.readinessPath,
            error: problems.readinessPath,
            set: (readinessPath) => ({ ...draft, readinessPath }),
          },
          {
            kind: "text",
            key: "readiness-status",
            label: "Expected status",
            numeric: true,
            placeholder: "2xx or 3xx",
            value: draft.readinessStatus,
            error: problems.readinessStatus,
            set: (readinessStatus) => ({ ...draft, readinessStatus }),
          },
        ] satisfies ReadonlyArray<PlainField<ProcessDraft>>)
      : []),
    ...(readiness === "console"
      ? ([
          {
            kind: "text",
            key: "readiness-line",
            label: "Ready line",
            hint: "The check passes when the console prints a line that contains this text.",
            mono: true,
            value: draft.readinessLine,
            error: problems.readinessLine,
            set: (readinessLine) => ({ ...draft, readinessLine }),
          },
        ] satisfies ReadonlyArray<PlainField<ProcessDraft>>)
      : []),
    ...(readiness === "running"
      ? []
      : ([
          {
            kind: "text",
            key: "readiness-timeout",
            label: "Readiness timeout (seconds)",
            numeric: true,
            placeholder: "Node default",
            value: draft.readinessTimeout,
            error: problems.readinessTimeout,
            set: (readinessTimeout) => ({ ...draft, readinessTimeout }),
          },
        ] satisfies ReadonlyArray<PlainField<ProcessDraft>>)),
  ];
};

export const { definition: ProcessDialog } = makeUnitDialog({
  name: "ProcessDialog",
  subject: Catalog.Unit,
  draft: ProcessDraft,
  title: () => "Edit process",
  description: ({ name }) => `Applies when ${name} next starts or restarts.`,
  submitLabel: "Save",
  words: PROCESS_WORDS,
  nameOf: ({ name }) => name,
  revisionOf: ({ revision }) => revision,
  draftOf: draftOfUnit,
  unfolded: isCustomized,
  fields: (draft, unit) => {
    const problems = processProblems(draft, draftOfUnit(unit), unit.limits.memoryMiB);
    return [
      {
        kind: "text",
        key: "image",
        label: "Image",
        mono: true,
        value: draft.image,
        error: problems.image,
        set: (image) => ({ ...draft, image }),
      },
      {
        kind: "area",
        key: "command",
        label: "Command",
        hint: ARGUMENTS_HINT,
        value: draft.command,
        set: (command) => ({ ...draft, command }),
      },
      {
        kind: "advanced",
        key: "advanced",
        summary: advancedSummary(draft),
        wide: true,
        fields: [
          {
            kind: "run",
            key: "run",
            value: draft,
            problems,
            error: problems.user ?? problems.workingDir ?? problems.scratchPaths ?? problems.shmMiB,
            set: (patch) => ({ ...draft, ...patch }),
          },
          {
            kind: "text",
            key: "stop-grace",
            label: "Stop timeout (seconds)",
            hint: "The server is killed if it has not stopped after this long.",
            numeric: true,
            placeholder: "Default",
            value: draft.stopGrace,
            error: problems.stopGrace,
            set: (stopGrace) => ({ ...draft, stopGrace }),
          },
          ...readinessFields(draft, problems),
        ],
      },
    ];
  },
  submit: (draft, unit, step) =>
    saveUnit(
      unit,
      unit.config === null || unit.config.process === null
        ? {}
        : { process: processPatchOf(draft, unit.config.process) },
      step,
    ),
  done: (_, unit, step) => savedWords(unit, step),
});

const StartOrderSubject = Schema.Struct({
  unit: Catalog.Unit,
  projects: Schema.Array(ProjectServers),
  shared: Schema.Array(SharedServer),
});

export const { definition: StartOrderDialog } = makeUnitDialog({
  name: "StartOrderDialog",
  subject: StartOrderSubject,
  draft: Schema.Struct({ startsAfter: Schema.Array(Ids.UnitId) }),
  title: () => "Edit start order",
  description: () =>
    "Wait for these servers on the next start. If a readiness check times out, startup continues.",
  submitLabel: "Save",
  words: { startsAfter: "start order" },
  nameOf: ({ unit }) => unit.name,
  revisionOf: ({ unit }) => unit.revision,
  draftOf: ({ unit }) => ({ startsAfter: unit.startsAfter.toSorted() }),
  freshen: ({ unit }, { projects, shared }) => ({ unit, projects, shared }),
  fields: (draft, { unit, projects, shared }) => [
    {
      kind: "servers",
      key: "starts-after",
      label: "Wait for",
      groups: pickGroups({
        projects,
        shared,
        unit,
        keep: [...unit.startsAfter, ...draft.startsAfter],
      }),
      picked: draft.startsAfter,
      set: (startsAfter) => ({ startsAfter: startsAfter.toSorted() }),
    },
  ],
  submit: ({ startsAfter }, { unit }, step) => saveUnit(unit, { startsAfter }, step),
  done: (_, { unit }, step) => savedWords(unit, step),
});
