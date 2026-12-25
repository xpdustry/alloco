import { Builds, Bytes, Capabilities, Catalog, Ids } from "@alloco/contract";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { type RecipeFacts, recipeValueProblem } from "../recipes/recipeFacts.ts";
import { scratchPathsOf, scratchProblems, userIn } from "../unit-sections/unitProcessDraft.ts";
import { APP_PRESETS, type AppPreset } from "./appPresets.ts";
import { sourceName } from "./buildSourceView.ts";
import {
  nextRowId,
  PortDraft,
  portCreatesOf,
  portProblems,
  type PortRoom,
  publishPorts,
} from "./serverPortDraft.ts";

const ServerSource = Schema.Literals(["recipe", "preset", "image", "build"]);
type ServerSource = typeof ServerSource.Type;

const MountDraft = Schema.Struct({
  id: Schema.Finite,
  mode: Schema.Literals(["create", "existing"]),
  volumeId: Schema.NullOr(Ids.VolumeId),
  name: Schema.NullOr(Schema.String),
  suffix: Schema.String,
  sizeGiB: Schema.String,
  target: Schema.String,
});
export type MountDraft = typeof MountDraft.Type;

const VariableDraft = Schema.Struct({
  id: Schema.Finite,
  key: Schema.String,
  value: Schema.Redacted(Schema.String),
  secret: Schema.Boolean,
});
export type VariableDraft = typeof VariableDraft.Type;

export const ServerDraft = Schema.Struct({
  source: ServerSource,
  recipeId: Schema.NullOr(Ids.RecipeId),
  recipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  presetId: Schema.NullOr(Schema.String),
  buildId: Schema.NullOr(Ids.BuildId),
  name: Schema.String,
  suggestedName: Schema.String,
  image: Schema.String,
  user: Schema.String,
  entrypoint: Schema.String,
  command: Schema.String,
  workingDir: Schema.String,
  scratchPaths: Schema.Array(Schema.String),
  shmMiB: Schema.String,
  console: Schema.Boolean,
  capAdd: Schema.Array(Catalog.UnitCapability),
  values: Schema.Record(Schema.String, Schema.Redacted(Schema.String)),
  /** Keys whose values stay out of storage. */
  recipeSecrets: Schema.Array(Schema.String),
  cores: Schema.String,
  memoryGiB: Schema.String,
  processes: Schema.String,
  mounts: Schema.Array(MountDraft),
  ports: Schema.Array(PortDraft),
  variables: Schema.Array(VariableDraft),
  startsAfter: Schema.Array(Ids.UnitId),
  start: Schema.Boolean,
  customize: Schema.Boolean,
});
export type ServerDraft = typeof ServerDraft.Type;

export const ServerDraftPatch = ServerDraft.mapFields(Struct.map(Schema.optionalKey));

export const EMPTY_SERVER: ServerDraft = {
  source: "image",
  recipeId: null,
  recipeRevisionId: null,
  presetId: null,
  buildId: null,
  name: "",
  suggestedName: "",
  image: "",
  user: "",
  entrypoint: "",
  command: "",
  workingDir: "",
  scratchPaths: [],
  shmMiB: "",
  console: false,
  capAdd: [],
  values: {},
  recipeSecrets: [],
  cores: "1",
  memoryGiB: "1",
  processes: "512",
  mounts: [],
  ports: [],
  variables: [],
  startsAfter: [],
  start: true,
  customize: false,
};

const NAME_MAX = 64;
const DEFAULT_VOLUME_GIB = 10;

const sameDraft = Schema.toEquivalence(ServerDraft);

export const isModified = (draft: ServerDraft) => !sameDraft(draft, EMPTY_SERVER);

const switchSource = (
  draft: ServerDraft,
  source: ServerSource,
  suggestedName: string,
): ServerDraft => {
  const typed = draft.name.trim() !== "" && draft.name !== draft.suggestedName;
  const supplied = draft.source === "preset" || draft.source === "recipe";
  return {
    ...EMPTY_SERVER,
    source,
    name: typed ? draft.name : suggestedName,
    suggestedName,
    cores: supplied ? EMPTY_SERVER.cores : draft.cores,
    memoryGiB: supplied ? EMPTY_SERVER.memoryGiB : draft.memoryGiB,
    processes: draft.source === "recipe" ? EMPTY_SERVER.processes : draft.processes,
    startsAfter: draft.startsAfter,
    start: draft.start,
    customize: draft.customize,
  };
};

