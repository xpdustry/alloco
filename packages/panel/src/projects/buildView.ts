import { OperationSteps } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { stripAnsi } from "../console/ansi.ts";
import type { BadgeTone } from "../ui/Badge.tsx";

type Build = Schemas["Build"];

export const BUILD_STATES: Readonly<
  Record<Schemas["BuildState"], { readonly label: string; readonly tone: BadgeTone }>
> = {
  running: { label: "Building", tone: "info" },
  needs_attention: { label: "Needs attention", tone: "warning" },
  succeeded: { label: "Succeeded", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

const STAGES: Readonly<Record<string, string>> = {
  [OperationSteps.BUILD.prepare]: "Preparing",
  [OperationSteps.BUILD.fetch]: "Fetching",
  [OperationSteps.BUILD.build]: "Building",
  [OperationSteps.BUILD.load]: "Loading",
  [OperationSteps.BUILD.cleanup]: "Finishing",
};

/** Every word a running build can show, so the widest holds its place while they change. */
export const STAGE_WORDS: ReadonlyArray<string> = ["Queued", ...Object.values(STAGES)];

const UNFINISHED: ReadonlySet<Schemas["StepState"]> = new Set([
  "waiting",
  "running",
  "needs_attention",
]);

/**
 * What a running build is doing, from its operation's steps: queued until one starts, then the
 * first one left to finish, so the word moves on between steps. "Building" while they are unknown;
 * once a step failed or was cancelled, only cleaning up is left.
 */
export const stageOf = (
  steps: ReadonlyArray<Pick<Schemas["OperationStep"], "tag" | "state">> | undefined,
) => {
  if (steps === undefined || steps.length === 0) return BUILD_STATES.running.label;
  if (steps.some((step) => step.state === "failed" || step.state === "cancelled")) {
    return "Finishing";
  }
  if (steps.every((step) => step.state === "waiting")) return "Queued";
  const step = steps.find((each) => UNFINISHED.has(each.state));
  return step === undefined ? "Finishing" : (STAGES[step.tag] ?? BUILD_STATES.running.label);
};

export const repoLabel = (repository: string) =>
  repository
    .replace(/^https:\/\//u, "")
    .replace(/\/$/u, "")
    .replace(/\.git$/u, "");

/** A generic worker failure may be followed by the BuildKit log tail. */
export const failureReason = (error: string) => {
  const [first, ...tail] = stripAnsi(error).trim().split(/\r?\n/u);
  if (!first) return "";
  if (first.endsWith(" could not be fetched.")) {
    return tail.find((line) => /^(?:fatal|remote): /iu.test(line)) ?? first;
  }
  if (first !== "The build failed.") return first;
  const prefix = /^(?:#\d+ (?:\d+(?:\.\d+)? )?)?ERROR: (.+)/iu;
  for (const line of tail) {
    const reason = prefix.exec(line)?.[1];
    if (reason) return reason;
  }
  return first;
};

export const sourceName = (repository: string) =>
  repoLabel(repository).replace(/^github\.com\//u, "");

export const shortCommit = (commit: string) => commit.slice(0, 7);

export const dockerfileLabel = (build: Pick<Build, "context" | "dockerfile">) =>
  build.context === "." || build.context === ""
    ? build.dockerfile
    : `${build.context.replace(/\/$/u, "")}/${build.dockerfile}`;

export const filteredBuilds = (builds: ReadonlyArray<Build>, query: string) => {
  const term = query.trim().toLowerCase();
  if (!term) return builds;
  return builds.filter((build) =>
    [
      build.repository,
      build.ref,
      build.commit,
      dockerfileLabel(build),
      BUILD_STATES[build.state].label,
      build.error,
      !build.imageAvailable && build.state === "succeeded" ? "Image pruned" : null,
    ].some((value) => value?.toLowerCase().includes(term)),
  );
};

/** How many arguments a build took, and how many of them were secret: "5 (2 secret)". */
export const argsCount = (args: Build["args"]) => {
  const all = Object.values(args);
  const secret = all.filter((arg) => arg.secret).length;
  return secret === 0 ? String(all.length) : `${all.length} (${secret} secret)`;
};

/** A new build from the same source and arguments; the node reuses secret values from `argsFrom`. */
export const rebuildOf = (build: Build): Schemas["BuildCreate"] => ({
  repository: build.repository,
  ref: build.ref,
  context: build.context,
  dockerfile: build.dockerfile,
  ...(build.integrationId === null ? {} : { integrationId: build.integrationId }),
  ...(Object.keys(build.args).length === 0 ? {} : { argsFrom: build.id }),
});

export const buildLabel = (build: Pick<Build, "repository" | "ref" | "commit">) =>
  `${repoLabel(build.repository)} @ ${build.ref}${build.commit === null ? "" : ` (${shortCommit(build.commit)})`}`;

/**
 * One build argument row; `secret` ones go to BuildKit as secrets and are never shown again. `id`
 * keys the row, so a removed row's revealed secret input never carries over to the next one.
 */
export interface ArgDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly secret: boolean;
}

let nextArg = 0;

export const addArg = (args: ReadonlyArray<ArgDraft>): ReadonlyArray<ArgDraft> => [
  ...args,
  { id: nextArg++, name: "", value: "", secret: false },
];

export const changeArg = (
  args: ReadonlyArray<ArgDraft>,
  changed: ArgDraft,
): ReadonlyArray<ArgDraft> => args.map((arg) => (arg.id === changed.id ? changed : arg));

export const removeArg = (args: ReadonlyArray<ArgDraft>, id: number): ReadonlyArray<ArgDraft> =>
  args.filter((arg) => arg.id !== id);

const isBlank = (arg: ArgDraft) => arg.name.trim() === "" && arg.value === "";

/** Rows that will be sent: blank ones are left out, so they do not count toward MAX_ARGS. */
export const filledArgs = (args: ReadonlyArray<ArgDraft>) =>
  args.filter((arg) => !isBlank(arg)).length;

export interface BuildForm {
  readonly repository: string;
  readonly ref: string;
  readonly context: string;
  readonly dockerfile: string;
  readonly integration: string;
  readonly args: ReadonlyArray<ArgDraft>;
}

export const EMPTY_BUILD: BuildForm = {
  repository: "",
  ref: "main",
  context: "",
  dockerfile: "",
  integration: "",
  args: [],
};

/** Mirrors the contract's `BuildArgName`, `MAX_BUILD_ARGS` and `MAX_BUILD_ARG_BYTES`. */
const ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
export const MAX_ARGS = 32;
const MAX_ARG_BYTES = 4096;
const utf8 = new TextEncoder();

/** The input an argument row's problem belongs to, and what to fix there. */
export interface ArgProblem {
  readonly field: "name" | "value";
  readonly message: string;
}

const nameProblem = (name: string, earlier: ReadonlyArray<ArgDraft>): string | null => {
  if (name.length > 128) return "Must be 128 characters or fewer.";
  if (!ARG_NAME.test(name)) {
    return "Use letters, digits, and underscores, and do not start with a digit.";
  }
  if (earlier.some((other) => other.name.trim() === name)) {
    return "An argument with this name already exists.";
  }
  return null;
};

const valueProblem = (arg: ArgDraft): string | null => {
  if (arg.value.includes("\0")) return "Cannot contain null characters.";
  if (utf8.encode(arg.value).length > MAX_ARG_BYTES)
    return `Must be ${MAX_ARG_BYTES.toLocaleString("en")} bytes or fewer.`;
  if (arg.secret && arg.value === "") return "Enter a value for this secret.";
  return null;
};

/** Each argument row's problem, `null` when it is fine; a blank row is left out, not wrong. */
const argProblems = (args: ReadonlyArray<ArgDraft>): ReadonlyArray<ArgProblem | null> =>
  args.map((arg, index) => {
    const name = arg.name.trim();
    if (name === "") {
      return arg.value === "" ? null : { field: "name", message: "Name this argument." };
    }
    const named = nameProblem(name, args.slice(0, index));
    if (named !== null) return { field: "name", message: named };
    const valued = valueProblem(arg);
    return valued === null ? null : { field: "value", message: valued };
  });

const climbs = (path: string) => path.startsWith("/") || path.includes("..");

export type BuildProblems = Readonly<
  Record<Exclude<keyof BuildForm, "integration" | "args">, string | null>
> & { readonly args: ReadonlyArray<ArgProblem | null> };

const repositoryProblem = (repository: string) => {
  if (repository === "") return "Enter a repository URL to build.";
  if (!/^https:\/\/[^/?#@\s]+(?:\/[^?#\s]*)?$/u.test(repository)) {
    return "Use an https:// clone URL without credentials, query strings, or fragments.";
  }
  return null;
};

const refProblem = (ref: string) => {
  if (ref === "") return "Enter a branch, tag, or full commit hash.";
  if (/[\s~^:?*[\\]/u.test(ref) || ref.startsWith("-") || ref.includes("..")) {
    return "Enter a valid Git branch, tag, or full commit hash.";
  }
  return null;
};

const pathProblem = (path: string) =>
  climbs(path) ? "Use a path relative to the repository root, without .. segments." : null;

/** Each field's problem, so the dialog shows it on that field's input. */
export const buildFormProblems = (form: BuildForm): BuildProblems => ({
  repository: repositoryProblem(form.repository.trim()),
  ref: refProblem(form.ref.trim()),
  context: pathProblem(form.context.trim()),
  dockerfile: pathProblem(form.dockerfile.trim()),
  args: argProblems(form.args),
});

export const isBuildable = ({ args, ...fields }: BuildProblems) =>
  Object.values(fields).every((problem) => problem === null) &&
  args.every((problem) => problem === null);

const argsOf = (args: ReadonlyArray<ArgDraft>): Schemas["BuildCreate"]["args"] => {
  const named = args.filter((arg) => arg.name.trim() !== "");
  if (named.length === 0) return undefined;
  return Object.fromEntries(
    named.map((arg) => [
      arg.name.trim(),
      arg.secret ? { value: arg.value, secret: true } : { value: arg.value },
    ]),
  );
};

export const buildCreateOf = (form: BuildForm): Schemas["BuildCreate"] => {
  const context = form.context.trim();
  const dockerfile = form.dockerfile.trim();
  const args = argsOf(form.args);
  return {
    repository: form.repository.trim(),
    ref: form.ref.trim(),
    ...(context === "" ? {} : { context }),
    ...(dockerfile === "" ? {} : { dockerfile }),
    ...(form.integration === "" ? {} : { integrationId: form.integration }),
    ...(args === undefined ? {} : { args }),
  };
};
