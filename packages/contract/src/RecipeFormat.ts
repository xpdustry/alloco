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

const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGQUIT", "SIGHUP", "SIGUSR1", "SIGUSR2"] as const;

export const ARCHITECTURES = ["amd64", "arm64"] as const;
export type Architecture = (typeof ARCHITECTURES)[number];

const RuntimeSpec = Schema.Struct({
  image: Text.annotate({
    description: "Container image (e.g. postgres:18). Pin a major version.",
  }),
  user: Schema.Struct({
    uid: NonRootId.pipe(Schema.refine(Ownership.isContainerUid)),
    gid: NonRootId.pipe(Schema.refine(Ownership.isContainerGid)),
  }).annotate({
    description: "Container and volume owner UID/GID for server and install steps.",
  }),
  cmd: Schema.optionalKey(
    Schema.Array(Schema.String)
      .check(Schema.isMinLength(1, { message: "must not be empty" }))
      .annotate({
        description:
          "Defaults to image command. {{ALLOCO_BIND_ADDRESS}} expands to :: with IPv6 or 0.0.0.0.",
      }),
  ),
  workingDir: Schema.optionalKey(
    AbsolutePath.annotate({
      description: "Defaults to image working directory.",
    }),
  ),
  entrypoint: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "Defaults to image entrypoint. Supports {{ALLOCO_BIND_ADDRESS}}.",
    }),
  ),
  console: Schema.Boolean.annotate({
    description: "Keep stdin open for console commands.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  stopGraceSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })).annotate({
      description: "Graceful shutdown timeout in seconds (default 10).",
    }),
  ),
  stopSignal: Schema.optionalKey(
    Schema.Literals(STOP_SIGNALS).annotate({
      description: "Defaults to image stop signal.",
    }),
  ),
  ipv4Only: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Proxy IPv6 to IPv4 on dual-stack networks (server sees node address; proxied connections drop on Alloco restart).",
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
      description:
        "Fixed env values (override ALLOCO_* built-ins and variables). Never put secrets here; anyone allowed to use the recipe can read its YAML.",
    }),
  ),
});

const DEFAULT_LIMITS = { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 } as const;

const Limits = Schema.Struct({
  cpuMillis: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 1_024_000 }))
    .annotate({
      description: "CPU limit in millicores.",
      default: DEFAULT_LIMITS.cpuMillis,
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.cpuMillis))),
  memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 4_194_304 }))
    .annotate({ description: "Memory limit in MiB.", default: DEFAULT_LIMITS.memoryMiB })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.memoryMiB))),
  pidsLimit: Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 65_536 }))
    .annotate({ default: DEFAULT_LIMITS.pidsLimit })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LIMITS.pidsLimit))),
});

