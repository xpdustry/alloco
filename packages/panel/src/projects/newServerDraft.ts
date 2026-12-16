import { RecipeVariables, VariableValues } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { VARIABLE_KEY } from "../api/variables.ts";
import { sessionDrafts, type DraftFamily } from "../drafts/sessionDraft.ts";
import { limitsOf as limitsIn } from "../org/budget.ts";
import {
  argsOf,
  userIn,
  capabilitiesIn,
  isCapability,
  processFieldsOf,
  processTextProblem,
  shmBytesIn,
  shmProblem,
  type Capability,
  type ProcessText,
} from "../units/processText.ts";
import { presetOf, randomSecret, type AppPreset } from "./AppPresets.ts";
import { repoLabel } from "./buildView.ts";
import { processesProblem } from "./limits.ts";
import { cleanTarget, targetProblem } from "./mounts.ts";
import {
  claimsOf,
  EMPTY_PORT,
  nextFreePort,
  portDraftProblem,
  portsOf,
  protocolsOf,
  exposureOf,
  type Claim,
  type Exposure,
  type PortDraft,
  type ProtocolChoice,
} from "./portDraft.ts";
// Type-only import keeps the YAML parser inside New Server's lazy chunk.
import { checkLabelOf, type RecipeFacts, type RecipeVariable } from "./recipeFacts.ts";
import { bytesOf } from "./volumeCap.ts";

export type Source = "recipe" | "preset" | "image" | "build";

export interface MountDraft {
  readonly mode: MountMode;
  readonly volume: string;
  readonly name: string | null;
  readonly suffix: string;
  readonly sizeGiB: string;
  readonly target: string;
}

export type MountMode = "create" | "existing";

export interface VariableRow {
  readonly key: string;
  readonly value: string;
  readonly secret: boolean;
}

export interface Draft extends ProcessText {
  readonly source: Source;
  readonly preset: string;
  readonly build: string;
  readonly name: string;
  readonly suggestedName: string;
  readonly image: string;
  readonly command: string;
  readonly recipe: string;
  readonly values: Readonly<Record<string, string>>;
  readonly recipeSecrets: ReadonlyArray<string>;
  readonly cores: string;
  readonly memoryGiB: string;
  readonly processes: string;
  readonly mounts: ReadonlyArray<MountDraft>;
  readonly ports: ReadonlyArray<PortDraft>;
  readonly variables: ReadonlyArray<VariableRow>;
  readonly startsAfter: ReadonlyArray<string>;
  readonly start: boolean;
  /** A recipe's optional steps (resources, network) are shown. */
  readonly customize: boolean;
}

