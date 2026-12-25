import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Str from "effect/String";

import * as Catalog from "./Catalog.ts";
import * as Ownership from "./Ownership.ts";
import * as RecipeVariables from "./RecipeVariables.ts";
import * as Runtime from "./Runtime.ts";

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
).annotate({ identifier: "RelativePath" });

const NAME_RULE =
  "must be a variable name: letters, digits and _, not starting with a digit, at most 128 long";

const VariableName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, { message: NAME_RULE }),
);

const NonRootId = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }, { message: "must not be root (0)" }),
);

const DoneLine = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));

const Timeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 * 60 * 60 * 1000 }));

export const KINDS = ["app", "game"] as const;

export const STOP_SIGNALS = [
  "SIGTERM",
  "SIGINT",
  "SIGQUIT",
  "SIGHUP",
  "SIGUSR1",
  "SIGUSR2",
] as const;

export const ARCHITECTURES = ["amd64", "arm64"] as const;
export type Architecture = (typeof ARCHITECTURES)[number];

const RuntimeSpec = Schema.Struct({
  image: Text.annotate({
    title: "Image",
    description: "The container image the server runs, such as postgres:18. Pin a major version.",
  }),
  user: Schema.Struct({
    uid: NonRootId.pipe(Schema.refine(Ownership.isContainerUid)),
    gid: NonRootId.pipe(Schema.refine(Ownership.isContainerGid)),
  }).annotate({
    title: "User",
    description: "Who the server and its install steps run as. Its volumes belong to this user.",
  }),
  cmd: Schema.optionalKey(
    Schema.Array(Schema.String)
      .check(Schema.isMinLength(1, { message: "must not be empty" }))
      .annotate({
        title: "Command",
        description:
          "Defaults to the image's command. Alloco replaces {{ALLOCO_BIND_ADDRESS}} with :: when IPv6 is available to the server and 0.0.0.0 otherwise.",
      }),
  ),
  workingDir: Schema.optionalKey(
    AbsolutePath.annotate({
      title: "Working directory",
      description: "Defaults to the image's working directory.",
    }),
  ),
  entrypoint: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      title: "Entrypoint",
      description:
        "Defaults to the image's entrypoint. Supports the same {{ALLOCO_BIND_ADDRESS}} placeholder as the command.",
    }),
  ),
  console: Schema.Boolean.annotate({
    title: "Console",
    description: "Keep standard input open so people can type commands.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  stopGraceSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })).annotate({
      title: "Stop grace",
      description: "Seconds to allow for a graceful shutdown. Defaults to 10.",
    }),
  ),
  stopSignal: Schema.optionalKey(
    Schema.Literals(STOP_SIGNALS).annotate({
      title: "Stop signal",
      description: "Shutdown signal. Defaults to the image's stop signal.",
    }),
  ),
  ipv4Only: Schema.optionalKey(
    Schema.Boolean.annotate({
      title: "IPv4 only",
      description:
        "For servers that listen on IPv4 only. On dual-stack networks, the node proxies IPv6 connections to the server over IPv4. The server sees the node's address for these clients. Allow the published IPv6 ports through the host firewall. Proxied connections close when Alloco restarts. IPv4 connections are unchanged.",
    }),
  ),
  env: Schema.optionalKey(
    Schema.Record(
      VariableName,
      Schema.String.check(
        Schema.isMaxLength(4096),
        Schema.makeFilter(
          (value: string) => !value.includes("\0") || "Cannot contain a NUL character.",
        ),
      ),
    ).annotate({
      title: "Environment",
      description:
        "At startup, the container receives ALLOCO_ORG, ALLOCO_PROJECT, ALLOCO_SERVER, ALLOCO_DOMAIN and ALLOCO_URL when available, and ALLOCO_PORT_<NAME> for each published recipe port. Variables override these defaults. Fixed environment values such as HOME override both. Use variables for settings people can change. Keep secrets out of the YAML because anyone allowed to use the recipe can read it.",
    }),
  ),
});

const DEFAULT_LIMITS = { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 } as const;

const Limits = Schema.Struct({
  cpuMillis: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 1_024_000 }))
    .annotate({
      title: "CPU",
      description: "Thousandths of a CPU core.",
      default: DEFAULT_LIMITS.cpuMillis,
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.cpuMillis))),
  memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 4_194_304 }))
    .annotate({ title: "Memory", description: "In MiB.", default: DEFAULT_LIMITS.memoryMiB })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.memoryMiB))),
  pidsLimit: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 65_536 }))
    .annotate({ title: "Processes", default: DEFAULT_LIMITS.pidsLimit })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.pidsLimit))),
});