const createdMount = (
  id: number,
  target: string,
  suffix = "data",
  sizeGiB = DEFAULT_VOLUME_GIB,
): MountDraft => ({
  id,
  mode: "create",
  volumeId: null,
  name: null,
  suffix,
  sizeGiB: `${sizeGiB}`,
  target,
});

export const addMount = (
  mounts: ReadonlyArray<MountDraft>,
  mode: MountDraft["mode"],
): ReadonlyArray<MountDraft> => {
  const used = new Set(mounts.map(({ target }) => cleanTarget(target)));
  let target = "/data";
  for (let copy = 2; used.has(target); copy += 1) target = `/data${copy}`;
  return [...mounts, { ...createdMount(nextRowId(mounts), target), mode }];
};

export const addVariable = (
  variables: ReadonlyArray<VariableDraft>,
): ReadonlyArray<VariableDraft> => [
  ...variables,
  { id: nextRowId(variables), key: "", value: Redacted.make(""), secret: false },
];

export const addPort = (ports: ReadonlyArray<PortDraft>): ReadonlyArray<PortDraft> => [
  ...ports,
  { id: nextRowId(ports), container: "", protocol: "tcp", exposure: "private", host: "" },
];

const recipePorts = (facts: RecipeFacts, room: PortRoom) => {
  const grouped = new Map<string, PortDraft>();
  for (const { containerPort, exposure, protocol } of facts.ports) {
    const key = `${containerPort}/${exposure}`;
    const existing = grouped.get(key);
    grouped.set(
      key,
      existing === undefined
        ? {
            id: grouped.size + 1,
            container: `${containerPort}`,
            protocol,
            exposure,
            host: "",
          }
        : { ...existing, protocol: existing.protocol === protocol ? protocol : "both" },
    );
  }
  return publishPorts([...grouped.values()], room);
};

export const withRecipe = (
  draft: ServerDraft,
  recipe: Catalog.Recipe,
  facts: RecipeFacts,
  room: PortRoom,
): ServerDraft =>
  draft.source === "recipe" && draft.recipeRevisionId === recipe.latestRevision.id
    ? draft
    : {
        ...switchSource(draft, "recipe", ""),
        recipeId: recipe.id,
        recipeRevisionId: recipe.latestRevision.id,
        recipeSecrets: facts.variables.filter(({ secret }) => secret).map(({ key }) => key),
        cores: `${facts.limits.cpuMillis / 1000}`,
        memoryGiB: `${Number((facts.limits.memoryMiB / 1024).toFixed(4))}`,
        processes: `${facts.limits.pidsLimit}`,
        mounts: facts.volumes.map(({ name, target, sizeGiB }, index) =>
          createdMount(index + 1, target, name, sizeGiB),
        ),
        ports: recipePorts(facts, room),
      };

export const withPreset = (
  draft: ServerDraft,
  preset: AppPreset,
  secrets: ReadonlyArray<Redacted.Redacted<string>>,
): ServerDraft => {
  const unused = [...secrets];
  return {
    ...switchSource(draft, "preset", preset.serverName),
    presetId: preset.id,
    image: preset.image,
    cores: preset.cores,
    memoryGiB: preset.memoryGiB,
    mounts: [createdMount(1, preset.dataPath, "data", preset.dataSizeGiB)],
    ports: preset.httpPorts.map((port, index) => ({
      id: index + 1,
      container: `${port}`,
      protocol: "tcp",
      exposure: "http",
      host: "",
    })),
    variables: preset.variables.map(({ key, value, generated }, index) => ({
      id: index + 1,
      key,
      value: (generated === true ? unused.shift() : undefined) ?? Redacted.make(value),
      secret: generated === true,
    })),
  };
};