export const EMPTY: Draft = {
  source: "image",
  preset: "",
  build: "",
  name: "",
  suggestedName: "",
  image: "",
  user: "",
  entrypoint: "",
  command: "",
  workingDir: "",
  console: false,
  tmpfs: "",
  capAdd: [],
  shmMiB: "",
  recipe: "",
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

const DEFAULT_SIZE_GIB = 10;

export const newMount = (
  target: string,
  suffix = "data",
  sizeGiB = DEFAULT_SIZE_GIB,
): MountDraft => ({
  mode: "create",
  volume: "",
  name: null,
  suffix,
  sizeGiB: String(sizeGiB),
  target,
});

export const addedMount = (mounts: ReadonlyArray<MountDraft>, mode: MountMode): MountDraft => {
  const used = new Set(mounts.map((mount) => cleanTarget(mount.target)));
  const target = used.has("/data") ? `/data${mounts.length + 1}` : "/data";
  return { ...newMount(target), mode };
};
export const EMPTY_VARIABLE: VariableRow = { key: "", value: "", secret: false };

/** The draft runs a recipe's process, which fills in what the person would otherwise type. */
export const fromRecipe = (draft: Pick<Draft, "source">) => draft.source === "recipe";

const gibOf = (mib: number | null, fallback: string) =>
  mib === null ? fallback : String(Math.round((mib / 1024) * 1000) / 1000);

const coresOf = (millis: number | null, fallback: string) =>
  millis === null ? fallback : String(millis / 1000);

const switched = (draft: Draft, source: Source, suggestion: string): Draft => {
  const typed = draft.name.trim() !== "" && draft.name !== draft.suggestedName;
  const supplied = draft.source === "preset" || draft.source === "recipe";
  return {
    ...EMPTY,
    source,
    name: typed ? draft.name : suggestion,
    suggestedName: suggestion,
    cores: supplied ? EMPTY.cores : draft.cores,
    memoryGiB: supplied ? EMPTY.memoryGiB : draft.memoryGiB,
    processes: draft.source === "recipe" ? EMPTY.processes : draft.processes,
    startsAfter: draft.startsAfter,
    start: draft.start,
    customize: draft.customize,
  };
};

export type PortRoom = Pick<DraftContext, "ranges" | "claims">;

/** Moves each private port to the next free public port, leaving it private when none is free. */
export const published = (
  ports: ReadonlyArray<PortDraft>,
  room: PortRoom,
): ReadonlyArray<PortDraft> =>
  ports.reduce<ReadonlyArray<PortDraft>>((made, port, index) => {
    if (exposureOf(port) !== "private") return [...made, port];
    const others = [...made, ...ports.slice(index + 1)];
    const host = nextFreePort(room.ranges, protocolsOf(port.protocol), [
      ...room.claims,
      ...claimsOf(others),
    ]);
    return [...made, host === null ? port : { ...port, exposure: "public", host: String(host) }];
  }, []);

/** A recipe's ports, each private unless the recipe says it speaks HTTP. */
export const recipePortsOf = (facts: RecipeFacts): ReadonlyArray<PortDraft> => {
  const protocols = new Map<number, ReadonlySet<string>>();
  const http = new Set<number>();
  for (const port of facts.ports) {
    const protocol = port.protocol === "udp" ? "udp" : "tcp";
    protocols.set(
      port.containerPort,
      new Set([...(protocols.get(port.containerPort) ?? []), protocol]),
    );
    if (port.http && protocol === "tcp") http.add(port.containerPort);
  }
  return [...protocols].map(([container, each]) => ({
    ...EMPTY_PORT,
    container: String(container),
    protocol: each.size > 1 ? "both" : each.has("udp") ? "udp" : "tcp",
    ...(http.has(container) ? { exposure: "http" as const } : {}),
  }));
};

export const withRecipe = (
  draft: Draft,
  recipe: string,
  facts: RecipeFacts,
  room: PortRoom,
): Draft => {
  if (draft.source === "recipe" && draft.recipe === recipe) return draft;
  const fresh = switched(draft, "recipe", "");
  return {
    ...fresh,
    recipe,
    recipeSecrets: facts.variables.filter((each) => each.secret).map((each) => each.key),
    mounts: facts.volumes.map((volume) => newMount(volume.target, volume.name, volume.sizeGiB)),
    // A game's players join over the internet; an app, such as a database, stays private.
    ports: facts.kind === "game" ? published(recipePortsOf(facts), room) : recipePortsOf(facts),
    cores: coresOf(facts.limits.cpuMillis, fresh.cores),
    memoryGiB: gibOf(facts.limits.memoryMiB, fresh.memoryGiB),
    processes: String(facts.limits.pidsLimit ?? EMPTY.processes),
  };
};

export const withPreset = (draft: Draft, preset: AppPreset): Draft =>
  draft.source === "preset" && draft.preset === preset.id
    ? draft
    : {
        ...switched(draft, "preset", preset.name),
        preset: preset.id,
        image: preset.image,
        command: (preset.command ?? []).join("\n"),
        tmpfs: (preset.tmpfs ?? []).join("\n"),
        cores: preset.cores,
        memoryGiB: preset.memoryGiB,
        mounts: [newMount(preset.dataPath, "data", preset.dataSizeGiB)],
        ports: preset.ports,
        variables: preset.variables.map((variable) => ({
          key: variable.key,
          secret: variable.secret,
          value: variable.generate === true ? randomSecret() : variable.value,
        })),
      };

const repoName = (repository: string) => repoLabel(repository).split("/").at(-1) ?? "";

export const withBuild = (
  draft: Draft,
  build: Pick<Schemas["Build"], "id" | "repository">,
): Draft =>
  draft.source === "build" && draft.build === build.id
    ? draft
    : { ...switched(draft, "build", repoName(build.repository)), build: build.id };

export const withImage = (draft: Draft): Draft =>
  draft.source === "image" ? draft : switched(draft, "image", "");

export interface Owner {
  readonly uid: number;
  readonly gid: number;
}

export const ownerWarning = (
  volume: Pick<Schemas["Volume"], "ownerUid" | "ownerGid" | "shareGroupGid"> | undefined,
  owner: Owner | null,
) =>
  volume === undefined ||
  owner === null ||
  volume.ownerUid === null ||
  volume.shareGroupGid !== null ||
  (volume.ownerUid === owner.uid && volume.ownerGid === owner.gid)
    ? undefined
    : `This volume is owned by ${volume.ownerUid}:${volume.ownerGid}, while the server runs as ${owner.uid}:${owner.gid}. Mounting it will be rejected.`;

export const userOf = (draft: Draft): Owner | null => userIn(draft.user);

const processOf = (draft: Draft): Schemas["ProcessInput"] => {
  const cmd = argsOf(draft.command);
  return {
    ...(draft.source === "build" ? { buildId: draft.build } : { image: draft.image.trim() }),
    ...(cmd.length === 0 ? {} : { cmd }),
    ...processFieldsOf(draft),
  };
};

const limitsOf = (draft: Draft): Schemas["UnitLimits"] => ({
  ...limitsIn(draft),
  pidsLimit: Number(draft.processes),
});

export interface DraftContext {
  readonly ranges: ReadonlyArray<Pick<Schemas["PortRange"], "fromPort" | "toPort">>;
  readonly claims: ReadonlyArray<Claim>;
  readonly recipeVariables?: ReadonlyArray<RecipeVariable>;
  /** What the picked recipe makes. */
  readonly recipeKind?: Schemas["UnitKind"];
  /** The person may only run recipes here: no image, preset or build. */
  readonly recipesOnly?: boolean;
  /** Latest revisions of the recipes this organisation may run, once listed. */
  readonly offered?: ReadonlyArray<string> | undefined;
  /** Builds whose images can still be used by this project. */
  readonly deployable?: ReadonlyArray<string> | undefined;
}

export const claimsFor = (
  ports: ReadonlyArray<PortDraft>,
  index: number,
  claims: ReadonlyArray<Claim>,
): ReadonlyArray<Claim> => [...claims, ...claimsOf(ports.filter((_, other) => other !== index))];

const NAME_MAX = 64;

const rowProblem = (mount: MountDraft, name: string) =>
  mount.mode === "existing"
    ? firstFailure([[mount.volume === "", "Select a volume for each mount, or remove the row."]])
    : firstFailure([
        [name === "", "Enter a name for each new volume."],
        [name.length > NAME_MAX, `Volume names can be at most ${NAME_MAX} characters.`],
        [
          bytesOf(mount.sizeGiB) === null,
          "Each new volume's disk limit must be greater than zero.",
        ],
      ]);

const hasRepeats = (values: ReadonlyArray<string>) => new Set(values).size < values.length;

const mountsProblem = (mounts: ReadonlyArray<MountDraft>, unitName: string) => {
  const names = newVolumeNames(mounts, unitName);
  for (const [index, mount] of mounts.entries()) {
    const problem = rowProblem(mount, names[index] ?? "");
    if (problem !== null) return problem;
  }
  const picked = mounts.filter((mount) => mount.mode === "existing").map((mount) => mount.volume);
  if (hasRepeats(picked)) return "Each volume can only be mounted once.";
  if (hasRepeats(names.filter((name) => name !== ""))) return "Give each new volume its own name.";
  for (const [index, mount] of mounts.entries()) {
    const problem = targetProblem(mount.target, mounts.slice(0, index));
    if (problem !== null) return problem;
  }
  return null;
};

const portsProblem = (ports: ReadonlyArray<PortDraft>, context: DraftContext) => {
  for (const [index, port] of ports.entries()) {
    const problem = portDraftProblem(port, context.ranges, claimsFor(ports, index, context.claims));
    if (problem !== null) return problem;
  }
  const keys = ports.flatMap((port) =>
    protocolsOf(port.protocol).map((protocol) => `${Number(port.container)}/${protocol}`),
  );
  return new Set(keys).size < keys.length ? "Each container port can only be listed once." : null;
};

export const variableProblem = (row: VariableRow, others: ReadonlyArray<VariableRow>) => {
  const key = row.key.trim();
  if (key === "") return "Enter a name for each variable, or remove the row.";
  if (!VARIABLE_KEY.test(key)) {
    return `${key}: use letters, numbers, and underscores only, not starting with a number.`;
  }
  if (others.some((other) => other.key.trim() === key)) return `${key} is defined more than once.`;
  if (row.secret && row.value === "") return `Enter a value for the secret ${key}.`;
  if (VariableValues.isReserved(row.value)) return `${key}: ${VariableValues.RESERVED_REFUSAL}`;
  return null;
};

const variablesProblem = (rows: ReadonlyArray<VariableRow>) => {
  for (const [index, row] of rows.entries()) {
    const problem = variableProblem(row, rows.slice(0, index));
    if (problem !== null) return problem;
  }
  return null;
};

const firstFailure = (checks: ReadonlyArray<readonly [failed: boolean, reason: string]>) =>
  checks.find(([failed]) => failed)?.[1] ?? null;

const sourceProblem = (draft: Draft, context: DraftContext) =>
  firstFailure([
    [context.recipesOnly === true && draft.source !== "recipe", "Select a recipe."],
    [draft.source === "recipe" && draft.recipe === "", "Select a recipe."],
    [
      draft.source === "recipe" &&
        context.offered !== undefined &&
        !context.offered.includes(draft.recipe),
      "Select a recipe.",
    ],
    [draft.source === "preset" && presetOf(draft.preset) === undefined, "Select an app preset."],
    [draft.source === "build" && draft.build === "", "Select a build to deploy."],
    [
      draft.source === "build" &&
        context.deployable !== undefined &&
        !context.deployable.includes(draft.build),
      "This build is unavailable. Choose another source.",
    ],
  ]);

/** Mirrors the node's check of an install value; an empty one keeps the recipe's default. */
export const recipeValueProblem = (variable: RecipeVariable, value: string | undefined) => {
  const given = value ?? "";
  if (given === "" && variable.required) {
    return variable.type === "boolean"
      ? `Tick “${checkLabelOf(variable)}” to continue.`
      : `Enter a value for ${variable.key}.`;
  }
  const problem = RecipeVariables.valueProblem(variable.key, variable, given);
  return problem === undefined ? null : `${problem}.`;
};

const recipeValuesProblem = (draft: Draft, context: DraftContext) => {
  if (draft.source !== "recipe") return null;
  for (const variable of context.recipeVariables ?? []) {
    const problem = recipeValueProblem(variable, draft.values[variable.key]);
    if (problem !== null) return problem;
  }
  return null;
};

/** Why the `/dev/shm` typed on Basics does not fit the memory picked on Resources. */
export const shmFitProblem = (draft: Draft) =>
  fromRecipe(draft) ? null : shmProblem(shmBytesIn(draft.shmMiB), limitsOf(draft).memoryMiB);

const basicsProblem = (draft: Draft, context: DraftContext) =>
  firstFailure([
    [draft.source === "image" && draft.image.trim() === "", "Enter a container image."],
    [draft.name.trim() === "", "Enter a server name."],
    [draft.source === "preset" && draft.image.trim() === "", "Enter a container image."],
  ]) ??
  (fromRecipe(draft) ? null : processTextProblem(draft)) ??
  recipeValuesProblem(draft, context);

const resourcesProblem = (draft: Draft) => {
  const limits = limitsOf(draft);
  return (
    firstFailure([
      [
        !(limits.cpuMillis > 0 && limits.memoryMiB > 0),
        "CPU and memory limits must be greater than zero.",
      ],
    ]) ??
    shmFitProblem(draft) ??
    processesProblem(draft.processes) ??
    mountsProblem(draft.mounts, draft.name)
  );
};

export const STEPS = [
  { id: "source", title: "Source" },
  { id: "basics", title: "Basics" },
  { id: "resources", title: "Resources" },
  { id: "network", title: "Network" },
  { id: "summary", title: "Review" },
] as const;

export type Step = (typeof STEPS)[number];
export type StepId = Step["id"];

/** A game skips the steps its recipe already fills in, until asked to customize them. */
export const quick = (draft: Pick<Draft, "source" | "customize">) =>
  fromRecipe(draft) && !draft.customize;

const OPTIONAL: ReadonlySet<StepId> = new Set(["resources", "network"]);

export const stepsOf = (draft: Pick<Draft, "source" | "customize">): ReadonlyArray<Step> =>
  quick(draft) ? STEPS.filter((step) => !OPTIONAL.has(step.id)) : STEPS;

const STEP_CHECKS: Readonly<
  Record<StepId, (draft: Draft, context: DraftContext) => string | null>
> = {
  source: sourceProblem,
  basics: basicsProblem,
  resources: resourcesProblem,
  network: (draft, context) =>
    portsProblem(draft.ports, context) ?? variablesProblem(draft.variables),
  summary: () => null,
};

export const stepProblem = (step: StepId, draft: Draft, context: DraftContext) =>
  STEP_CHECKS[step](draft, context);

export const reachableStep = (draft: Draft, context: DraftContext): number => {
  const steps = stepsOf(draft);
  const blocked = steps.findIndex((step) => stepProblem(step.id, draft, context) !== null);
  return blocked === -1 ? steps.length - 1 : blocked;
};

const missingOf = (draft: Draft, context: DraftContext) =>
  STEPS.map((step) => stepProblem(step.id, draft, context)).find((problem) => problem !== null);

const valuesOf = (draft: Draft, context: DraftContext) => {
  const known = new Map(
    (context.recipeVariables ?? []).map((variable) => [variable.key, variable] as const),
  );
  const changed = Object.entries(draft.values).filter(([key, value]) => {
    if (value === "") return false;
    if (context.recipeVariables === undefined) return true;
    const variable = known.get(key);
    return variable !== undefined && value !== variable.defaultValue;
  });
  return changed.length === 0 ? {} : { values: Object.fromEntries(changed) };
};

const runsOf = (draft: Draft, context: DraftContext) =>
  fromRecipe(draft)
    ? { recipeRevisionId: draft.recipe, ...valuesOf(draft, context) }
    : { process: processOf(draft) };

const variableOf = (row: VariableRow): Schemas["VariableInput"] => ({
  key: row.key.trim(),
  kind: row.secret ? "secret" : "value",
  value: row.value,
});

const listsOf = (draft: Draft) => {
  const names = newVolumeNames(draft.mounts, draft.name);
  const mounts: Array<Schemas["CreateMountInput"]> = draft.mounts.map((mount, index) =>
    mount.mode === "create"
      ? {
          create: { name: names[index] ?? "", capBytes: bytesOf(mount.sizeGiB) ?? 0 },
          target: cleanTarget(mount.target),
        }
      : { volumeId: mount.volume, target: cleanTarget(mount.target) },
  );
  const ports = draft.ports.flatMap(portsOf);
  const variables = draft.variables.map(variableOf);
  return {
    ...(mounts.length === 0 ? {} : { mounts }),
    ...(ports.length === 0 ? {} : { ports }),
    ...(variables.length === 0 ? {} : { variables }),
    ...(draft.startsAfter.length === 0 ? {} : { startsAfter: [...draft.startsAfter] }),
  };
};

export const createOf = (draft: Draft, context: DraftContext): Schemas["UnitCreate"] | string =>
  missingOf(draft, context) ?? {
    name: draft.name.trim(),
    kind: fromRecipe(draft) ? (context.recipeKind ?? "game") : "app",
    limits: limitsOf(draft),
    start: draft.start,
    ...listsOf(draft),
    ...runsOf(draft, context),
  };

export const isModified = (draft: Draft) => JSON.stringify(draft) !== JSON.stringify(EMPTY);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: unknown, fallback: string) => (typeof value === "string" ? value : fallback);

