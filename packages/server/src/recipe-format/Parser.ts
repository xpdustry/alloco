import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Yaml from "yaml";

import * as Crypto from "#crypto/Crypto.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";

import { RecipeInvalid } from "./Errors.ts";
import {
  type GithubRelease,
  Recipe,
  STEP_KINDS,
  type SteamCmd,
  type Step,
  volumeOf,
} from "./Schema.ts";

export interface ParsedRecipe {
  readonly recipe: Recipe;
  /** `sha256:<hex>` of the decoded recipe's canonical JSON. */
  readonly hash: string;
}

export const MAX_RECIPE_BYTES = 262_144;
const MAX_ALIASES = 100;

const decodeRecipe = Schema.decodeUnknownResult(Recipe, {
  errors: "all",
  onExcessProperty: "error",
});
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

type PathSegment = PropertyKey | { readonly key: PropertyKey };

const keyOf = (segment: PathSegment): PropertyKey =>
  typeof segment === "object" ? segment.key : segment;

const pathText = (path: ReadonlyArray<PropertyKey>) =>
  Arr.reduce(path, "", (text, key) => {
    if (typeof key === "number") return `${text}[${key}]`;
    return text === "" ? String(key) : `${text}.${String(key)}`;
  });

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

const duplicates = (values: ReadonlyArray<string>) =>
  Arr.dedupe(Arr.filter(values, (value, index) => values.indexOf(value) !== index));

const when = (condition: boolean, issue: string): ReadonlyArray<string> =>
  condition ? [issue] : [];

const shellIssues = (at: string, script: string) =>
  Arr.filterMap(FORBIDDEN, ([pattern, reason]) =>
    pattern.test(script) ? Result.succeed(`${at}.shell.script: ${reason}`) : Result.failVoid,
  );

const steamIssues = (recipe: Recipe, at: string, steam: SteamCmd) => {
  const login = steam.login;
  return [
    ...when(
      volumeOf(recipe.volumes, steam.installDir) === undefined,
      `${at}.steamcmd.installDir: must be inside a declared volume`,
    ),
    ...when(
      login !== undefined && recipe.variables[login.username] === undefined,
      `${at}.steamcmd.login.username: names no declared variable`,
    ),
    ...when(
      login !== undefined && recipe.variables[login.password]?.secret !== true,
      `${at}.steamcmd.login.password: must name a secret variable`,
    ),
  ];
};

const releaseIssues = (recipe: Recipe, at: string, release: GithubRelease) => {
  const inside = volumeOf(recipe.volumes, release.dest);
  if (inside === undefined) return [`${at}.github_release.dest: must be inside a declared volume`];
  return when(
    inside.relative === "" && !release.extract,
    `${at}.github_release.dest: a downloaded file cannot replace a volume`,
  );
};

const stepIssues = (recipe: Recipe, phase: string, steps: ReadonlyArray<Step>) =>
  Arr.flatMap(steps, (step, index): ReadonlyArray<string> => {
    const at = `${phase}[${index}]`;
    if ("shell" in step) return shellIssues(at, step.shell.script);
    if ("steamcmd" in step) return steamIssues(recipe, at, step.steamcmd);
    return releaseIssues(recipe, at, step.github_release);
  });

const volumeIssues = (recipe: Recipe) => [
  ...Arr.map(
    duplicates(Arr.map(recipe.volumes, (volume) => volume.name)),
    (name) => `volumes: ${name} is declared twice`,
  ),
  ...Arr.map(
    duplicates(Arr.map(recipe.volumes, (volume) => volume.target)),
    (target) => `volumes: two volumes mount at ${target}`,
  ),
  ...(Arr.some(recipe.volumes, (volume) => volume.target === "/")
    ? ["volumes: a volume cannot mount at /"]
    : []),
  ...Arr.filterMap(recipe.wipe, (entry, index) =>
    Arr.some(recipe.volumes, (volume) => volume.name === entry.volume)
      ? Result.failVoid
      : Result.succeed(`wipe[${index}].volume: ${entry.volume} is not a declared volume`),
  ),
  ...Arr.filterMap(recipe.keyPatches, (patch, index) =>
    volumeOf(recipe.volumes, patch.target)?.relative === undefined ||
    volumeOf(recipe.volumes, patch.target)?.relative === ""
      ? Result.succeed(`keyPatches[${index}].target: must be a file inside a declared volume`)
      : Result.failVoid,
  ),
];

