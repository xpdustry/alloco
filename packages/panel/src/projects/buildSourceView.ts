import { Builds, Ids } from "@alloco/contract";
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

export const shortCommit = (commit: string) => commit.slice(0, 7);

export const buildLabel = ({ repository, ref, commit }: Build) =>
  `${repositoryLabel(repository)} @ ${ref}${commit === null ? "" : ` (${shortCommit(commit)})`}`;

export const dockerfileLabel = ({ context, dockerfile }: Pick<Build, "context" | "dockerfile">) =>
  context === "." || context === "" ? dockerfile : `${context.replace(/\/$/u, "")}/${dockerfile}`;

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

export const rebuildOf = (build: Build): Builds.BuildCreate => ({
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

export const addBuildArg = (args: ReadonlyArray<BuildArgDraft>): ReadonlyArray<BuildArgDraft> => [
  ...args,
  {
    id: Math.max(0, ...args.map(({ id }) => id)) + 1,
    name: "",
    value: Redacted.make(""),
    secret: false,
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
  if (arg.secret && value === "")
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
    tooManyArgs: draft.args.filter((arg) => !isBlankArg(arg)).length > Builds.MAX_BUILD_ARGS,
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

export const isBuildSourceEdited = (draft: BuildSourceDraft) =>
  draft.repository !== EMPTY_BUILD_SOURCE.repository ||
  draft.ref !== EMPTY_BUILD_SOURCE.ref ||
  draft.context !== "" ||
  draft.dockerfile !== "" ||
  draft.integrationId !== null ||
  !draft.args.every(isBlankArg);

export const buildCreateOf = (draft: BuildSourceDraft): Builds.BuildCreate => {
  const context = draft.context.trim();
  const dockerfile = draft.dockerfile.trim();
  const args = draft.args.filter((arg) => !isBlankArg(arg));
  return {
    repository: draft.repository.trim(),
    ref: draft.ref.trim(),
    ...(context === "" ? {} : { context }),
    ...(dockerfile === "" ? {} : { dockerfile }),
    ...(draft.integrationId === null ? {} : { integrationId: draft.integrationId }),
    ...(args.length === 0
      ? {}
      : {
          args: Object.fromEntries(
            args.map(({ name, value, secret }) => [
              name.trim(),
              { value: Redacted.value(value), ...(secret ? { secret } : {}) },
            ]),
          ),
        }),
  };
};

export const recentRepositories = (builds: ReadonlyArray<Build>) =>
  builds
    .filter(
      ({ repository }, index) =>
        builds.findIndex((other) => other.repository === repository) === index,
    )
    .slice(0, 4);