const Port = Schema.Struct({
  name: Slug.annotate({ title: "Name" }),
  containerPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })).annotate({
    title: "Container port",
  }),
  protocol: Schema.Literals(["tcp", "udp"])
    .annotate({ title: "Protocol", default: "tcp" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("tcp"))),
  exposure: Schema.optionalKey(
    Schema.Literals(["private", "http", "public"]).annotate({
      title: "Default exposure",
      description:
        "New Server suggests a public port for games and keeps apps private unless set here. HTTP requires TCP. Pick the host port when creating the server.",
    }),
  ),
  http: Schema.Boolean.annotate({
    title: "HTTP",
    description: "Legacy HTTP routing flag. Use exposure: http for new recipes.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

const Volume = Schema.Struct({
  name: Slug.annotate({ title: "Name" }),
  target: AbsolutePath.annotate({ title: "Mount path" }),
  shareGroup: Schema.optionalKey(Catalog.ShareGroup),
  sizeGiB: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })).annotate({
      title: "Size",
      description: "Suggested initial volume size in GiB when creating a server.",
    }),
  ),
});
export type Volume = typeof Volume.Type;

const RecipeTmpfs = Schema.Struct({
  path: Catalog.TmpfsPath,
  sizeMiB: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 }))
    .annotate({ default: 64 })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(64))),
  mode: Catalog.TmpfsModeOctal.annotate({ default: "1777" }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("1777")),
  ),
});
export type RecipeTmpfs = typeof RecipeTmpfs.Type;

const UniqueTmpfs = Schema.Array(RecipeTmpfs)
  .annotate({
    title: "In-memory directories",
    description: "Writable directories on a read-only image, emptied at each start.",
  })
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

export const GENERATED_LENGTH = { min: 16, max: 256 } as const;

interface FieldIssue {
  readonly path: ReadonlyArray<string>;
  readonly issue: string;
}

const when = (condition: boolean, field: string, issue: string): ReadonlyArray<FieldIssue> =>
  condition ? [{ path: [field], issue }] : [];

const duplicates = (values: ReadonlyArray<string>): ReadonlyArray<string> =>
  Arr.map(repeats(values), ({ value }) => value);

const repeats = (
  values: ReadonlyArray<string>,
): ReadonlyArray<{ readonly value: string; readonly index: number }> => {
  const seen = new Set<string>();
  const reported = new Set<string>();
  const found: Array<{ readonly value: string; readonly index: number }> = [];
  for (const [index, value] of values.entries()) {
    if (!seen.has(value)) seen.add(value);
    else if (!reported.has(value)) {
      reported.add(value);
      found.push({ value, index });
    }
  }
  return found;
};

const typeIssues = (variable: {
  readonly type: RecipeVariables.Type;
  readonly default?: string;
  readonly required: boolean;
  readonly secret: boolean;
  readonly generate?: { readonly length: number };
  readonly min?: number;
  readonly max?: number;
  readonly options?: ReadonlyArray<string>;
}): ReadonlyArray<FieldIssue> => {
  const { type, min, max, options } = variable;
  const integer = type === "integer";
  const choice = type === "choice";
  const generated = variable.generate !== undefined;
  const defaultProblem =
    variable.default === undefined || (choice && options === undefined)
      ? undefined
      : RecipeVariables.valueProblem("default", { ...variable, required: false }, variable.default);
  return [
    ...when(
      !integer && (min !== undefined || max !== undefined),
      min === undefined ? "max" : "min",
      `min and max are for integer variables, not ${type}`,
    ),
    ...when(
      min !== undefined && max !== undefined && min > max,
      "min",
      `min ${min} is above max ${max}`,
    ),
    ...when(
      !choice && options !== undefined,
      "options",
      `options are for choice variables, not ${type}`,
    ),
    ...when(choice && options === undefined, "type", "a choice variable lists its options"),
    ...when(options?.includes("") === true, "options", "an option cannot be empty"),
    ...Arr.map(duplicates(options ?? []), (option) => ({
      path: ["options"],
      issue: `option ${option} is listed twice`,
    })),
    ...when(variable.secret && type !== "string", "secret", `only string variables can be secret`),
    ...when(generated && !variable.secret, "generate", "only secret variables are generated"),
    ...when(generated && variable.required, "generate", "a generated variable is not required"),
    ...when(
      type !== "string" && variable.default === "",
      "default",
      "default cannot be empty for a typed variable; leave it out instead",
    ),
    ...(defaultProblem === undefined ? [] : [{ path: ["default"], issue: defaultProblem }]),
  ];
};