const flagOf = (value: unknown, fallback: boolean) =>
  typeof value === "boolean" ? value : fallback;

const oneOf = <T extends string>(value: unknown, choices: ReadonlyArray<T>, fallback: T): T =>
  choices.find((choice) => choice === value) ?? fallback;

const MODES: ReadonlyArray<MountMode> = ["create", "existing"];

const mountFrom = (value: unknown): ReadonlyArray<MountDraft> => {
  if (!isRecord(value)) return [];
  const fresh = newMount(textOf(value["target"], "/data"));
  const name = value["name"];
  return [
    {
      ...fresh,
      mode: oneOf(value["mode"], MODES, "existing"),
      volume: textOf(value["volume"], ""),
      name: typeof name === "string" ? name : null,
      suffix: textOf(value["suffix"], fresh.suffix),
      sizeGiB: textOf(value["sizeGiB"], fresh.sizeGiB),
    },
  ];
};

const PROTOCOLS: ReadonlyArray<ProtocolChoice> = ["tcp", "udp", "both"];
const EXPOSURES: ReadonlyArray<Exposure> = ["private", "http", "public"];
const SOURCES: ReadonlyArray<Source> = ["recipe", "preset", "image", "build"];

const portFrom = (value: unknown): ReadonlyArray<PortDraft> =>
  isRecord(value)
    ? [
        {
          container: textOf(value["container"], ""),
          protocol: oneOf(value["protocol"], PROTOCOLS, EMPTY_PORT.protocol),
          exposure: oneOf(value["exposure"], EXPOSURES, EMPTY_PORT.exposure),
          host: textOf(value["host"], ""),
        },
      ]
    : [];