export const withBuild = (
  draft: ServerDraft,
  build: Pick<Builds.Build, "id" | "repository">,
): ServerDraft =>
  draft.source === "build" && draft.buildId === build.id
    ? draft
    : {
        ...switchSource(draft, "build", sourceName(build.repository).split("/").at(-1) ?? ""),
        buildId: build.id,
      };

export const withImage = (draft: ServerDraft): ServerDraft =>
  draft.source === "image" ? draft : switchSource(draft, "image", "");

const cleanTarget = (typed: string) => {
  const target = typed.trim();
  return target.length > 1 ? target.replace(/\/+$/u, "") : target;
};

const cutName = (text: string, limit: number) => {
  let kept = "";
  for (const point of text) {
    if (kept.length + point.length > limit) break;
    kept += point;
  }
  return kept.trimEnd();
};

const suggestVolumeName = (serverName: string, suffix: string, taken: ReadonlySet<string>) => {
  const base = serverName.trim();
  if (base === "") return "";
  for (let copy = 1; ; copy += 1) {
    const ending = copy === 1 ? `_${suffix}` : `_${suffix}${copy}`;
    const name = `${cutName(base, NAME_MAX - ending.length)}${ending}`;
    if (!taken.has(name)) return name;
  }
};

export const newVolumeNames = ({
  mounts,
  name,
}: Pick<ServerDraft, "mounts" | "name">): ReadonlyMap<number, string> => {
  const created = mounts.filter(({ mode }) => mode === "create");
  const taken = new Set(created.flatMap((mount) => mount.name?.trim() ?? []));
  return new Map(
    created.map((mount) => {
      const chosen = mount.name?.trim() ?? suggestVolumeName(name, mount.suffix, taken);
      taken.add(chosen);
      return [mount.id, chosen];
    }),
  );
};

const amountOf = (typed: string) => {
  const amount = Number(typed);
  return typed.trim() !== "" && Number.isFinite(amount) && amount > 0 ? amount : null;
};

const wholeOf = (typed: string, lowest = 0) => {
  const whole = Number(typed);
  return typed.trim() !== "" && Number.isInteger(whole) && whole >= lowest ? whole : null;
};

export interface ServerOwner {
  readonly uid: number;
  readonly gid: number;
}

const textLines = (text: string) => {
  const kept = text.replace(/\n+$/u, "");
  return kept === "" ? [] : kept.split("\n");
};

export interface ServerContext {
  readonly room: PortRoom;
  readonly recipesOnly: boolean;
  readonly offeredRevisions: ReadonlyArray<Ids.RecipeRevisionId> | null;
  readonly facts: RecipeFacts | null;
  readonly buildAvailable: boolean | null;
}

const firstOf = (checks: ReadonlyArray<string | null | false>): string | null =>
  checks.find((check) => typeof check === "string") || null;

const sourceProblem = (draft: ServerDraft, context: ServerContext) => {
  switch (draft.source) {
    case "recipe":
      return draft.recipeRevisionId === null ||
        (context.offeredRevisions !== null &&
          !context.offeredRevisions.some((id) => id === draft.recipeRevisionId))
        ? "Select a recipe."
        : null;
    case "preset":
      if (context.recipesOnly) return "Select a recipe.";
      return presetOf(draft.presetId) === undefined ? "Select an app preset." : null;
    case "build":
      if (context.recipesOnly) return "Select a recipe.";
      if (draft.buildId === null) return "Select a build to deploy.";
      return context.buildAvailable === false
        ? "This build is unavailable. Choose another source."
        : null;
    case "image":
      return context.recipesOnly ? "Select a recipe." : null;
  }
};

const recipeValueProblems = (
  draft: ServerDraft,
  facts: RecipeFacts | null,
): ReadonlyMap<string, string> =>
  new Map(
    (facts?.variables ?? []).flatMap((variable) => {
      const value = draft.values[variable.key];
      const problem = recipeValueProblem(
        variable,
        value === undefined ? "" : Redacted.value(value),
      );
      return problem === null ? [] : [[variable.key, problem]];
    }),
  );

const isProcessInput = Schema.is(Schema.toType(Catalog.ProcessInput));