const Variable = Schema.Struct({
  description: Schema.optionalKey(Schema.String.annotate({ title: "Help" })),
  type: Schema.Literals(RecipeVariables.TYPES)
    .annotate({ title: "Type", default: "string" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("string"))),
  // Single-member union preserves the field title alongside the shared VariableValue $ref in JSON Schema.
  default: Schema.optionalKey(
    Schema.Union([Catalog.VariableValue]).annotate({
      title: "Default",
      description: "Used when a new server supplies no value. Write $${{ for a literal ${{.",
    }),
  ),
  required: Schema.Boolean.annotate({ title: "Required", default: false }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  secret: Schema.Boolean.annotate({
    title: "Secret",
    description: "Stored encrypted and hidden. Secret variables cannot have a default.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  min: Schema.optionalKey(SafeInt.annotate({ title: "Minimum" })),
  max: Schema.optionalKey(SafeInt.annotate({ title: "Maximum" })),
  options: Schema.optionalKey(
    Schema.Array(Catalog.VariableValue)
      .check(
        Schema.isMinLength(1, { message: "must list at least one option" }),
        Schema.isMaxLength(256),
      )
      .annotate({ title: "Options" }),
  ),
  generate: Schema.optionalKey(
    Schema.Struct({
      length: Schema.Int.check(
        Schema.isBetween({ minimum: GENERATED_LENGTH.min, maximum: GENERATED_LENGTH.max }),
      ).annotate({ title: "Length", description: "In letters and digits." }),
    }).annotate({
      title: "Generate",
      description:
        "Generate a secret when creating a server or switching to a revision that adds this variable. A value supplied by the server or project takes precedence.",
    }),
  ),
}).check(Schema.makeFilter(typeIssues));

const KeyPatch = Schema.Struct({
  target: AbsolutePath.annotate({ title: "File", description: "A file inside a declared volume." }),
  format: Runtime.PatchFormat.annotate({ title: "Format" }),
  entries: Schema.Array(
    Schema.Struct({
      key: Text.annotate({ title: "Key" }),
      value: Runtime.PatchScalar.annotate({ title: "Value" }),
    }),
  )
    .check(Schema.isMaxLength(256))
    .annotate({ title: "Entries", description: "Set before each start; other keys are kept." }),
}).annotate({
  title: "Key patch",
  description: "Keys alloco sets in a configuration file the server also writes.",
});

const ManagedFile = Schema.Struct({
  target: AbsolutePath.annotate({ title: "Path" }),
  content: Schema.String.annotate({ title: "Content" }),
  executable: Schema.optionalKey(Schema.Boolean.annotate({ title: "Executable" })),
}).annotate({
  title: "Managed file",
  description:
    "Alloco replaces this file before each start, filling {{NAME}} from variables and built-ins. Write \\{{ for literal {{. Unset optional variables without a default or generator render empty. Other missing values prevent startup. Outside a volume, Alloco mounts it read-only and requires memory-backed storage if the file contains a secret.",
});

const StepCommon = {
  name: Schema.optionalKey(Text.annotate({ title: "Name", description: "Shown in the step log." })),
  timeoutMs: Schema.optionalKey(
    Timeout.annotate({
      title: "Timeout",
      description: "Timeout in milliseconds. Defaults to 30 minutes.",
    }),
  ),
};

const StepImage = Schema.Literals(["installer", "runtime"]);
export type StepImage = typeof StepImage.Type;

const ShellStep = Schema.Struct({
  ...StepCommon,
  shell: Schema.Struct({
    image: StepImage.annotate({
      title: "Image",
      description:
        "`installer`, alloco's image with curl, jq, unzip and SteamCMD, or `runtime`, the server's own.",
      default: "installer",
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("installer"))),
    script: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)).annotate({
      title: "Script",
      description: "Run by sh in the first volume, with the variables in its environment.",
    }),
  }).annotate({ title: "Shell" }),
}).annotate({ title: "Shell step" });

const SteamCmd = Schema.Struct({
  appId: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })).annotate({
    title: "App ID",
    description: "The dedicated server's Steam app.",
  }),
  beta: Schema.optionalKey(Text.annotate({ title: "Beta branch" })),
  validate: Schema.Boolean.annotate({
    title: "Validate",
    description: "Check every installed file against Steam.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  installDir: AbsolutePath.annotate({
    title: "Install directory",
    description: "Inside a declared volume.",
  }),
  login: Schema.optionalKey(
    Schema.Struct({
      username: VariableName.annotate({ title: "Username variable" }),
      password: VariableName.annotate({
        title: "Password variable",
        description: "Name of a declared secret variable.",
      }),
    }).annotate({
      title: "Steam login",
      description: "Steam account variables. Omit for anonymous login.",
    }),
  ),
});
export type SteamCmd = typeof SteamCmd.Type;

