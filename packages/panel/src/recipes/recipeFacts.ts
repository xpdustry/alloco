import { Bytes, type Catalog, RecipeFormat, RecipeVariables } from "@alloco/contract";
import { Yaml } from "effect/encoding";
import * as Result from "effect/Result";

import { cores, plural } from "../ui/format.ts";

type ParsedRecipe = RecipeFormat.Recipe;

const parseRecipeYaml = (yaml: string): Result.Result<ParsedRecipe, ReadonlyArray<string>> =>
  Yaml.parse(yaml).pipe(
    Result.mapError(({ message }) => [message]),
    Result.flatMap((raw) =>
      Result.mapError(RecipeFormat.validate(RecipeFormat.withoutRetired(raw)), (issues) =>
        issues.map(RecipeFormat.issueText),
      ),
    ),
  );

export type PortExposure = "private" | "http" | "public";

export interface RecipeVariable extends RecipeVariables.Typed {
  readonly key: string;
  readonly description: string;
  readonly defaultValue: string | null;
  readonly secret: boolean;
  readonly generated: boolean;
}

export interface RecipePort {
  readonly name: string;
  readonly containerPort: number;
  readonly protocol: Catalog.Protocol;
  readonly exposure: PortExposure;
}

export interface RecipeStep {
  readonly source: string;
}

export interface RecipeFacts {
  readonly kind: Catalog.UnitKind;
  readonly icon: string | null;
  readonly description: string;
  readonly notes: ReadonlyArray<string>;
  readonly version: string | null;
  readonly image: string;
  readonly console: boolean;
  readonly owner: { readonly uid: number; readonly gid: number };
  readonly variables: ReadonlyArray<RecipeVariable>;
  readonly volumes: ReadonlyArray<{
    readonly name: string;
    readonly target: string;
    readonly sizeGiB: number;
  }>;
  readonly ports: ReadonlyArray<RecipePort>;
  readonly limits: Catalog.UnitLimits;
  readonly steps: Readonly<Record<RecipeFormat.Phase, ReadonlyArray<RecipeStep>>>;
  readonly wiped: ReadonlyArray<string>;
}

const DEFAULT_VOLUME_GIB = 10;
const MAX_PROCESSES = 4096;

const exposureOf = (recipe: ParsedRecipe, port: ParsedRecipe["ports"][number]): PortExposure => {
  if (port.exposure !== undefined) return port.exposure;
  if (port.http) return "http";
  if (recipe.kind === "app") return "private";
  const besideHttp = recipe.ports.some(
    (other) =>
      other.containerPort === port.containerPort && (other.http || other.exposure === "http"),
  );
  return port.protocol === "udp" && besideHttp ? "private" : "public";
};

const stepOf = (step: RecipeFormat.Step): RecipeStep => {
  if ("shell" in step) return { source: "Shell script" };
  if ("steamcmd" in step) return { source: `SteamCMD ${step.steamcmd.appId}` };
  return { source: `${step.github_release.repo}@${step.github_release.tag ?? "latest"}` };
};

const recipeFactsOf = (recipe: ParsedRecipe): RecipeFacts => ({
  kind: recipe.kind,
  icon: recipe.icon ?? null,
  description: recipe.description?.trim() ?? "",
  notes: (recipe.notes ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== ""),
  version: recipe.version ?? null,
  image: recipe.runtime.image,
  console: recipe.runtime.console,
  owner: recipe.runtime.user,
  variables: Object.entries(recipe.variables).map(([key, variable]) => ({
    key,
    description: variable.description ?? "",
    defaultValue: variable.default ?? null,
    required: variable.required,
    secret: variable.secret,
    generated: variable.generate !== undefined,
    type: variable.type,
    min: variable.min,
    max: variable.max,
    options: variable.options,
  })),
  volumes: recipe.volumes.map(({ name, target, sizeGiB }) => ({
    name,
    target,
    sizeGiB: sizeGiB ?? DEFAULT_VOLUME_GIB,
  })),
  ports: recipe.ports.map((port) => ({
    name: port.name,
    containerPort: port.containerPort,
    protocol: port.protocol,
    exposure: exposureOf(recipe, port),
  })),
  limits: { ...recipe.limits, pidsLimit: Math.min(recipe.limits.pidsLimit, MAX_PROCESSES) },
  steps: {
    install: RecipeFormat.stepsOf(recipe, "install").map(stepOf),
    update: RecipeFormat.stepsOf(recipe, "update").map(stepOf),
    reinstall: RecipeFormat.stepsOf(recipe, "reinstall").map(stepOf),
  },
  wiped: recipe.wipe.flatMap(({ volume, path }) => {
    const mount = recipe.volumes.find(({ name }) => name === volume);
    if (mount === undefined) return [];
    return [mount.target === "/" ? `/${path}` : `${mount.target}/${path}`];
  }),
});

const known = new WeakMap<Catalog.RecipeRevision, RecipeFacts | null>();

export const revisionFacts = (revision: Catalog.RecipeRevision): RecipeFacts | null => {
  const cached = known.get(revision);
  if (cached !== undefined) return cached;
  const facts = Result.match(parseRecipeYaml(revision.yaml), {
    onSuccess: recipeFactsOf,
    onFailure: () => null,
  });
  known.set(revision, facts);
  return facts;
};

export const variableCheckLabel = ({ key, description }: RecipeVariable) =>
  description === "" ? key : description;

export const recipeValueProblem = (variable: RecipeVariable, value: string): string | null => {
  if (value === "" && variable.required) {
    return variable.type === "boolean"
      ? `Tick “${variableCheckLabel(variable)}” to continue.`
      : `Enter a value for ${variable.key}.`;
  }
  const problem = RecipeVariables.valueProblem(variable.key, variable, value);
  return problem === undefined ? null : `${problem}.`;
};

export const recipeResources = (facts: RecipeFacts) => ({
  cpu: cores(facts.limits.cpuMillis / 1000),
  memory: Bytes.format(facts.limits.memoryMiB * Bytes.MiB),
  processes: plural(facts.limits.pidsLimit, "process", "processes"),
  disk: Bytes.format(facts.volumes.reduce((sum, { sizeGiB }) => sum + sizeGiB, 0) * Bytes.GiB),
});