export const basicsProblems = (draft: ServerDraft) => {
  const custom = draft.source !== "recipe";
  const named = draft.name.trim();
  const imaged = draft.source === "image" || draft.source === "preset";
  const image = draft.image.trim();
  return {
    image: !imaged
      ? null
      : image === ""
        ? "Enter a container image."
        : isProcessInput({ image })
          ? null
          : "Enter a registry image, such as postgres:18.",
    name:
      named === ""
        ? "Enter a server name."
        : named.length > NAME_MAX
          ? `Server names can be at most ${NAME_MAX} characters.`
          : null,
    user:
      custom && draft.user.trim() !== "" && userIn(draft.user) === null
        ? "Enter a whole UID (0 or higher), or UID:GID."
        : null,
    workingDir:
      custom && draft.workingDir.trim() !== "" && !draft.workingDir.trim().startsWith("/")
        ? "Working directory must start with /."
        : null,
    scratchPaths: custom
      ? (scratchProblems(draft.scratchPaths).find((problem) => problem !== null) ?? null)
      : null,
    shmMiB:
      custom && draft.shmMiB.trim() !== "" && wholeOf(draft.shmMiB, 1) === null
        ? "Shared memory must be a whole number of MiB, 1 or more."
        : null,
  };
};

const { cpuMillis: CPU, memoryMiB: MEMORY, pidsLimit: PROCESSES } = Catalog.LIMIT_BOUNDS;

const limitsOf = (draft: ServerDraft): Catalog.UnitLimits => ({
  cpuMillis: Math.round((amountOf(draft.cores) ?? 0) * 1000),
  memoryMiB: Math.round((amountOf(draft.memoryGiB) ?? 0) * 1024),
  pidsLimit: Number(draft.processes),
});

export const limitProblems = (draft: ServerDraft) => {
  const { cpuMillis, memoryMiB } = limitsOf(draft);
  const processes = wholeOf(draft.processes);
  const shm = draft.source === "recipe" ? null : wholeOf(draft.shmMiB, 1);
  return {
    cores:
      cpuMillis < CPU.min || cpuMillis > CPU.max
        ? `CPU must be between ${CPU.min / 1000} and ${CPU.max / 1000} cores.`
        : null,
    memoryGiB:
      memoryMiB < MEMORY.min || memoryMiB > MEMORY.max
        ? `Memory must be between ${MEMORY.min} MiB and ${MEMORY.max / 1024} GiB.`
        : shm !== null && shm > memoryMiB
          ? `Shared memory (/dev/shm) can be at most the memory limit, ${memoryMiB} MiB.`
          : null,
    processes:
      processes === null || processes < PROCESSES.min || processes > PROCESSES.max
        ? `Process limit must be a whole number between ${PROCESSES.min} and ${PROCESSES.max}.`
        : null,
  };
};

const mountProblem = (draft: ServerDraft): string | null => {
  const names = newVolumeNames(draft);
  for (const mount of draft.mounts) {
    if (mount.mode === "existing") {
      if (mount.volumeId === null) return "Select a volume for each mount, or remove the row.";
      continue;
    }
    const name = names.get(mount.id) ?? "";
    if (name === "") return "Enter a name for each new volume.";
    if (name.length > NAME_MAX) return `Volume names can be at most ${NAME_MAX} characters.`;
    if (amountOf(mount.sizeGiB) === null) {
      return "Each new volume's disk limit must be greater than zero.";
    }
  }
  const picked = draft.mounts.filter(({ mode }) => mode === "existing");
  if (new Set(picked.map(({ volumeId }) => volumeId)).size < picked.length) {
    return "Each volume can only be mounted once.";
  }
  if (new Set(names.values()).size < names.size) return "Give each new volume its own name.";
  const targets = draft.mounts.map(({ target }) => cleanTarget(target));
  if (targets.some((target) => !target.startsWith("/")))
    return "Each mount path must start with /.";
  const repeated = targets.find((target, index) => targets.indexOf(target) !== index);
  return repeated === undefined ? null : `Another volume is already mounted at ${repeated}.`;
};

const isVariableKey = Schema.is(Catalog.VariableKey);
const encodeVariableValue = Schema.encodeOption(Catalog.VariableValue);