const SteamCmdStep = Schema.Struct({
  ...StepCommon,
  steamcmd: SteamCmd.annotate({ title: "SteamCMD" }),
}).annotate({ title: "SteamCMD step" });

const GithubRelease = Schema.Struct({
  repo: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u, { message: "must be owner/name" }),
  ).annotate({ title: "Repository", description: "owner/name on GitHub." }),
  tag: Schema.optionalKey(
    Text.annotate({ title: "Tag", description: "Defaults to the latest release." }),
  ),
  assetPattern: Text.check(Schema.isMaxLength(256)).annotate({
    title: "Asset pattern",
    description: "A jq regex matched against the release's file names; the first match is taken.",
  }),
  dest: AbsolutePath.annotate({ title: "Destination", description: "Inside a declared volume." }),
  extract: Schema.Boolean.annotate({
    title: "Extract",
    description: "Unpack the archive into the destination.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});
export type GithubRelease = typeof GithubRelease.Type;

const GithubReleaseStep = Schema.Struct({
  ...StepCommon,
  github_release: GithubRelease.annotate({ title: "GitHub release" }),
}).annotate({ title: "GitHub release step" });

const Step = Schema.Union([ShellStep, SteamCmdStep, GithubReleaseStep]);
export type Step = typeof Step.Type;

type FieldOf<S> = S extends unknown ? keyof S : never;
export type StepKind = Exclude<FieldOf<Step>, keyof typeof StepCommon>;

const STEP_KINDS = Arr.flatMap(Step.members, ({ fields }) =>
  Arr.filter(Object.keys(fields), (field) => !Object.hasOwn(StepCommon, field)),
);

const Steps = Schema.Array(Step).check(Schema.isMaxLength(64));

const LineReadiness = Schema.Struct({
  doneLine: Schema.optionalKey(DoneLine),
  timeoutMs: Timeout.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5 * 60 * 1000))),
}).annotate({
  title: "Console line (legacy format)",
  description: "Legacy syntax. Use `{ type: console, doneLine: ... }` instead.",
  deprecated: true,
});

const Readiness = Schema.Union([Catalog.UnitReadiness, LineReadiness]).annotate({
  title: "Readiness",
  description:
    "Startup readiness check. Examples include `{ type: tcp, port: 5432 }`, `{ type: http, port: 3000, path: / }`, `{ type: docker }` and `{ type: console, doneLine: Ready }`. The default, `{ type: running }`, marks the server ready as soon as the container runs.",
});
export type Readiness = typeof Readiness.Type;

const Save = Schema.Struct({
  command: Text.annotate({
    title: "Command",
    description: "Command written to the server console.",
  }),
  doneLine: DoneLine.annotate({
    title: "Done line",
    description: "Substring in console output confirming the save completed.",
  }),
  timeoutMs: Timeout.annotate({
    title: "Timeout",
    description: "In milliseconds.",
    default: 60 * 1000,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(60 * 1000))),
}).annotate({
  title: "Save",
  description: "Console command used to flush server state before stopping for a backup.",
});

export const HIDDEN = "x-alloco-hidden";

const Lifecycle = Schema.Struct({
  save: Schema.optionalKey(Save),
  stop: Schema.Array(Text)
    .annotate({
      title: "Stop commands",
      description: "Commands written to the server console in order before stopping.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  backup: Schema.Literals(["stop", "pause"])
    .annotate({ [HIDDEN]: true })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("stop"))),
}).annotate({
  title: "Lifecycle",
  description: "Console commands for saving and stopping. Both require `runtime.console: true`.",
});
export type Lifecycle = typeof Lifecycle.Type;

const WipeEntry = Schema.Struct({
  volume: Slug.annotate({ title: "Volume" }),
  path: RelativePath.annotate({ title: "Path" }),
});
export type WipeEntry = typeof WipeEntry.Type;

