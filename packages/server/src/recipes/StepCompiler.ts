import { FileMode, type Ids } from "@alloco/contract";
import {
  type Phase,
  type Recipe,
  type RecipeTmpfs,
  type StepKind,
  type Step,
  type StepImage,
  stepsOf,
  valueIssues,
  variableOf,
} from "@alloco/contract/recipe-format";
import type {
  ContainerCreateSpec,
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
import * as Str from "effect/String";

import { RecipeValuesInvalid } from "./format/RecipeFormatErrors.ts";

export type StepRequest = Omit<WorkerRequest, "operationId" | "stepIdx" | "lender">;

export interface CompiledStep {
  readonly phase: Phase | "prepare";
  readonly index: number;
  readonly label: string;
  readonly request: StepRequest;
}

export interface MountedVolume {
  readonly name: string;
  readonly engineVolume: string;
  readonly volumeId?: Ids.VolumeId;
  readonly readOnly?: boolean | undefined;
}

export interface StepInputs {
  /** Digest-pinned image references for `installer` and `runtime` steps. */
  readonly images: { readonly installer: string; readonly runtime: string };
  readonly volumes: ReadonlyArray<MountedVolume>;
  readonly values: Readonly<Record<string, EnvValue>>;
  readonly network: Extract<IsolatedNetworkAttachment, { readonly mode: "bridge" }>;
  /** Resource limits lent from the server; defaults to the recipe's own limits. */
  readonly limits?: WorkerLimits | undefined;
  readonly unit?: Ids.UnitId | undefined;
}

const MiB = 1024 * 1024;
const SHELL = ["/bin/sh", "-eu", "-c"] as const;
const STEAMCMD_URL = "https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz";

export const limitsOf = (recipe: Recipe): WorkerLimits => ({
  cpuMillis: recipe.limits.cpuMillis,
  memoryBytes: recipe.limits.memoryMiB * MiB,
  pidsLimit: recipe.limits.pidsLimit,
});

// Scratch space lives inside the first volume so tool caches count against its quota.
const scratchOf = (recipe: Recipe) => `${recipe.volumes[0]?.target ?? ""}/${SCRATCH}`;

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

const PRELUDE = 'mkdir -p "$ALLOCO_SCRATCH/home" "$ALLOCO_SCRATCH/tmp"\n';

const STEAMCMD_SCRIPT = `steamcmd_dir="$ALLOCO_SCRATCH/steamcmd"
if [ ! -x "$steamcmd_dir/steamcmd.sh" ]; then
  mkdir -p "$steamcmd_dir"
  curl -fsSL "$ALLOCO_STEAMCMD_URL" | tar -xz -C "$steamcmd_dir"
fi
set -- +force_install_dir "$ALLOCO_STEAM_DIR"
if [ -n "\${ALLOCO_STEAM_USER:-}" ]; then
  set -- "$@" +login "$ALLOCO_STEAM_USER" "$ALLOCO_STEAM_PASSWORD"
else
  set -- "$@" +login anonymous
fi
set -- "$@" +app_update "$ALLOCO_STEAM_APP"
if [ -n "\${ALLOCO_STEAM_BETA:-}" ]; then set -- "$@" -beta "$ALLOCO_STEAM_BETA"; fi
if [ "$ALLOCO_STEAM_VALIDATE" = "1" ]; then set -- "$@" validate; fi
mkdir -p "$ALLOCO_STEAM_DIR"
# SteamCMD from its tarball updates itself first and may exit before the app's turn, and a first
# app_update may fail for "Missing configuration": both exit 8, and a run again gets past them. A
# refused sign-in exits otherwise and is not tried again.
tries=1
while :; do
  code=0
  "$steamcmd_dir/steamcmd.sh" "$@" +quit || code=$?
  if [ "$code" -ne 8 ] || [ "$tries" -ge 3 ]; then exit "$code"; fi
  tries=$((tries + 1))
  echo "SteamCMD exited 8; trying again ($tries of 3)" >&2
done
`;

const GITHUB_RELEASE_SCRIPT = `if [ -n "$ALLOCO_GH_TAG" ]; then release="tags/$ALLOCO_GH_TAG"; else release=latest; fi
url=$(curl -fsSL -H "Accept: application/vnd.github+json" \\
  "https://api.github.com/repos/$ALLOCO_GH_REPO/releases/$release" |
  jq -r --arg pattern "$ALLOCO_GH_ASSET" \\
    '[.assets[] | select(.name | test($pattern))][0].browser_download_url // empty')
if [ -z "$url" ]; then
  echo "no asset of $ALLOCO_GH_REPO $release matches $ALLOCO_GH_ASSET" >&2
  exit 1
fi
download="$ALLOCO_SCRATCH/tmp/release.download"
curl -fsSL -o "$download" "$url"
if [ "$ALLOCO_GH_EXTRACT" = "1" ]; then
  mkdir -p "$ALLOCO_GH_DEST"
  case "$(file -b --mime-type "$download")" in
    application/zip) unzip -o -q "$download" -d "$ALLOCO_GH_DEST" ;;
    *) tar -xf "$download" -C "$ALLOCO_GH_DEST" ;;
  esac
  rm -f "$download"
else
  mkdir -p "$(dirname "$ALLOCO_GH_DEST")"
  mv -f "$download" "$ALLOCO_GH_DEST"
fi
`;

interface Body {
  readonly kind: StepKind;
  readonly image: StepImage;
  readonly script: string;
  readonly env: Readonly<Record<string, EnvValue>>;
}

const flag = (value: boolean) => (value ? "1" : "0");

const bodyOf = (step: Step, values: StepInputs["values"]): Body => {
  if ("shell" in step) {
    return { kind: "shell", image: step.shell.image, script: step.shell.script, env: {} };
  }
  if ("steamcmd" in step) {
    const steam = step.steamcmd;
    const login = steam.login;
    const user = login === undefined ? undefined : values[login.username];
    const password = login === undefined ? undefined : values[login.password];
    return {
      kind: "steamcmd",
      image: "installer",
      script: STEAMCMD_SCRIPT,
      env: {
        ALLOCO_STEAMCMD_URL: STEAMCMD_URL,
        ALLOCO_STEAM_APP: String(steam.appId),
        ALLOCO_STEAM_DIR: steam.installDir,
        ALLOCO_STEAM_BETA: steam.beta ?? "",
        ALLOCO_STEAM_VALIDATE: flag(steam.validate),
        ...(user === undefined ? {} : { ALLOCO_STEAM_USER: user }),
        ...(password === undefined ? {} : { ALLOCO_STEAM_PASSWORD: password }),
      },
    };
  }
  const release = step.github_release;
  return {
    kind: "github_release",
    image: "installer",
    script: GITHUB_RELEASE_SCRIPT,
    env: {
      ALLOCO_GH_REPO: release.repo,
      ALLOCO_GH_TAG: release.tag ?? "",
      ALLOCO_GH_ASSET: release.assetPattern,
      ALLOCO_GH_DEST: release.dest,
      ALLOCO_GH_EXTRACT: flag(release.extract),
    },
  };
};

const mountsOf = (
  recipe: Recipe,
  volumes: ReadonlyArray<MountedVolume>,
): Result.Result<ReadonlyArray<Mount>, RecipeValuesInvalid> => {
  const missing = Arr.filter(
    recipe.volumes,
    (volume) => !Arr.some(volumes, (mounted) => mounted.name === volume.name),
  );
  if (missing.length > 0) {
    return Result.fail(
      RecipeValuesInvalid.make({
        issues: Arr.map(missing, (volume) => `volume ${volume.name} has no engine volume`),
      }),
    );
  }
  return Result.succeed(
    Arr.filterMap(recipe.volumes, (volume) => {
      const mounted = Arr.findFirst(volumes, (candidate) => candidate.name === volume.name);
      return mounted._tag === "Some"
        ? Result.succeed({
            type: "volume",
            name: mounted.value.engineVolume,
            ...(mounted.value.volumeId === undefined ? {} : { volumeId: mounted.value.volumeId }),
            target: volume.target,
            ...(mounted.value.readOnly === true ? { readOnly: true } : {}),
          })
        : Result.failVoid;
    }),
  );
};

// Attach share-group GIDs so install steps can write files readable by sibling recipes.
const groupsOf = (recipe: Recipe): ReadonlyArray<number> =>
  Arr.dedupe(
    Arr.filterMap(recipe.volumes, (volume) =>
      volume.shareGroup === undefined ? Result.failVoid : Result.succeed(volume.shareGroup.gid),
    ),
  );

const labelOf = (phase: Phase, index: number, step: Step, kind: string) =>
  step.name === undefined
    ? `Step ${index + 1} (${phase}, ${kind})`
    : `"${step.name}" (${phase} step ${index + 1})`;

export const compile = (
  recipe: Recipe,
  phase: Phase,
  inputs: StepInputs,
): Result.Result<ReadonlyArray<CompiledStep>, RecipeValuesInvalid> =>
  Result.map(mountsOf(recipe, inputs.volumes), (mounts) => {
    const scratch = scratchOf(recipe);
    const groups = groupsOf(recipe);
    return Arr.map(stepsOf(recipe, phase), (step, index): CompiledStep => {
      const body = bodyOf(step, inputs.values);
      const runtime = body.image === "runtime";
      const request: StepRequest = {
        kind: "install-step",
        image: runtime ? inputs.images.runtime : inputs.images.installer,
        entrypoint: SHELL,
        command: [PRELUDE + body.script],
        env: {
          ...inputs.values,
          ...body.env,
          ALLOCO_SCRATCH: scratch,
          HOME: `${scratch}/home`,
          TMPDIR: `${scratch}/tmp`,
        },
        workingDir: recipe.volumes[0]?.target,
        user: recipe.runtime.user,
        ...(groups.length === 0 ? {} : { groupAdd: groups }),
        mounts,
        network: inputs.network,
        limits: inputs.limits ?? limitsOf(recipe),
        deadlineMs: step.timeoutMs,
        unit: inputs.unit,
      };
      return { phase, index, label: labelOf(phase, index, step, body.kind), request };
    });
  });

/** Compiles root-only, offline `CAP_CHOWN` steps that hand each volume to the recipe's UID/GID before install steps run. */
export const handOverSteps = (
  recipe: Recipe,
  volumes: ReadonlyArray<MountedVolume>,
  image: string,
): Result.Result<ReadonlyArray<CompiledStep>, RecipeValuesInvalid> =>
  Result.map(mountsOf(recipe, volumes), (mounts) =>
    Arr.map(Arr.zip(recipe.volumes, mounts), ([volume, mount], index): CompiledStep => {
      const gid = volume.shareGroup?.gid ?? recipe.runtime.user.gid;
      return {
        phase: "prepare",
        index,
        label: `prepare[${index}] hand-over ${volume.name}`,
        request: {
          kind: "hand-over",
          image,
          command: ["chown", "-R", "-h", `${recipe.runtime.user.uid}:${gid}`, "/v"],
          mounts: [{ ...mount, target: "/v" }],
        },
      };
    }),
  );

export interface RuntimeInputs {
  readonly name: string;
  readonly image: string;
  readonly volumes: ReadonlyArray<MountedVolume>;
  readonly values: Readonly<Record<string, EnvValue>>;
  readonly network: IsolatedNetworkAttachment;
  readonly labels?: ContainerCreateSpec["labels"];
  readonly ports?: ContainerCreateSpec["ports"];
}

export const runtimeSpec = (
  recipe: Recipe,
  inputs: RuntimeInputs,
): Result.Result<ContainerCreateSpec<"server">, RecipeValuesInvalid> =>
  Result.map(mountsOf(recipe, inputs.volumes), (mounts) => {
    const groups = groupsOf(recipe);
    const limits = limitsOf(recipe);
    return {
      name: inputs.name,
      kind: "server",
      image: inputs.image,
      user: recipe.runtime.user,
      ...(groups.length === 0 ? {} : { groupAdd: groups }),
      // Whether a recipe test's network has IPv6 depends on the host: the server can count on IPv4.
      ...(recipe.runtime.entrypoint === undefined
        ? {}
        : { entrypoint: withBindAddress(recipe.runtime.entrypoint, false) }),
      ...(recipe.runtime.cmd === undefined
        ? {}
        : { cmd: withBindAddress(recipe.runtime.cmd, false) }),
      ...(recipe.runtime.workingDir === undefined ? {} : { workingDir: recipe.runtime.workingDir }),
      ...(recipe.runtime.stopSignal === undefined ? {} : { stopSignal: recipe.runtime.stopSignal }),
      env: { ...inputs.values, ...recipe.runtime.env },
      resources: limits,
      ...(recipe.tmpfs.length === 0 ? {} : { tmpfs: tmpfsOf(recipe.tmpfs) }),
      mounts,
      network: inputs.network,
      console: recipe.runtime.console,
      ...(inputs.labels === undefined ? {} : { labels: inputs.labels }),
      ...(inputs.ports === undefined ? {} : { ports: inputs.ports }),
    };
  });

export const resolveValues = (
  recipe: Recipe,
  given: Readonly<Record<string, string>>,
  secretVersion: string,
): Result.Result<Readonly<Record<string, EnvValue>>, RecipeValuesInvalid> => {
  const unknown = Arr.filter(Record.keys(given), (name) => variableOf(recipe, name) === undefined);
  const missing = Arr.filter(
    Record.toEntries(recipe.variables),
    ([name, variable]) => variable.required && !Record.has(given, name),
  );
  const issues = [
    ...Arr.map(unknown, (name) => `${name} is not a variable of ${recipe.slug}`),
    ...Arr.map(missing, ([name]) => `${name} is required`),
    ...valueIssues(recipe, given),
  ];
  if (issues.length > 0) return Result.fail(RecipeValuesInvalid.make({ issues }));
  return Result.succeed(
    Record.map(recipe.variables, (variable, name): EnvValue => {
      const value = (Record.has(given, name) ? given[name] : variable.default) ?? "";
      return variable.secret ? { secret: Redacted.make(value), version: secretVersion } : value;
    }),
  );
};
