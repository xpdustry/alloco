import { Catalog, Ownership, Runtime } from "@alloco/contract";
import { RecipeVariables } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

const Slug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u, {
    message: "must be lowercase letters, digits and dashes, starting with a letter or digit",
  }),
);

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));

const AbsolutePath = Schema.String.check(
  Schema.isPattern(/^\/(?:(?!\.\.?(?:\/|$))[^/\0]+(?:\/(?!\.\.?(?:\/|$))[^/\0]+)*)?$/u, {
    message: "must be an absolute, normalized path",
  }),
  Schema.isMaxLength(4096),
);

export const RelativePath = Schema.String.check(
  Schema.isPattern(/^(?!\.\.?(?:\/|$))[^/\0]+(?:\/(?!\.\.?(?:\/|$))[^/\0]+)*$/u, {
    message: "must be a relative path inside the volume, without `.` or `..`",
  }),
  Schema.isMaxLength(4096),
);

const EnvName = Schema.String.check(
  Schema.isPattern(/^[A-Z_][A-Z0-9_]{0,63}$/u, {
    message: "must be an environment variable name (A-Z, 0-9, _)",
  }),
);

const NonRootId = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }, { message: "must not be root (0)" }),
);

/** Literal substring matched against console output lines. */
const DoneLine = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));

const Timeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 * 60 * 60 * 1000 }));

const RuntimeSpec = Schema.Struct({
  image: Text,
  user: Schema.Struct({
    uid: NonRootId.pipe(Schema.refine(Ownership.isContainerUid)),
    gid: NonRootId.pipe(Schema.refine(Ownership.isContainerGid)),
  }),
  cmd: Schema.Array(Schema.String).check(Schema.isMinLength(1, { message: "must not be empty" })),
  workingDir: AbsolutePath,
  entrypoint: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  console: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  stopGraceSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  ),
});

const DEFAULT_LIMITS = { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 } as const;

const Limits = Schema.Struct({
  cpuMillis: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 1_024_000 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.cpuMillis)),
  ),
  memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 4_194_304 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.memoryMiB)),
  ),
  pidsLimit: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 65_536 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.pidsLimit)),
  ),
});

const Port = Schema.Struct({
  name: Slug,
  containerPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  protocol: Schema.Literals(["tcp", "udp"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("tcp")),
  ),
});

const Volume = Schema.Struct({
  name: Slug,
  target: AbsolutePath,
  shareGroup: Schema.optionalKey(Catalog.ShareGroup),
  /** Advisory default size offered when creating a server; not enforced. */
  sizeGiB: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }))),
});
export type Volume = typeof Volume.Type;

const RecipeTmpfs = Schema.Struct({
  path: Catalog.TmpfsPath,
  sizeMiB: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(64)),
  ),
  mode: Catalog.TmpfsModeOctal.pipe(Schema.withDecodingDefaultKey(Effect.succeed("1777"))),
});
export type RecipeTmpfs = typeof RecipeTmpfs.Type;

const UniqueTmpfs = Schema.Array(RecipeTmpfs)
  .check(
    Schema.isMaxLength(16),
    Schema.makeFilter((entries) => {
      const seen = new Set<string>();
      for (const [index, entry] of entries.entries()) {
        if (seen.has(entry.path)) {
          return { path: [index, "path"], issue: `tmpfs path ${entry.path} is listed twice` };
        }
        seen.add(entry.path);
      }
      return undefined;
    }),
  )
  .pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

const SafeInt = Schema.Int.check(
  Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
);

const when = (condition: boolean, issue: string): ReadonlyArray<string> =>
  condition ? [issue] : [];

const duplicates = (values: ReadonlyArray<string>) =>
  Arr.dedupe(Arr.filter(values, (value, index) => values.indexOf(value) !== index));

const typeIssues = (variable: {
  readonly type: RecipeVariables.Type;
  readonly default?: string;
  readonly secret: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly options?: ReadonlyArray<string>;
}): ReadonlyArray<string> => {
  const { type, min, max, options } = variable;
  const integer = type === "integer";
  const choice = type === "choice";
  const defaultProblem =
    variable.default === undefined || (choice && options === undefined)
      ? undefined
      : RecipeVariables.valueProblem("default", { ...variable, required: false }, variable.default);
  return [
    ...when(
      !integer && (min !== undefined || max !== undefined),
      `min and max are for integer variables, not ${type}`,
    ),
    ...when(min !== undefined && max !== undefined && min > max, `min ${min} is above max ${max}`),
    ...when(!choice && options !== undefined, `options are for choice variables, not ${type}`),
    ...when(choice && options === undefined, "a choice variable lists its options"),
    ...when(options?.includes("") === true, "an option cannot be empty"),
    ...Arr.map(duplicates(options ?? []), (option) => `option ${option} is listed twice`),
    ...when(variable.secret && type !== "string", `only string variables can be secret`),
    ...when(
      type !== "string" && variable.default === "",
      "default cannot be empty for a typed variable; leave it out instead",
    ),
    ...(defaultProblem === undefined ? [] : [defaultProblem]),
  ];
};

const Variable = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  type: Schema.Literals(RecipeVariables.TYPES).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("string")),
  ),
  /** Stored in variable-value syntax (`$${{` for a literal `${{`). */
  default: Schema.optionalKey(Catalog.VariableValue),
  required: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  secret: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Inclusive bounds of an `integer` variable. */
  min: Schema.optionalKey(SafeInt),
  max: Schema.optionalKey(SafeInt),
  /** The values a `choice` variable accepts, in variable-value syntax like `default`. */
  options: Schema.optionalKey(
    Schema.Array(Catalog.VariableValue).check(
      Schema.isMinLength(1, { message: "must list at least one option" }),
      Schema.isMaxLength(256),
    ),
  ),
}).check(Schema.makeFilter(typeIssues));

