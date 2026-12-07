import type { Schemas } from "../api/client.ts";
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

export const repoLabel = (repository: string) =>
  repository
    .replace(/^https:\/\//u, "")
    .replace(/\.git$/u, "")
    .replace(/\/$/u, "");

export const shortCommit = (commit: string) => commit.slice(0, 7);

export const dockerfileLabel = (build: Pick<Build, "context" | "dockerfile">) =>
  build.context === "." || build.context === ""
    ? build.dockerfile
    : `${build.context.replace(/\/$/u, "")}/${build.dockerfile}`;

export const buildLabel = (build: Pick<Build, "repository" | "ref" | "commit">) =>
  `${repoLabel(build.repository)} @ ${build.ref}${build.commit === null ? "" : ` (${shortCommit(build.commit)})`}`;

export interface BuildForm {
  readonly repository: string;
  readonly ref: string;
  readonly context: string;
  readonly dockerfile: string;
  readonly integration: string;
}

export const EMPTY_BUILD: BuildForm = {
  repository: "",
  ref: "main",
  context: "",
  dockerfile: "",
  integration: "",
};

const climbs = (path: string) => path.startsWith("/") || path.includes("..");

export const buildFormProblem = (form: BuildForm): string | null => {
  const repository = form.repository.trim();
  if (repository === "") return "Enter a repository URL to build.";
  if (!/^https:\/\/[^/?#@\s]+(?:\/[^?#\s]*)?$/u.test(repository)) {
    return "Use an https:// clone URL without credentials, query strings, or fragments.";
  }
  const ref = form.ref.trim();
  if (ref === "") return "Enter a branch, tag, or full commit hash.";
  if (/[\s~^:?*[\\]/u.test(ref) || ref.startsWith("-") || ref.includes("..")) {
    return "Enter a valid Git branch, tag, or full commit hash.";
  }
  if (climbs(form.context.trim()) || climbs(form.dockerfile.trim())) {
    return "Paths must be relative to the repository root and cannot contain .. segments.";
  }
  return null;
};

export const buildCreateOf = (form: BuildForm): Schemas["BuildCreate"] => {
  const context = form.context.trim();
  const dockerfile = form.dockerfile.trim();
  return {
    repository: form.repository.trim(),
    ref: form.ref.trim(),
    ...(context === "" ? {} : { context }),
    ...(dockerfile === "" ? {} : { dockerfile }),
    ...(form.integration === "" ? {} : { integrationId: form.integration }),
  };
};