const variableFrom = (value: unknown): ReadonlyArray<VariableRow> =>
  isRecord(value)
    ? [
        {
          key: textOf(value["key"], ""),
          value: textOf(value["value"], ""),
          secret: flagOf(value["secret"], false),
        },
      ]
    : [];

const textsFrom = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string" ? [value] : [];

const capabilityFrom = (value: unknown): ReadonlyArray<Capability> =>
  isCapability(value) ? [value] : [];

const listFrom = <T>(value: unknown, each: (item: unknown) => ReadonlyArray<T>) =>
  Array.isArray(value) ? value.flatMap(each) : [];

const valuesFrom = (value: unknown): Readonly<Record<string, string>> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).flatMap(([key, each]) =>
          typeof each === "string" ? [[key, each]] : [],
        ),
      )
    : {};

type TextKey = {
  [K in keyof Draft]: Draft[K] extends string ? K : never;
}[keyof Draft];

const TEXT_KEYS = [
  "preset",
  "build",
  "name",
  "suggestedName",
  "image",
  "user",
  "entrypoint",
  "command",
  "workingDir",
  "tmpfs",
  "shmMiB",
  "recipe",
  "cores",
  "memoryGiB",
  "processes",
] as const satisfies ReadonlyArray<TextKey>;

export const draftFrom = (value: unknown): Draft => {
  if (!isRecord(value)) return EMPTY;
  const texts = Object.fromEntries(TEXT_KEYS.map((key) => [key, textOf(value[key], EMPTY[key])]));
  return {
    ...EMPTY,
    ...texts,
    source: oneOf(value["source"], SOURCES, EMPTY.source),
    console: flagOf(value["console"], EMPTY.console),
    capAdd: capabilitiesIn(listFrom(value["capAdd"], capabilityFrom)),
    customize: flagOf(value["customize"], EMPTY.customize),
    values: valuesFrom(value["values"]),
    recipeSecrets: listFrom(value["recipeSecrets"], textsFrom),
    mounts: listFrom(value["mounts"], mountFrom),
    ports: listFrom(value["ports"], portFrom),
    variables: listFrom(value["variables"], variableFrom),
    startsAfter: listFrom(value["startsAfter"], textsFrom),
    start: flagOf(value["start"], EMPTY.start),
  };
};