const KeyPatch = Schema.Struct({
  target: AbsolutePath,
  format: Runtime.PatchFormat,
  entries: Schema.Array(Schema.Struct({ key: Text, value: Runtime.PatchScalar })).check(
    Schema.isMaxLength(256),
  ),
});

const ManagedFile = Schema.Struct({
  target: AbsolutePath,
  content: Schema.String,
  executable: Schema.optionalKey(Schema.Boolean),
  templated: Schema.optionalKey(Schema.Boolean),
});

const StepCommon = {
  name: Schema.optionalKey(Text),
  timeoutMs: Schema.optionalKey(Timeout),
};

const StepImage = Schema.Literals(["installer", "runtime"]);
export type StepImage = typeof StepImage.Type;

const ShellStep = Schema.Struct({
  ...StepCommon,
  shell: Schema.Struct({
    image: StepImage.pipe(Schema.withDecodingDefaultKey(Effect.succeed("installer"))),
    script: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)),
  }),
});

const SteamCmd = Schema.Struct({
  appId: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  beta: Schema.optionalKey(Text),
  validate: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  installDir: AbsolutePath,
  /** Variable names for Steam credentials; uses anonymous login when omitted. */
  login: Schema.optionalKey(Schema.Struct({ username: EnvName, password: EnvName })),
});
export type SteamCmd = typeof SteamCmd.Type;

const SteamCmdStep = Schema.Struct({ ...StepCommon, steamcmd: SteamCmd });

const GithubRelease = Schema.Struct({
  repo: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u, { message: "must be owner/name" }),
  ),
  /** Release tag; uses the latest release when omitted. */
  tag: Schema.optionalKey(Text),
  /** jq regex matched against release asset filenames; selects the first match. */
  assetPattern: Text.check(Schema.isMaxLength(256)),
  dest: AbsolutePath,
  extract: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});
export type GithubRelease = typeof GithubRelease.Type;

const GithubReleaseStep = Schema.Struct({ ...StepCommon, github_release: GithubRelease });

export const STEP_KINDS = ["shell", "steamcmd", "github_release"] as const;

const Step = Schema.Union([ShellStep, SteamCmdStep, GithubReleaseStep]);
export type Step = typeof Step.Type;

const Steps = Schema.Array(Step).check(Schema.isMaxLength(64));

const Readiness = Schema.Struct({
  doneLine: Schema.optionalKey(DoneLine),
  timeoutMs: Timeout.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5 * 60 * 1000))),
});
export type Readiness = typeof Readiness.Type;

const Save = Schema.Struct({
  command: Text,
  doneLine: DoneLine,
  timeoutMs: Timeout.pipe(Schema.withDecodingDefaultKey(Effect.succeed(60 * 1000))),
});

const Lifecycle = Schema.Struct({
  save: Schema.optionalKey(Save),
  /** Console commands sent in order before stopping the container. */
  stop: Schema.Array(Text).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  backup: Schema.Literals(["stop", "pause"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("stop")),
  ),
});
export type Lifecycle = typeof Lifecycle.Type;

const WipeEntry = Schema.Struct({ volume: Slug, path: RelativePath });
export type WipeEntry = typeof WipeEntry.Type;

export const Recipe = Schema.Struct({
  slug: Slug,
  name: Text.check(Schema.isMaxLength(64)),
  description: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Text),
  runtime: RuntimeSpec,
  limits: Limits.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  ports: Schema.Array(Port).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  volumes: Schema.Array(Volume).check(Schema.isMinLength(1, { message: "must declare a volume" })),
  tmpfs: UniqueTmpfs,
  variables: Schema.Record(EnvName, Variable).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  managedFiles: Schema.Array(ManagedFile).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  keyPatches: Schema.Array(KeyPatch).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  readiness: Readiness.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  lifecycle: Lifecycle.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  /** Paths removed on reinstall; all other volume contents remain. */
  wipe: Schema.Array(WipeEntry).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  install: Steps,
  /** Falls back to `install` steps when omitted. */
  update: Schema.optionalKey(Steps),
  reinstall: Schema.optionalKey(Steps),
});
export type Recipe = typeof Recipe.Type;

export type Phase = "install" | "update" | "reinstall";

export const stepsOf = (recipe: Recipe, phase: Phase): ReadonlyArray<Step> =>
  phase === "install" ? recipe.install : (recipe[phase] ?? recipe.install);

export const volumeOf = (
  volumes: ReadonlyArray<Volume>,
  path: string,
): { readonly volume: Volume; readonly relative: string } | undefined => {
  let best: { readonly volume: Volume; readonly relative: string } | undefined;
  for (const volume of volumes) {
    const inside = path === volume.target || Str.startsWith(`${volume.target}/`)(path);
    if (inside && (best === undefined || volume.target.length > best.volume.target.length)) {
      best = { volume, relative: path.slice(volume.target.length + 1) };
    }
  }
  return best;
};

/** Why given values do not fit their declared variables' types; undeclared names are not checked. */
export const valueIssues = (
  recipe: Recipe,
  given: Readonly<Record<string, string>>,
): ReadonlyArray<string> =>
  Arr.filterMap(Object.entries(given), ([name, value]) => {
    const declared = recipe.variables[name];
    const problem =
      declared === undefined ? undefined : RecipeVariables.valueProblem(name, declared, value);
    return problem === undefined ? Result.failVoid : Result.succeed(problem);
  });