export const variableProblems = (
  variables: ReadonlyArray<VariableDraft>,
): ReadonlyArray<string | null> => {
  const used = new Set<string>();
  return variables.map((row) => {
    const key = row.key.trim();
    const value = Redacted.value(row.value);
    if (key === "") return "Enter a name for each variable, or remove the row.";
    if (!isVariableKey(key)) {
      return `${row.key.trim()}: use letters, numbers, and underscores only, not starting with a number.`;
    }
    if (used.has(key)) return `${key} is defined more than once.`;
    used.add(key);
    if (row.secret && value === "") return `Enter a value for the secret ${key}.`;
    if (value.includes("\0")) return `${key}: remove the NUL character.`;
    return Option.isSome(encodeVariableValue(value)) ? null : `${key}: this value is too long.`;
  });
};

const STEPS = [
  { id: "source", title: "Source" },
  { id: "basics", title: "Basics" },
  { id: "resources", title: "Resources" },
  { id: "network", title: "Network" },
  { id: "review", title: "Review" },
] as const;

export const ServerStep = Schema.Literals(["source", "basics", "resources", "network", "review"]);
export type ServerStep = typeof ServerStep.Type;

/** A recipe fills in the resources and network steps, until asked to customize them. */
export const isQuick = ({ source, customize }: Pick<ServerDraft, "source" | "customize">) =>
  source === "recipe" && !customize;

export const serverSteps = (draft: Pick<ServerDraft, "source" | "customize">) =>
  isQuick(draft) ? STEPS.filter(({ id }) => id !== "resources" && id !== "network") : STEPS;

const STEP_CHECKS: Readonly<
  Record<ServerStep, (draft: ServerDraft, context: ServerContext) => string | null>
> = {
  source: sourceProblem,
  basics: (draft, { facts }) =>
    firstOf([
      ...Object.values(basicsProblems(draft)),
      ...(draft.source === "recipe" ? recipeValueProblems(draft, facts).values() : []),
    ]),
  resources: (draft) => firstOf([...Object.values(limitProblems(draft)), mountProblem(draft)]),
  network: (draft, { room }) =>
    firstOf([
      ...portProblems(draft.ports, room).map((problem) => problem?.message ?? null),
      ...variableProblems(draft.variables),
    ]),
  review: () => null,
};

export const stepProblem = (step: ServerStep, draft: ServerDraft, context: ServerContext) =>
  STEP_CHECKS[step](draft, context);

export const reachableStep = (draft: ServerDraft, context: ServerContext) => {
  const steps = serverSteps(draft);
  const blocked = steps.findIndex(({ id }) => stepProblem(id, draft, context) !== null);
  return blocked === -1 ? steps.length - 1 : blocked;
};

const processOf = (draft: ServerDraft): Catalog.ProcessInput => {
  const cmd = textLines(draft.command);
  const entrypoint = textLines(draft.entrypoint);
  const user = userIn(draft.user);
  const workingDir = draft.workingDir.trim();
  const tmpfs = scratchPathsOf(draft.scratchPaths).map((path) => ({ path }));
  const shm = wholeOf(draft.shmMiB, 1);
  return {
    ...(draft.buildId === null ? { image: draft.image.trim() } : { buildId: draft.buildId }),
    ...(cmd.length === 0 ? {} : { cmd }),
    ...(entrypoint.length === 0 ? {} : { entrypoint }),
    ...(user === null ? {} : { user }),
    ...(workingDir === "" ? {} : { workingDir }),
    ...(draft.console ? { console: true } : {}),
    ...(tmpfs.length === 0 ? {} : { tmpfs }),
    ...(draft.capAdd.length === 0
      ? {}
      : { capAdd: Capabilities.UNIT_CAPABILITIES.filter((each) => draft.capAdd.includes(each)) }),
    ...(shm === null ? {} : { shmSizeBytes: shm * Bytes.MiB }),
  };
};

const changedValues = (draft: ServerDraft, facts: RecipeFacts | null) =>
  Object.fromEntries(
    (facts?.variables ?? []).flatMap(({ key, defaultValue }) => {
      const redacted = draft.values[key];
      const value = redacted === undefined ? "" : Redacted.value(redacted);
      return value === "" || value === defaultValue ? [] : [[key, value]];
    }),
  );