const portIssues = (recipe: Recipe) => [
  ...Arr.map(
    duplicates(Arr.map(recipe.ports, (port) => port.name)),
    (name) => `ports: ${name} is declared twice`,
  ),
  ...Arr.map(
    duplicates(Arr.map(recipe.ports, (port) => `${port.containerPort}/${port.protocol}`)),
    (port) => `ports: ${port} is declared twice`,
  ),
];

const consoleIssues = (recipe: Recipe) =>
  !recipe.runtime.console &&
  (recipe.lifecycle.save !== undefined || recipe.lifecycle.stop.length > 0)
    ? ["lifecycle: save and stop commands need runtime.console: true"]
    : [];

const semanticIssues = (recipe: Recipe): ReadonlyArray<string> => [
  ...volumeIssues(recipe),
  ...portIssues(recipe),
  ...consoleIssues(recipe),
  ...stepIssues(recipe, "install", recipe.install),
  ...stepIssues(recipe, "update", recipe.update ?? []),
  ...stepIssues(recipe, "reinstall", recipe.reinstall ?? []),
  ...Arr.filterMap(Record.toEntries(recipe.variables), ([name, variable]) =>
    variable.required && variable.default !== undefined
      ? Result.succeed(`variables.${name}: a required variable takes no default`)
      : Result.failVoid,
  ),
  ...Arr.filterMap(Record.toEntries(recipe.variables), ([name, variable]) =>
    variable.secret && variable.default !== undefined
      ? Result.succeed(`variables.${name}: ${SECRET_DEFAULT}`)
      : Result.failVoid,
  ),
];

const yamlOf = (text: string): Result.Result<unknown, RecipeInvalid> => {
  if (new TextEncoder().encode(text).length > MAX_RECIPE_BYTES) {
    return Result.fail(RecipeInvalid.make({ issues: [`larger than ${MAX_RECIPE_BYTES} bytes`] }));
  }
  const document = Yaml.parseDocument(text, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    return Result.fail(
      RecipeInvalid.make({ issues: Arr.map(document.errors, (error) => `yaml: ${error.message}`) }),
    );
  }
  return Result.try({
    try: (): unknown => document.toJS({ maxAliasCount: MAX_ALIASES }),
    catch: (error) =>
      RecipeInvalid.make({
        issues: [`yaml: ${error instanceof Error ? error.message : "unreadable"}`],
      }),
  });
};

// Secret defaults are forbidden because the recipe catalog is readable by all signed-in users.
const SECRET_DEFAULT =
  "secret variables cannot have defaults. Remove the default and set the value on each server.";

const hashOf = (recipe: Recipe) => `sha256:${Crypto.sha256Hex(canonicalJson(recipe))}`;

interface Issue {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
}

const STEP_LISTS = new Set<PropertyKey>(["install", "update", "reinstall"]);
const MISSING_KEY = "Missing key";
const EXCESS = "Expected no excess property";

const kindsAt = (raw: unknown, list: PropertyKey, index: PropertyKey): ReadonlyArray<string> => {
  const steps = typeof raw === "object" && raw !== null ? Reflect.get(raw, list) : undefined;
  const step: unknown = Arr.isArray(steps) ? steps[Number(index)] : undefined;
  return typeof step === "object" && step !== null
    ? Arr.filter(STEP_KINDS, (kind) => Reflect.has(step, kind))
    : [];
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
    if (own === undefined) return Result.succeed({ path: [list, index], message: ONE_KIND });
    return fromOtherMember(issue, own) ? Result.failVoid : Result.succeed(issue);
  });

const issueText = (issue: Issue) =>
  issue.path.length === 0 ? issue.message : `${pathText(issue.path)}: ${issue.message}`;

const schemaIssues = (raw: unknown, issue: SchemaIssue.Issue): ReadonlyArray<string> => {
  const flat = Arr.map(formatIssues(issue).issues, (entry) => ({
    path: Arr.map(entry.path ?? [], keyOf),
    message: entry.message,
  }));
  return Arr.dedupe(Arr.map(stepUnionIssues(raw, flat), issueText));
};

export const parse = (text: string): Result.Result<ParsedRecipe, RecipeInvalid> =>
  Result.flatMap(yamlOf(text), (raw) => {
    const decoded = decodeRecipe(raw);
    if (Result.isFailure(decoded)) {
      return Result.fail(RecipeInvalid.make({ issues: schemaIssues(raw, decoded.failure.issue) }));
    }
    const recipe = decoded.success;
    const issues = semanticIssues(recipe);
    return issues.length > 0
      ? Result.fail(RecipeInvalid.make({ issues }))
      : Result.succeed({ recipe, hash: hashOf(recipe) });
  });