const StepLists = {
  install: Steps.annotate({
    title: "Install steps",
    description: "Run on the server's volumes before its first start.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  update: Schema.optionalKey(
    Steps.annotate({ title: "Update steps", description: "Defaults to the install steps." }),
  ),
  reinstall: Schema.optionalKey(
    Steps.annotate({ title: "Reinstall steps", description: "Defaults to the install steps." }),
  ),
};

export type Phase = keyof typeof StepLists;

const PHASES: ReadonlyArray<Phase> = Record.keys(StepLists);

export const Recipe = Schema.Struct({
  slug: Slug.annotate({ title: "Slug", description: "The recipe's short name in URLs." }),
  name: Text.check(Schema.isMaxLength(64)).annotate({ title: "Name" }),
  icon: Schema.optionalKey(
    Catalog.LookName.annotate({
      title: "Icon",
      description:
        "Panel icon name such as `paper` or `database`. Omit to let the panel suggest one from the recipe name.",
    }),
  ),
  description: Schema.optionalKey(
    Schema.String.annotate({
      title: "Description",
      description: "Short summary of the software.",
    }),
  ),
  notes: Schema.optionalKey(
    Schema.String.annotate({
      title: "Notes",
      description: "Operator notes shown when creating a server, one note per line.",
    }),
  ),
  kind: Schema.Literals(KINDS)
    .annotate({
      title: "Kind",
      description:
        "For backups, alloco stops `game` servers so they can save and pauses `app` servers. Games start with empty volumes. Apps start with the image's files in volumes declared by the image. A server can only switch to revisions of the same kind.",
      default: "game",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("game"))),
  version: Schema.optionalKey(Text),
  architectures: Schema.optionalKey(
    Schema.Array(Schema.Literals(ARCHITECTURES))
      .check(Schema.isMinLength(1, { message: "must list at least one architecture" }))
      .annotate({
        title: "Architectures",
        description: "Supported node architectures. Omit to allow any architecture.",
      }),
  ),
  runtime: RuntimeSpec,
  limits: Limits.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  ports: Schema.Array(Port)
    .annotate({ title: "Ports" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  volumes: Schema.Array(Volume)
    .annotate({ title: "Volumes", description: "Where the server keeps its data." })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  tmpfs: UniqueTmpfs,
  variables: Schema.Record(VariableName, Variable)
    .annotate({
      title: "Variables",
      description:
        "Environment variables for the server and its recipe steps. Reference them in file templates with {{NAME}}.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  managedFiles: Schema.Array(ManagedFile)
    .annotate({ title: "Managed files" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  keyPatches: Schema.Array(KeyPatch)
    .annotate({ title: "Key patches" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  readiness: Readiness.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  lifecycle: Lifecycle.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  wipe: Schema.Array(WipeEntry)
    .annotate({
      title: "Wiped on reinstall",
      description: "Paths removed before a reinstall; the rest of each volume stays.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  ...StepLists,
}).annotate({
  identifier: "Recipe",
  title: "Recipe",
  description: "Recipe YAML schema before cross-field semantic validation.",
});
export type Recipe = typeof Recipe.Type;

const withoutHidden = (node: unknown): unknown => {
  if (Arr.isArray(node)) return Arr.map(node, withoutHidden);
  if (!Predicate.isObject(node)) return node;
  const properties = node["properties"];
  const hidden = Predicate.isObject(properties)
    ? Object.keys(properties).filter((key) => {
        const property = properties[key];
        return Predicate.isObject(property) && property[HIDDEN] === true;
      })
    : [];
  return Object.fromEntries(
    Object.entries(node).flatMap(([key, value]): ReadonlyArray<readonly [string, unknown]> => {
      if (key === "properties" && Predicate.isObject(value)) {
        const kept = Object.entries(value).filter(([name]) => !hidden.includes(name));
        return [[key, withoutHidden(Object.fromEntries(kept))]];
      }
      if (key === "required" && Arr.isArray(value)) {
        return [[key, value.filter((name) => !hidden.includes(String(name)))]];
      }
      return [[key, withoutHidden(value)]];
    }),
  );
};

export const jsonSchema = () => {
  const document = Schema.toJsonSchemaDocument(Recipe, {
    onExcessProperty: "error",
    includeAnnotationKey: (key) => key === "deprecated" || key === HIDDEN,
  });
  return withoutHidden({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    ...document.schema,
    $defs: document.definitions,
  });
};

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

export const variableOf = (
  recipe: Pick<Recipe, "variables">,
  name: string,
): Recipe["variables"][string] | undefined =>
  Object.hasOwn(recipe.variables, name) ? recipe.variables[name] : undefined;

export const valueIssues = (
  recipe: Recipe,
  given: Readonly<Record<string, string>>,
): ReadonlyArray<string> =>
  Arr.filterMap(Object.entries(given), ([name, value]) => {
    const declared = variableOf(recipe, name);
    const problem =
      declared === undefined ? undefined : RecipeVariables.valueProblem(name, declared, value);
    return problem === undefined ? Result.failVoid : Result.succeed(problem);
  });

export const architectureProblem = (recipe: Recipe, architecture: string): string | undefined => {
  const listed = recipe.architectures;
  if (listed === undefined || Arr.some(listed, (each) => each === architecture)) return undefined;
  return `${recipe.name} runs on ${Arr.join(listed, " and ")} only, and this node is ${architecture}.`;
};

export interface Issue {
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
}

const at = (path: ReadonlyArray<string | number>, message: string): Issue => ({ path, message });

const pathText = (path: ReadonlyArray<string | number>) =>
  Arr.reduce(path, "", (text, key) => {
    if (typeof key === "number") return `${text}[${key}]`;
    return text === "" ? key : `${text}.${key}`;
  });

export const issueText = (issue: Issue) =>
  issue.path.length === 0 ? issue.message : `${pathText(issue.path)}: ${issue.message}`;

const FORBIDDEN: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\w-])(?:apt-get|apt\s+(?:install|update|upgrade))(?![\w-])/u,
    "apt-get is not supported. Use the installer image's tools. Runtime filesystems are read-only.",
  ],
  [
    /(?<![\w.-])chown(?![\w.-])/u,
    "chown is not supported. alloco sets volume ownership before installation.",
  ],
];

type Path = ReadonlyArray<string | number>;

const issueWhen = (condition: boolean, path: Path, message: string): ReadonlyArray<Issue> =>
  condition ? [at(path, message)] : [];

const shellIssues = (step: Path, script: string) =>
  Arr.filterMap(FORBIDDEN, ([pattern, reason]) =>
    pattern.test(script)
      ? Result.succeed(at([...step, "shell", "script"], reason))
      : Result.failVoid,
  );

const steamIssues = (recipe: Recipe, step: Path, steam: SteamCmd) => {
  const login = steam.login;
  return [
    ...issueWhen(
      volumeOf(recipe.volumes, steam.installDir) === undefined,
      [...step, "steamcmd", "installDir"],
      "must be inside a declared volume",
    ),
    ...issueWhen(
      login !== undefined && variableOf(recipe, login.username) === undefined,
      [...step, "steamcmd", "login", "username"],
      "does not match a declared variable",
    ),
    ...issueWhen(
      login !== undefined && variableOf(recipe, login.password)?.secret !== true,
      [...step, "steamcmd", "login", "password"],
      "must name a secret variable",
    ),
  ];
};

const releaseIssues = (recipe: Recipe, step: Path, release: GithubRelease) => {
  const path = [...step, "github_release", "dest"];
  const inside = volumeOf(recipe.volumes, release.dest);
  if (inside === undefined) return [at(path, "must be inside a declared volume")];
  return issueWhen(
    inside.relative === "" && !release.extract,
    path,
    "a downloaded file cannot replace a volume",
  );
};

const stepIssues = (recipe: Recipe, phase: Phase, steps: ReadonlyArray<Step>) =>
  Arr.flatMap(steps, (step, index): ReadonlyArray<Issue> => {
    const path = [phase, index];
    if ("shell" in step) return shellIssues(path, step.shell.script);
    if ("steamcmd" in step) return steamIssues(recipe, path, step.steamcmd);
    return releaseIssues(recipe, path, step.github_release);
  });

// Install steps run inside the first volume, which also holds their scratch space.
const stepsWithoutVolume = (recipe: Recipe) =>
  recipe.volumes.length > 0
    ? []
    : Arr.filterMap(PHASES, (phase) =>
        (recipe[phase]?.length ?? 0) > 0
          ? Result.succeed(at([phase], "steps run in a volume: declare one"))
          : Result.failVoid,
      );

const wipeIssues = (recipe: Recipe) => {
  const names = new Set(Arr.map(recipe.volumes, (volume) => volume.name));
  return Arr.filterMap(recipe.wipe, (entry, index) =>
    names.has(entry.volume)
      ? Result.failVoid
      : Result.succeed(at(["wipe", index, "volume"], `${entry.volume} is not a declared volume`)),
  );
};

const volumeIssues = (recipe: Recipe) => [
  ...Arr.map(repeats(Arr.map(recipe.volumes, (volume) => volume.name)), ({ value, index }) =>
    at(["volumes", index, "name"], `${value} is declared twice`),
  ),
  ...Arr.map(repeats(Arr.map(recipe.volumes, (volume) => volume.target)), ({ value, index }) =>
    at(["volumes", index, "target"], `two volumes mount at ${value}`),
  ),
  ...Arr.filterMap(recipe.volumes, (volume, index) =>
    volume.target === "/"
      ? Result.succeed(at(["volumes", index, "target"], "a volume cannot mount at /"))
      : Result.failVoid,
  ),
  ...wipeIssues(recipe),
  ...Arr.filterMap(recipe.keyPatches, (patch, index) => {
    const relative = volumeOf(recipe.volumes, patch.target)?.relative;
    return relative === undefined || relative === ""
      ? Result.succeed(
          at(["keyPatches", index, "target"], "must be a file inside a declared volume"),
        )
      : Result.failVoid;
  }),
  ...stepsWithoutVolume(recipe),
];

const portIssues = (recipe: Recipe) => [
  ...Arr.map(repeats(Arr.map(recipe.ports, (port) => port.name)), ({ value, index }) =>
    at(["ports", index, "name"], `${value} is declared twice`),
  ),
  ...Arr.map(
    repeats(Arr.map(recipe.ports, (port) => `${port.containerPort}/${port.protocol}`)),
    ({ value, index }) => at(["ports", index, "containerPort"], `${value} is declared twice`),
  ),
  ...Arr.filterMap(recipe.ports, (port, index) =>
    port.http && port.exposure !== undefined
      ? Result.succeed(
          at(["ports", index, "exposure"], "Use exposure instead of combining it with http: true"),
        )
      : (port.http || port.exposure === "http") && port.protocol !== "tcp"
        ? Result.succeed(
            at(["ports", index, port.http ? "http" : "exposure"], "HTTP runs over tcp"),
          )
        : Result.failVoid,
  ),
];

// Commands are typed into standard input, which only `console` opens. Output is read either way.
const consoleIssues = (recipe: Recipe) => [
  ...issueWhen(
    !recipe.runtime.console && recipe.lifecycle.save !== undefined,
    ["lifecycle", "save"],
    "a save command needs runtime.console: true",
  ),
  ...issueWhen(
    !recipe.runtime.console && recipe.lifecycle.stop.length > 0,
    ["lifecycle", "stop"],
    "stop commands need runtime.console: true",
  ),
];

// A fixed value would hide the variable of the same name from the server, whatever it is set to.
const envIssues = (recipe: Recipe) =>
  Arr.filterMap(Object.keys(recipe.runtime.env ?? {}), (name) =>
    variableOf(recipe, name) === undefined
      ? Result.failVoid
      : Result.succeed(at(["runtime", "env", name], `${name} is a variable: set it there`)),
  );

const architectureIssues = (recipe: Recipe) =>
  Arr.map(repeats(recipe.architectures ?? []), ({ value, index }) =>
    at(["architectures", index], `${value} is listed twice`),
  );

// Secret defaults are forbidden because the recipe catalog is readable by all signed-in users.
const SECRET_DEFAULT =
  "secret variables cannot have defaults. Remove the default and set the value on each server.";

const semanticIssues = (recipe: Recipe): ReadonlyArray<Issue> => [
  ...volumeIssues(recipe),
  ...portIssues(recipe),
  ...consoleIssues(recipe),
  ...envIssues(recipe),
  ...architectureIssues(recipe),
  ...Arr.flatMap(PHASES, (phase) => stepIssues(recipe, phase, recipe[phase] ?? [])),
  ...Arr.filterMap(Record.toEntries(recipe.variables), ([name, variable]) =>
    variable.required && variable.default !== undefined
      ? Result.succeed(
          at(["variables", name, "default"], "a required variable cannot have a default"),
        )
      : Result.failVoid,
  ),
  ...Arr.filterMap(Record.toEntries(recipe.variables), ([name, variable]) =>
    variable.secret && variable.default !== undefined
      ? Result.succeed(at(["variables", name, "default"], SECRET_DEFAULT))
      : Result.failVoid,
  ),
];

const decodeRecipe = Schema.decodeUnknownResult(Recipe, {
  errors: "all",
  onExcessProperty: "error",
});
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

type PathSegment = PropertyKey | { readonly key: PropertyKey };

const keyOf = (segment: PathSegment): string | number => {
  const key = typeof segment === "object" ? segment.key : segment;
  return typeof key === "number" ? key : String(key);
};

const STEP_LISTS = new Set<string | number>(PHASES);
const MISSING_KEY = "Missing key";
const EXCESS = "Expected no excess property";

const kindsAt = (raw: unknown, list: string | number, index: number): ReadonlyArray<string> => {
  const steps = Predicate.isObject(raw) ? raw[list] : undefined;
  const step: unknown = Arr.isArray(steps) ? steps[index] : undefined;
  return Predicate.isObject(step) ? Arr.filter(STEP_KINDS, (kind) => kind in step) : [];
};

// Effect Schema tests every union member against each step; filter out errors from non-matching step kinds.
const ONE_KIND = `a step has exactly one of ${Arr.join(STEP_KINDS, ", ")}`;

const fromOtherMember = (issue: Issue, own: string) => {
  const kind = issue.path[2];
  if (issue.path.length !== 3) return false;
  return issue.message === MISSING_KEY ? kind !== own : issue.message === EXCESS && kind === own;
};

const stepUnionIssues = (raw: unknown, issues: ReadonlyArray<Issue>): ReadonlyArray<Issue> =>
  Arr.filterMap(issues, (issue) => {
    const [list, index] = issue.path;
    if (list === undefined || !STEP_LISTS.has(list) || typeof index !== "number") {
      return Result.succeed(issue);
    }
    const named = kindsAt(raw, list, index);
    const own = named.length === 1 ? named[0] : undefined;
    if (own === undefined) return Result.succeed(at([list, index], ONE_KIND));
    return fromOtherMember(issue, own) ? Result.failVoid : Result.succeed(issue);
  });

const CHECK_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Arr.map(Catalog.UnitReadiness.members, ({ fields }) => [
    fields.type.literal,
    new Set(Object.keys(fields)),
  ]),
);

const readinessOf = (raw: unknown): unknown =>
  Predicate.isObject(raw) ? raw["readiness"] : undefined;

const readinessKeeps = (readiness: unknown): ((issue: Issue) => boolean) | Issue => {
  if (!Predicate.isObject(readiness)) {
    return at(["readiness"], "must be a check such as { type: tcp, port: 5432 }");
  }
  if (!("type" in readiness)) return (issue) => issue.path.length > 1;
  const type = readiness["type"];
  const taken = Predicate.isString(type) ? CHECK_KEYS.get(type) : undefined;
  if (taken === undefined) {
    return at(["readiness", "type"], `must be one of ${Arr.join(CHECK_KEYS.keys(), ", ")}`);
  }
  return (issue) =>
    issue.path.length > 1 && taken.has(String(issue.path[1])) === (issue.message !== EXCESS);
};

const readinessUnionIssues = (raw: unknown, issues: ReadonlyArray<Issue>): ReadonlyArray<Issue> => {
  const first = issues.findIndex((issue) => issue.path[0] === "readiness");
  if (first === -1) return issues;
  const keeps = readinessKeeps(readinessOf(raw));
  if (typeof keeps === "function") {
    return Arr.filter(issues, (issue) => issue.path[0] !== "readiness" || keeps(issue));
  }
  const others = Arr.filter(issues, (issue) => issue.path[0] !== "readiness");
  return [...others.slice(0, first), keeps, ...others.slice(first)];
};

const isName = (path: Path) =>
  (path.length === 2 && path[0] === "variables") ||
  (path.length === 3 && path[0] === "runtime" && path[1] === "env");

const named = (issue: Issue): Issue =>
  isName(issue.path) && issue.message === EXCESS ? at(issue.path, NAME_RULE) : issue;

const schemaIssues = (raw: unknown, issue: SchemaIssue.Issue): ReadonlyArray<Issue> => {
  const flat = Arr.map(formatIssues(issue).issues, (entry) =>
    named(at(Arr.map(entry.path ?? [], keyOf), entry.message)),
  );
  const filtered = readinessUnionIssues(raw, stepUnionIssues(raw, flat));
  const seen = new Set<string>();
  return Arr.filter(filtered, (each) => {
    const text = issueText(each);
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
};

export const validate = (raw: unknown): Result.Result<Recipe, ReadonlyArray<Issue>> => {
  const decoded = decodeRecipe(raw);
  if (Result.isFailure(decoded)) return Result.fail(schemaIssues(raw, decoded.failure.issue));
  const recipe = decoded.success;
  const issues = semanticIssues(recipe);
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(recipe);
};
