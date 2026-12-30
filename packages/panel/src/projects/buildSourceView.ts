import { Builds, Ids, type Sources } from "@alloco/contract";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { plainOutput } from "./buildLogBuffer.ts";

type Build = Builds.Build;

export const BUILD_STATES = {
  running: { label: "Building", variant: "info" },
  needs_attention: { label: "Needs attention", variant: "warning" },
  succeeded: { label: "Succeeded", variant: "success" },
  failed: { label: "Failed", variant: "destructive" },
  cancelled: { label: "Cancelled", variant: "secondary" },
} as const satisfies Record<
  Builds.BuildState,
  { readonly label: string; readonly variant: string }
>;

export const repositoryLabel = (repository: string) =>
  repository
    .replace(/^https:\/\//u, "")
    .replace(/\/$/u, "")
    .replace(/\.git$/u, "");

export const sourceName = (repository: string) =>
  repositoryLabel(repository).replace(/^github\.com\//u, "");

/** What a build is of. Without a repository, it is of a server's own Dockerfile. */
export const buildName = ({ repository }: Pick<Build, "repository">) =>
  repository === null ? "Dockerfile" : sourceName(repository);

export const shortCommit = (commit: string) => commit.slice(0, 7);

export const buildLabel = ({ repository, ref, commit }: Build) =>
  repository === null || ref === null
    ? "a Dockerfile"
    : `${repositoryLabel(repository)} @ ${ref}${commit === null ? "" : ` (${shortCommit(commit)})`}`;

export const dockerfileLabel = ({ context, dockerfile }: Pick<Build, "context" | "dockerfile">) => {
  const folder = context.trim().replace(/^\.\/|\/$/gu, "");
  const file = dockerfile.trim() || "Dockerfile";
  return folder === "." || folder === "" ? file : `${folder}/${file}`;
};

const REASON = /^(?:#\d+ (?:\d+(?:\.\d+)? )?)?ERROR: (.+)/iu;

export const failureReason = (error: string) => {
  const [first = "", ...tail] = plainOutput(error).trim().split(/\r?\n/u);
  if (first.endsWith(" could not be fetched."))
    return tail.find((line) => /^(?:fatal|remote): /iu.test(line)) ?? first;
  if (first !== "The build failed.") return first;
  return tail.flatMap((line) => REASON.exec(line)?.[1] ?? []).at(0) ?? first;
};

export const filterBuilds = (builds: ReadonlyArray<Build>, search: string) => {
  const needle = search.trim().toLowerCase();
  if (needle === "") return builds;
  return builds.filter((build) =>
    [
      build.repository,
      build.ref,
      build.commit,
      dockerfileLabel(build),
      BUILD_STATES[build.state].label,
      build.error,
    ].some((text) => text?.toLowerCase().includes(needle) === true),
  );
};

/** A build of a repository, which can run again on its own. */
type GitBuild = Build & Pick<Builds.BuildCreate, "repository" | "ref">;

export const isGitBuild = (build: Build): build is GitBuild =>
  build.repository !== null && build.ref !== null;

export const rebuildOf = (build: GitBuild): Builds.BuildCreate => ({
  repository: build.repository,
  ref: build.ref,
  context: build.context,
  dockerfile: build.dockerfile,
  ...(build.integrationId === null ? {} : { integrationId: build.integrationId }),
  ...(Object.keys(build.args).length === 0 ? {} : { argsFrom: build.id }),
});

export const BuildArgDraft = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  value: Schema.Redacted(Schema.String),
  secret: Schema.Boolean,
  /** The node keeps this secret's value, which it never tells. */
  kept: Schema.Boolean,
});
export type BuildArgDraft = typeof BuildArgDraft.Type;

export const BuildSourceDraft = Schema.Struct({
  repository: Schema.String,
  ref: Schema.String,
  context: Schema.String,
  dockerfile: Schema.String,
  integrationId: Schema.NullOr(Ids.IntegrationId),
  args: Schema.Array(BuildArgDraft),
});
export type BuildSourceDraft = typeof BuildSourceDraft.Type;

export const EMPTY_BUILD_SOURCE: BuildSourceDraft = {
  repository: "",
  ref: "main",
  context: "",
  dockerfile: "",
  integrationId: null,
  args: [],
};

/** The source a server follows, as the form starts from it. */
export const SavedBuildSource = Schema.Struct({
  draft: BuildSourceDraft,
  /** False when the arguments could not be read. They then stay as they are. */
  knowsArgs: Schema.Boolean,
});
export type SavedBuildSource = typeof SavedBuildSource.Type;

export const argDraftsOf = (args: Build["args"] | null): ReadonlyArray<BuildArgDraft> =>
  Object.entries(args ?? {}).map(([name, { value, secret }], index) => ({
    id: index + 1,
    name,
    value: Redacted.make(value ?? ""),
    secret,
    kept: secret,
  }));

export const savedBuildSource = (
  source: Sources.GitSource | typeof EMPTY_BUILD_SOURCE,
  args: Build["args"] | null,
): SavedBuildSource => ({
  draft: {
    repository: source.repository,
    ref: source.ref,
    context: source.context === "." ? "" : source.context,
    dockerfile: source.dockerfile === "Dockerfile" ? "" : source.dockerfile,
    integrationId: source.integrationId,
    args: argDraftsOf(args),
  },
  knowsArgs: args !== null,
});

export const addBuildArg = (args: ReadonlyArray<BuildArgDraft>): ReadonlyArray<BuildArgDraft> => [
  ...args,
  {
    id: Math.max(0, ...args.map(({ id }) => id)) + 1,
    name: "",
    value: Redacted.make(""),
    secret: false,
    kept: false,
  },
];

export const isBlankArg = ({ name, value }: BuildArgDraft) =>
  name.trim() === "" && Redacted.value(value) === "";

const isArgName = Schema.is(Builds.BuildArgName);
const isArgValue = Schema.is(Builds.BuildArgValue);
const isRepository = Schema.is(Builds.Repository);
const isRef = Schema.is(Builds.BuildRef);

interface BuildArgProblem {
  readonly field: "name" | "value";
  readonly message: string;
}

const argProblem = (
  arg: BuildArgDraft,
  earlier: ReadonlyArray<BuildArgDraft>,
): BuildArgProblem | null => {
  if (isBlankArg(arg)) return null;
  const name = arg.name.trim();
  const value = Redacted.value(arg.value);
  if (name === "") return { field: "name", message: "Name this argument." };
  if (!isArgName(name))
    return {
      field: "name",
      message:
        "Use letters, digits, and underscores, up to 128 characters. Do not start with a digit.",
    };
  if (earlier.some((other) => other.name.trim() === name))
    return { field: "name", message: "An argument with this name already exists." };
  if (arg.secret && !arg.kept && value === "")
    return { field: "value", message: "Enter a value for this secret." };
  return isArgValue(value)
    ? null
    : {
        field: "value",
        message: `Use up to ${Builds.MAX_BUILD_ARG_BYTES.toLocaleString("en")} bytes without null characters.`,
      };
};

export const buildArgProblems = (args: ReadonlyArray<BuildArgDraft>) =>
  args.map((arg, index) => argProblem(arg, args.slice(0, index)));

const hasTooManyArgs = (args: ReadonlyArray<BuildArgDraft>) =>
  args.filter((arg) => !isBlankArg(arg)).length > Builds.MAX_BUILD_ARGS;

export const isEveryArgValid = (args: ReadonlyArray<BuildArgDraft>) =>
  !hasTooManyArgs(args) && buildArgProblems(args).every((problem) => problem === null);

export const argsSummary = (args: ReadonlyArray<BuildArgDraft>) => {
  const named = args.filter(({ name }) => name.trim() !== "").length;
  return named === 0 ? "Build arguments" : `${named} build argument${named === 1 ? "" : "s"}`;
};

const leavesRepository = (path: string) => path.startsWith("/") || path.includes("..");

const pathProblem = (path: string) =>
  leavesRepository(path.trim())
    ? "Use a path relative to the repository root, without .. segments."
    : null;

export const buildSourceProblems = (draft: BuildSourceDraft) => {
  const repository = draft.repository.trim();
  const ref = draft.ref.trim();
  return {
    repository:
      repository === ""
        ? "Enter a repository URL to build."
        : isRepository(repository)
          ? null
          : "Use an https:// clone URL without credentials, query strings, or fragments.",
    ref:
      ref === ""
        ? "Enter a branch, tag, or full commit hash."
        : isRef(ref)
          ? null
          : "Enter a valid Git branch, tag, or full commit hash.",
    context: pathProblem(draft.context),
    dockerfile: pathProblem(draft.dockerfile),
    args: buildArgProblems(draft.args),
    tooManyArgs: hasTooManyArgs(draft.args),
  };
};

export const isBuildable = (draft: BuildSourceDraft) => {
  const { args, tooManyArgs, ...fields } = buildSourceProblems(draft);
  return (
    !tooManyArgs &&
    args.every((problem) => problem === null) &&
    Object.values(fields).every((problem) => problem === null)
  );
};

const withoutBlankArgs = (draft: BuildSourceDraft) => ({
  ...draft,
  args: draft.args.filter((arg) => !isBlankArg(arg)),
});

export const isBuildSourceEdited = (draft: BuildSourceDraft, saved = EMPTY_BUILD_SOURCE) =>
  !Equal.equals(withoutBlankArgs(draft), withoutBlankArgs(saved));

/** The arguments to send: what differs from the ones kept, with `null` for each one removed. */
export const changedArgs = (
  args: ReadonlyArray<BuildArgDraft>,
  kept: ReadonlyArray<BuildArgDraft>,
): Builds.BuildCreate["args"] => {
  const names = new Set(args.map(({ name }) => name.trim()));
  const changed = args.filter((arg) => !kept.some((each) => Equal.equals(each, arg)));
  const removed = kept.filter(({ name }) => !names.has(name));
  return changed.length + removed.length === 0
    ? undefined
    : Object.fromEntries([
        ...removed.map(({ name }) => [name, null] as const),
        ...changed.map(
          ({ name, value, secret }) =>
            [name.trim(), { value: Redacted.value(value), ...(secret ? { secret } : {}) }] as const,
        ),
      ]);
};

export const buildCreateOf = (
  draft: BuildSourceDraft,
  saved: SavedBuildSource | null = null,
): Builds.BuildCreate => {
  const args = changedArgs(withoutBlankArgs(draft).args, saved?.draft.args ?? []);
  return {
    repository: draft.repository.trim(),
    ref: draft.ref.trim(),
    context: draft.context.trim() || ".",
    dockerfile: draft.dockerfile.trim() || "Dockerfile",
    ...(draft.integrationId === null ? {} : { integrationId: draft.integrationId }),
    ...(args === undefined ? {} : { args }),
  };
};

export const recentRepositories = (builds: ReadonlyArray<Build>) =>
  builds
    .filter(isGitBuild)
    .filter(
      ({ repository }, index, builds) =>
        builds.findIndex((other) => other.repository === repository) === index,
    )
    .slice(0, 4);