const Port = Schema.Struct({
  name: Slug,
  containerPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  protocol: Schema.Literals(["tcp", "udp"])
    .annotate({ default: "tcp" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("tcp"))),
  exposure: Schema.optionalKey(
    Schema.Literals(["private", "http", "public"]).annotate({
      description: "Default exposure (games suggest public, apps private). `http` requires TCP.",
    }),
  ),
  http: Schema.Boolean.annotate({
    description: "Legacy; use `exposure: http`.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

const Volume = Schema.Struct({
  name: Slug,
  target: AbsolutePath,
  shareGroup: Schema.optionalKey(Catalog.ShareGroup),
  sizeGiB: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })).annotate({
      description: "Suggested initial size in GiB.",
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
    description: "In-memory writable directories, emptied on each start.",
  })
  .check(
    Schema.isMaxLength(16),
    Schema.makeFilter((entries) =>
      repeats(entries.map(({ path }) => path)).map(({ value, index }) => ({
        path: [index, "path"],
        issue: `tmpfs path ${value} is listed twice`,
      })),
    ),
  )
  .pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

const SafeInt = Schema.Int.check(
  Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
);

/** Each value listed more than once, where it is repeated first. */
const repeats = (values: ReadonlyArray<string>) =>
  Arr.dedupe(values).flatMap((value) => {
    const index = values.indexOf(value, values.indexOf(value) + 1);
    return index === -1 ? [] : [{ value, index }];
  });

const typeIssues = (variable: {
  readonly type: RecipeVariables.Type;
  readonly default?: string;
  readonly required: boolean;
  readonly secret: boolean;
  readonly generate?: { readonly length: number };
  readonly min?: number;
  readonly max?: number;
  readonly options?: ReadonlyArray<string>;
}) => {
  const { type, min, max, options } = variable;
  const issues: Array<{ readonly path: ReadonlyArray<string>; readonly issue: string }> = [];
  const refuse = (isWrong: boolean, field: string, issue: string) => {
    if (isWrong) issues.push({ path: [field], issue });
  };
  const isChoice = type === "choice";
  const isGenerated = variable.generate !== undefined;
  refuse(
    type !== "integer" && (min !== undefined || max !== undefined),
    min === undefined ? "max" : "min",
    `min and max are for integer variables, not ${type}`,
  );
  refuse(
    min !== undefined && max !== undefined && min > max,
    "min",
    `min ${min} is above max ${max}`,
  );
  refuse(
    !isChoice && options !== undefined,
    "options",
    `options are for choice variables, not ${type}`,
  );
  refuse(isChoice && options === undefined, "type", "a choice variable lists its options");
  refuse(options?.includes("") === true, "options", "an option cannot be empty");
  for (const { value } of repeats(options ?? [])) {
    refuse(true, "options", `option ${value} is listed twice`);
  }
  refuse(variable.secret && type !== "string", "secret", "only string variables can be secret");
  refuse(isGenerated && !variable.secret, "generate", "only secret variables are generated");
  refuse(isGenerated && variable.required, "generate", "a generated variable is not required");
  refuse(
    type !== "string" && variable.default === "",
    "default",
    "default cannot be empty for a typed variable; leave it out instead",
  );
  if (variable.default !== undefined && !(isChoice && options === undefined)) {
    const declared = { ...variable, required: false };
    const problem = RecipeVariables.valueProblem("default", declared, variable.default);
    if (problem !== undefined) refuse(true, "default", problem);
  }
  return issues;
};

const Variable = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  type: Schema.Literals(RecipeVariables.TYPES)
    .annotate({ default: "string" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("string"))),
  // Single-member union preserves the field description alongside the shared VariableValue $ref in JSON Schema.
  default: Schema.optionalKey(
    Schema.Union([Catalog.VariableValue]).annotate({
      description: "Used when no value is supplied. Escape literal `${{` as `$${{`.",
    }),
  ),
  required: Schema.Boolean.annotate({ default: false }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  secret: Schema.Boolean.annotate({
    description: "Encrypted and hidden. Cannot have a default.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  min: Schema.optionalKey(SafeInt),
  max: Schema.optionalKey(SafeInt),
  options: Schema.optionalKey(
    Schema.Array(Catalog.VariableValue).check(
      Schema.isMinLength(1, { message: "must list at least one option" }),
      Schema.isMaxLength(256),
    ),
  ),
  generate: Schema.optionalKey(
    Schema.Struct({
      length: Schema.Int.check(Schema.isBetween(Catalog.GENERATED_LENGTH)).annotate({
        description: "Letters and digits.",
      }),
    }).annotate({
      description: "Auto-generate a secret if no value is supplied.",
    }),
  ),
}).check(Schema.makeFilter(typeIssues));

const KeyPatch = Schema.Struct({
  target: AbsolutePath.annotate({ description: "File inside a declared volume." }),
  format: Runtime.PatchFormat,
  entries: Schema.Array(
    Schema.Struct({
      key: Text,
      value: Runtime.PatchScalar,
    }),
  )
    .check(Schema.isMaxLength(256))
    .annotate({ description: "Set before each start; other keys stay." }),
}).annotate({
  description: "Keys applied to a config file the server also writes.",
});

const ManagedFile = Schema.Struct({
  target: AbsolutePath,
  content: Schema.String,
  executable: Schema.optionalKey(Schema.Boolean),
}).annotate({
  description:
    "Rewritten before each start, expanding `{{NAME}}` (`\\{{` escapes). Outside a volume, mounted read-only (secrets require memory-backed storage).",
});

const StepCommon = {
  name: Schema.optionalKey(Text),
  timeoutMs: Schema.optionalKey(
    Timeout.annotate({
      description: "Timeout in ms (default 30 minutes).",
    }),
  ),
};

const StepImage = Schema.Literals(["installer", "runtime"]);

const ShellStep = Schema.Struct({
  ...StepCommon,
  shell: Schema.Struct({
    image: StepImage.annotate({
      description: "`installer` (curl, jq, unzip, SteamCMD) or `runtime` (server's image).",
      default: "installer",
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("installer"))),
    script: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)).annotate({
      description: "Run by `sh` in the first volume with variables in env.",
    }),
  }),
});

const SteamCmd = Schema.Struct({
  appId: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
  beta: Schema.optionalKey(Text),
  validate: Schema.Boolean.annotate({
    description: "Verify installed files against Steam.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  installDir: AbsolutePath.annotate({
    description: "Inside a declared volume.",
  }),
  login: Schema.optionalKey(
    Schema.Struct({
      username: VariableName,
      password: VariableName.annotate({
        description: "Declared secret variable name.",
      }),
    }).annotate({
      description: "Omit for anonymous login.",
    }),
  ),
});

const SteamCmdStep = Schema.Struct({
  ...StepCommon,
  steamcmd: SteamCmd,
});

const GithubRelease = Schema.Struct({
  repo: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u, { message: "must be owner/name" }),
  ).annotate({ description: "`owner/name` on GitHub." }),
  tag: Schema.optionalKey(Text.annotate({ description: "Defaults to latest release." })),
  assetPattern: Text.check(Schema.isMaxLength(256)).annotate({
    description: "jq regex matched against release asset names (first match wins).",
  }),
  dest: AbsolutePath.annotate({ description: "Inside a declared volume." }),
  extract: Schema.Boolean.annotate({
    description: "Unpack archive into `dest`.",
    default: false,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

const GithubReleaseStep = Schema.Struct({
  ...StepCommon,
  github_release: GithubRelease,
});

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
  description: "Legacy. Use `{ type: console, doneLine: ... }`.",
  deprecated: true,
});

const Readiness = Schema.Union([Catalog.UnitReadiness, LineReadiness]).annotate({
  description: 'Startup readiness check (default `{ type: "running" }`).',
});
export type Readiness = typeof Readiness.Type;

const Save = Schema.Struct({
  command: Text.annotate({
    description: "Console command sent before stop and backup.",
  }),
  doneLine: DoneLine.annotate({
    description: "Console output substring confirming save finished.",
  }),
  timeoutMs: Timeout.annotate({
    description: "Timeout in ms (backups wait at most 1 minute).",
    default: 60 * 1000,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(60 * 1000))),
});
export type Save = typeof Save.Type;

const Lifecycle = Schema.Struct({
  save: Schema.optionalKey(Save),
  stop: Schema.Array(Text)
    .annotate({
      description: "Console commands sent in order before stopping.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
}).annotate({
  description: "Requires `runtime.console: true`.",
});
export type Lifecycle = typeof Lifecycle.Type;

const WipeEntry = Schema.Struct({
  volume: Slug,
  path: RelativePath,
});

const StepLists = {
  install: Steps.annotate({
    description: "Run on the server's volumes before first start.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  update: Schema.optionalKey(Steps.annotate({ description: "Defaults to `install`." })),
  reinstall: Schema.optionalKey(Steps.annotate({ description: "Defaults to `install`." })),
};

export type Phase = keyof typeof StepLists;

const PHASES: ReadonlyArray<Phase> = Record.keys(StepLists);

export const Recipe = Schema.Struct({
  slug: Slug,
  name: Text.check(Schema.isMaxLength(64)),
  icon: Schema.optionalKey(
    Catalog.LookName.annotate({
      description: "Panel icon name (omit for automatic suggestion).",
    }),
  ),
  description: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(
    Schema.String.annotate({
      description: "Operator notes shown on server creation, one per line.",
    }),
  ),
  kind: Schema.Literals(KINDS)
    .annotate({
      description: "`game` volumes start empty; `app` volumes start with image files.",
      default: "game",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("game"))),
  version: Schema.optionalKey(Text),
  architectures: Schema.optionalKey(
    Schema.Array(Schema.Literals(ARCHITECTURES))
      .check(Schema.isMinLength(1, { message: "must list at least one architecture" }))
      .annotate({
        description: "Supported architectures (omit for any).",
      }),
  ),
  runtime: RuntimeSpec,
  limits: Limits.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  ports: Schema.Array(Port).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  volumes: Schema.Array(Volume).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  tmpfs: UniqueTmpfs,
  variables: Schema.Record(VariableName, Variable)
    .annotate({
      description: "Env vars for server and steps (use `{{NAME}}` in templates).",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  managedFiles: Schema.Array(ManagedFile).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  keyPatches: Schema.Array(KeyPatch).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  readiness: Readiness.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  lifecycle: Lifecycle.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  wipe: Schema.Array(WipeEntry)
    .annotate({
      description: "Paths removed before reinstall.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  ...StepLists,
}).annotate({
  identifier: "Recipe",
});
export type Recipe = typeof Recipe.Type;

export const jsonSchema = () => {
  const document = Schema.toJsonSchemaDocument(Recipe, {
    onExcessProperty: "error",
    includeAnnotationKey: (key) => key === "deprecated",
  });
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    ...document.schema,
    $defs: document.definitions,
  };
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

type Refuse = (isWrong: boolean, path: Path, message: string) => void;

const refuseSteps = (recipe: Recipe, refuse: Refuse) => {
  for (const phase of PHASES) {
    for (const [index, step] of (recipe[phase] ?? []).entries()) {
      const path = [phase, index];
      if ("shell" in step) {
        for (const [pattern, reason] of FORBIDDEN) {
          refuse(pattern.test(step.shell.script), [...path, "shell", "script"], reason);
        }
      } else if ("steamcmd" in step) {
        const { installDir, login } = step.steamcmd;
        const outside = volumeOf(recipe.volumes, installDir) === undefined;
        refuse(outside, [...path, "steamcmd", "installDir"], "must be inside a declared volume");
        if (login === undefined) continue;
        refuse(
          variableOf(recipe, login.username) === undefined,
          [...path, "steamcmd", "login", "username"],
          "does not match a declared variable",
        );
        refuse(
          variableOf(recipe, login.password)?.secret !== true,
          [...path, "steamcmd", "login", "password"],
          "must name a secret variable",
        );
      } else {
        const { dest, extract } = step.github_release;
        const relative = volumeOf(recipe.volumes, dest)?.relative;
        const to = [...path, "github_release", "dest"];
        refuse(relative === undefined, to, "must be inside a declared volume");
        refuse(relative === "" && !extract, to, "a downloaded file cannot replace a volume");
      }
    }
  }
};

/** What the schema cannot say: how the parts of a recipe fit together. */
const semanticIssues = (recipe: Recipe): ReadonlyArray<Issue> => {
  const { architectures = [], keyPatches, lifecycle, ports, runtime, variables, volumes } = recipe;
  const issues: Array<Issue> = [];
  const refuse: Refuse = (isWrong, path, message) => {
    if (isWrong) issues.push(at(path, message));
  };
  const unique = (
    values: ReadonlyArray<string>,
    path: (index: number) => Path,
    message: (value: string) => string,
  ) => {
    for (const { value, index } of repeats(values)) refuse(true, path(index), message(value));
  };
  const twice = (value: string) => `${value} is declared twice`;
  const inVolume = (path: string) => volumeOf(volumes, path)?.relative;

  unique(
    volumes.map(({ name }) => name),
    (index) => ["volumes", index, "name"],
    twice,
  );
  unique(
    volumes.map(({ target }) => target),
    (index) => ["volumes", index, "target"],
    (target) => `two volumes mount at ${target}`,
  );
  for (const [index, { target }] of volumes.entries()) {
    refuse(target === "/", ["volumes", index, "target"], "a volume cannot mount at /");
  }
  for (const [index, { volume }] of recipe.wipe.entries()) {
    const isDeclared = volumes.some(({ name }) => name === volume);
    refuse(!isDeclared, ["wipe", index, "volume"], `${volume} is not a declared volume`);
  }
  for (const [index, { target }] of keyPatches.entries()) {
    const message = "must be a file inside a declared volume";
    refuse((inVolume(target) ?? "") === "", ["keyPatches", index, "target"], message);
  }
  // Install steps run inside the first volume, which also holds their scratch space.
  for (const phase of PHASES) {
    const hasSteps = (recipe[phase]?.length ?? 0) > 0;
    refuse(volumes.length === 0 && hasSteps, [phase], "steps run in a volume: declare one");
  }

  unique(
    ports.map(({ name }) => name),
    (index) => ["ports", index, "name"],
    twice,
  );
  unique(
    ports.map(({ containerPort, protocol }) => `${containerPort}/${protocol}`),
    (index) => ["ports", index, "containerPort"],
    twice,
  );
  for (const [index, { exposure, http, protocol }] of ports.entries()) {
    const isBoth = http && exposure !== undefined;
    const isHttp = http || exposure === "http";
    refuse(
      isBoth,
      ["ports", index, "exposure"],
      "Use exposure instead of combining it with http: true",
    );
    refuse(
      !isBoth && isHttp && protocol !== "tcp",
      ["ports", index, http ? "http" : "exposure"],
      "HTTP runs over tcp",
    );
  }

  // Commands are typed into standard input, which only `console` opens. Output is read either way.
  refuse(
    !runtime.console && lifecycle.save !== undefined,
    ["lifecycle", "save"],
    "a save command needs runtime.console: true",
  );
  refuse(
    !runtime.console && lifecycle.stop.length > 0,
    ["lifecycle", "stop"],
    "stop commands need runtime.console: true",
  );
  // A fixed value would hide the variable of the same name from the server, whatever it is set to.
  for (const name of Object.keys(runtime.env ?? {})) {
    const isVariable = variableOf(recipe, name) !== undefined;
    refuse(isVariable, ["runtime", "env", name], `${name} is a variable: set it there`);
  }
  unique(
    architectures,
    (index) => ["architectures", index],
    (value) => `${value} is listed twice`,
  );

  refuseSteps(recipe, refuse);

  for (const [name, variable] of Object.entries(variables)) {
    const path = ["variables", name, "default"];
    const hasDefault = variable.default !== undefined;
    refuse(variable.required && hasDefault, path, "a required variable cannot have a default");
    // Everyone signed in reads the catalog.
    refuse(
      variable.secret && hasDefault,
      path,
      "secret variables cannot have defaults. Remove the default and set the value on each server.",
    );
  }
  return issues;
};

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

/** A saved recipe may still set `lifecycle.backup`, which never had an effect. New ones may not. */
export const withoutRetired = (raw: unknown): unknown => {
  if (!Predicate.isObject(raw) || !Predicate.isObject(raw["lifecycle"])) return raw;
  const { backup: _backup, ...lifecycle } = raw["lifecycle"];
  return { ...raw, lifecycle };
};

export const validate = (raw: unknown): Result.Result<Recipe, ReadonlyArray<Issue>> => {
  const decoded = decodeRecipe(raw);
  if (Result.isFailure(decoded)) return Result.fail(schemaIssues(raw, decoded.failure.issue));
  const recipe = decoded.success;
  const issues = semanticIssues(recipe);
  return issues.length > 0 ? Result.fail(issues) : Result.succeed(recipe);
};