/** Strips secret variable values before writing the draft to sessionStorage. */
export const storedOf = (draft: Draft): Draft => ({
  ...draft,
  values: Object.fromEntries(
    Object.entries(draft.values).filter(([key]) => !draft.recipeSecrets.includes(key)),
  ),
  variables: draft.variables.map((row) => (row.secret ? { ...row, value: "" } : row)),
});

const newServerFamily: DraftFamily<Draft> = {
  family: "new_server",
  parse: (stored) => storedOf(draftFrom(stored)),
  stored: storedOf,
  keeps: isModified,
};

export const newServerDrafts = sessionDrafts(newServerFamily);

export const draftFromBuild = (build: Pick<Schemas["Build"], "id" | "projectId" | "repository">) =>
  newServerDrafts.write(build.projectId, withBuild(EMPTY, build));

/** Truncates to at most max UTF-16 code units without splitting a surrogate pair. */
const cut = (text: string, max: number) => {
  let kept = "";
  for (const point of text) {
    if (kept.length + point.length > max) break;
    kept += point;
  }
  return kept;
};

export const firstVolumeName = (
  unitName: string,
  taken: ReadonlyArray<string>,
  suffix = "data",
): string => {
  const base = unitName.trim();
  if (base === "") return "";
  const used = new Set(taken);
  for (let index = 1; ; index += 1) {
    const ending = index === 1 ? `_${suffix}` : `_${suffix}${index}`;
    const name = `${cut(base, NAME_MAX - ending.length).trimEnd()}${ending}`;
    if (!used.has(name)) return name;
  }
};

export const newVolumeNames = (
  mounts: ReadonlyArray<MountDraft>,
  unitName: string,
): ReadonlyArray<string> => {
  const taken = mounts.flatMap((mount) =>
    mount.mode === "create" && mount.name !== null ? [mount.name.trim()] : [],
  );
  return mounts.map((mount) => {
    if (mount.mode === "existing") return "";
    if (mount.name !== null) return mount.name.trim();
    const name = firstVolumeName(unitName, taken, mount.suffix);
    taken.push(name);
    return name;
  });
};