const mountsOf = (draft: ServerDraft): ReadonlyArray<Catalog.CreateMountInput> => {
  const names = newVolumeNames(draft);
  return draft.mounts.map((mount) => {
    const target = cleanTarget(mount.target);
    return mount.volumeId !== null && mount.mode === "existing"
      ? { volumeId: mount.volumeId, target }
      : {
          create: {
            name: names.get(mount.id) ?? "",
            capBytes: Math.round((amountOf(mount.sizeGiB) ?? 0) * Bytes.GiB),
          },
          target,
        };
  });
};

export const serverCreateOf = (
  draft: ServerDraft,
  context: ServerContext,
): Result.Result<Redacted.Redacted<Catalog.UnitCreate>, string> => {
  const blocked = firstOf(STEPS.map(({ id }) => stepProblem(id, draft, context)));
  if (blocked !== null) return Result.fail(blocked);
  const values = changedValues(draft, context.facts);
  const mounts = mountsOf(draft);
  const ports = draft.ports.flatMap(portCreatesOf);
  const variables = draft.variables.map((row) => ({
    key: row.key.trim(),
    kind: row.secret ? ("secret" as const) : ("value" as const),
    value: Redacted.value(row.value),
  }));
  return Result.succeed(
    Redacted.make({
      name: draft.name.trim(),
      kind: draft.source === "recipe" ? (context.facts?.kind ?? "game") : "app",
      limits: limitsOf(draft),
      start: draft.start,
      ...(mounts.length === 0 ? {} : { mounts }),
      ...(ports.length === 0 ? {} : { ports }),
      ...(variables.length === 0 ? {} : { variables }),
      ...(draft.startsAfter.length === 0 ? {} : { startsAfter: draft.startsAfter }),
      ...(draft.recipeRevisionId === null
        ? { process: processOf(draft) }
        : {
            recipeRevisionId: draft.recipeRevisionId,
            ...(Object.keys(values).length === 0 ? {} : { values }),
          }),
    }),
  );
};

export const draftOwner = (draft: ServerDraft, facts: RecipeFacts | null): ServerOwner | null =>
  draft.source === "recipe" ? (facts?.owner ?? null) : userIn(draft.user);

export const volumeOwnerWarning = (
  volume: {
    readonly ownerUid: number | null;
    readonly ownerGid: number | null;
    readonly shareGroupGid: number | null;
  },
  owner: ServerOwner | null,
): string | null =>
  owner === null ||
  volume.ownerUid === null ||
  volume.shareGroupGid !== null ||
  (volume.ownerUid === owner.uid && volume.ownerGid === owner.gid)
    ? null
    : `This volume is owned by ${volume.ownerUid}:${volume.ownerGid}, while the server runs as ${owner.uid}:${owner.gid}. Mounting it will be rejected.`;

export const presetOf = (id: string | null) => APP_PRESETS.find((preset) => preset.id === id);

/** What a tab keeps of a draft: everything but its secrets. */
export const KeptServer = ServerDraft.mapFields((fields) => ({
  ...fields,
  values: Schema.Record(Schema.String, Schema.String),
  variables: Schema.Array(Schema.Struct({ ...VariableDraft.fields, value: Schema.String })),
}));

export const keptOf = (draft: ServerDraft): typeof KeptServer.Type => ({
  ...draft,
  values: Object.fromEntries(
    Object.entries(draft.values).flatMap(([key, value]) =>
      draft.recipeSecrets.includes(key) ? [] : [[key, Redacted.value(value)]],
    ),
  ),
  variables: draft.variables.map((row) => ({
    ...row,
    value: row.secret ? "" : Redacted.value(row.value),
  })),
});

export const draftOfKept = (kept: typeof KeptServer.Type): ServerDraft => ({
  ...kept,
  values: Object.fromEntries(
    Object.entries(kept.values).map(([key, value]) => [key, Redacted.make(value)]),
  ),
  variables: kept.variables.map((row) => ({ ...row, value: Redacted.make(row.value) })),
});
