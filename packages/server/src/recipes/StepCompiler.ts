import { FileMode, type Ids } from "@alloco/contract";
import {
  type Phase,
  type Recipe,
  type RecipeTmpfs,
  type Step,
  stepsOf,
  valueIssues,
  variableOf,
} from "@alloco/contract/recipe-format";
import type {
  EnvValue,
  IsolatedNetworkAttachment,
  Mount,
  TmpfsMount,
} from "@alloco/runtime/engine/EngineTypes.ts";
import type { WorkerLimits, WorkerRequest } from "@alloco/runtime/worker/WorkerSpecs.ts";
import { SCRATCH } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import githubRelease from "#shell/github-release.sh" with { type: "text" };
import steamcmd from "#shell/steamcmd.sh" with { type: "text" };

class RecipeUnusable extends Schema.TaggedError<RecipeUnusable>()("RecipeUnusable", {
  message: Schema.String,
}) {}

interface StepInputs {
  /** Digest-pinned image references for `installer` and `runtime` steps. */
  readonly images: { readonly installer: string; readonly runtime: string };
  /** The server's volumes, which hold the recipe's at their targets. */
  readonly volumes: ReadonlyArray<{
    readonly volumeId: Ids.VolumeId;
    readonly engineVolume: string;
    readonly target: string;
    readonly readOnly: boolean;
  }>;
  readonly values: Readonly<Record<string, EnvValue>>;
  readonly network: Extract<IsolatedNetworkAttachment, { readonly mode: "bridge" }>;
  readonly limits: WorkerLimits;
  readonly unit: Ids.UnitId;
}

const MiB = 1024 * 1024;
const STEAMCMD_URL = "https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz";

// Only expand the listen address. Never interpolate user variables or secrets into arguments.
const BIND_ADDRESS = "{{ALLOCO_BIND_ADDRESS}}";

export const withBindAddress = (args: ReadonlyArray<string>, ipv6: boolean) =>
  Arr.map(args, Str.replaceAll(BIND_ADDRESS, ipv6 ? "::" : "0.0.0.0"));

export const tmpfsOf = (entries: ReadonlyArray<RecipeTmpfs>): ReadonlyArray<TmpfsMount> =>
  Arr.map(entries, (entry) => {
    const mode = FileMode.parseTmpfsOctal(entry.mode);
    return {
      path: entry.path,
      sizeBytes: entry.sizeMiB * MiB,
      ...(mode === undefined ? {} : { mode }),
    };
  });

interface Body {
  readonly kind: string;
  readonly image: keyof StepInputs["images"];
  readonly script: string;
  readonly env: Readonly<Record<string, EnvValue>>;
}

const flag = (value: boolean) => (value ? "1" : "0");

const bodyOf = (step: Step, values: StepInputs["values"]): Body => {
  if ("shell" in step) return { kind: "shell", ...step.shell, env: {} };
  if ("steamcmd" in step) {
    const { appId, installDir, beta, validate, login } = step.steamcmd;
    const user = login && values[login.username];
    const password = login && values[login.password];
    return {
      kind: "steamcmd",
      image: "installer",
      script: steamcmd,
      env: {
        ALLOCO_STEAMCMD_URL: STEAMCMD_URL,
        ALLOCO_STEAM_APP: String(appId),
        ALLOCO_STEAM_DIR: installDir,
        ALLOCO_STEAM_BETA: beta ?? "",
        ALLOCO_STEAM_VALIDATE: flag(validate),
        ...(user === undefined ? {} : { ALLOCO_STEAM_USER: user }),
        ...(password === undefined ? {} : { ALLOCO_STEAM_PASSWORD: password }),
      },
    };
  }
  const { repo, tag, assetPattern, dest, extract } = step.github_release;
  return {
    kind: "github_release",
    image: "installer",
    script: githubRelease,
    env: {
      ALLOCO_GH_REPO: repo,
      ALLOCO_GH_TAG: tag ?? "",
      ALLOCO_GH_ASSET: assetPattern,
      ALLOCO_GH_DEST: dest,
      ALLOCO_GH_EXTRACT: flag(extract),
    },
  };
};

/** The worker that runs step `index` of `phase`. */
export const compile = (recipe: Recipe, phase: Phase, index: number, inputs: StepInputs) => {
  const unusable = (message: string) => Result.fail(RecipeUnusable.make({ message }));
  const step = stepsOf(recipe, phase)[index];
  if (step === undefined) return unusable(`${phase} has no step ${index} in this revision`);
  const mounts: Array<Mount> = [];
  for (const { name, target } of recipe.volumes) {
    const volume = inputs.volumes.find((each) => each.target === target);
    if (volume === undefined) return unusable(`recipe volume ${name} is not mounted`);
    const { engineVolume, volumeId, readOnly } = volume;
    mounts.push({ type: "volume", name: engineVolume, volumeId, target, readOnly });
  }
  const { kind, image, script, env } = bodyOf(step, inputs.values);
  const workingDir = recipe.volumes[0]?.target;
  // In the first volume, so what a tool caches counts against its quota.
  const scratch = `${workingDir ?? ""}/${SCRATCH}`;
  const request: Omit<WorkerRequest, "operationId" | "stepIdx" | "lender"> = {
    kind: "install-step",
    image: inputs.images[image],
    entrypoint: ["/bin/sh", "-eu", "-c"],
    command: [`mkdir -p "$ALLOCO_SCRATCH/home" "$ALLOCO_SCRATCH/tmp"\n${script}`],
    env: {
      ...inputs.values,
      ...env,
      ALLOCO_SCRATCH: scratch,
      HOME: `${scratch}/home`,
      TMPDIR: `${scratch}/tmp`,
    },
    workingDir,
    user: recipe.runtime.user,
    // What a step writes stays readable by the servers that share the volume.
    groupAdd: Arr.dedupe(
      Arr.flatMap(recipe.volumes, ({ shareGroup }) =>
        shareGroup === undefined ? [] : [shareGroup.gid],
      ),
    ),
    mounts,
    network: inputs.network,
    limits: inputs.limits,
    deadlineMs: step.timeoutMs,
    unit: inputs.unit,
  };
  const label =
    step.name === undefined
      ? `Step ${index + 1} (${phase}, ${kind})`
      : `"${step.name}" (${phase} step ${index + 1})`;
  return Result.succeed({ label, request });
};

/** The values of `recipe`'s variables. A given secret stays one where the recipe calls it plain. */
export const resolveValues = (recipe: Recipe, given: Readonly<Record<string, EnvValue>>) => {
  const plain = Record.map(given, (value) =>
    typeof value === "string" ? value : Redacted.value(value.secret),
  );
  const unknown = Arr.filter(Record.keys(given), (name) => variableOf(recipe, name) === undefined);
  const missing = Arr.filter(
    Record.toEntries(recipe.variables),
    ([name, variable]) => variable.required && !Record.has(given, name),
  );
  const issues = [
    ...Arr.map(unknown, (name) => `${name} is not a variable of ${recipe.slug}`),
    ...Arr.map(missing, ([name]) => `${name} is required`),
    ...valueIssues(recipe, plain),
  ];
  if (issues.length > 0) {
    const message = `invalid install values: ${Arr.join(issues, "; ")}`;
    return Result.fail(RecipeUnusable.make({ message }));
  }
  return Result.succeed(
    Record.map(recipe.variables, (variable, name): EnvValue => {
      const value = (Record.has(given, name) ? given[name] : variable.default) ?? "";
      return variable.secret && typeof value === "string"
        ? { secret: Redacted.make(value), version: "unset" }
        : value;
    }),
  );
};
