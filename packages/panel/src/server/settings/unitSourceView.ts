import { Builds, Catalog, type Sources } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { failureReason, shortCommit } from "../../projects/buildSourceView.ts";
import type { IconName } from "../../ui/Icons.ts";

const isImageName = Schema.is(Catalog.ImageName);

export const imageProblem = (image: string) =>
  !/\s/u.test(image.trim()) && isImageName(image.trim())
    ? null
    : "Enter an image without spaces, such as ghcr.io/acme/web:2.";

const isDockerfile = Schema.is(Builds.DockerfileContent);

export const dockerfileProblem = (content: string) => {
  if (content.trim() === "") return "Enter a Dockerfile to build.";
  return isDockerfile(content) ? null : "Use up to 64 KiB of text without null characters.";
};

const FROM = /^[ \t]*FROM[ \t]+(?:--\S+[ \t]+)*(\S+)/gimu;

/** The image the last stage of a Dockerfile starts from. */
export const baseImageOf = (content: string) => [...content.matchAll(FROM)].at(-1)?.[1] ?? null;

/** An image named by its digest never changes, so there is no newer one to fetch. */
const isPinned = (image: string) => image.includes("@");

export const shortDigest = (digest: string) => {
  const bare = digest.slice(digest.lastIndexOf("@") + 1);
  const [algorithm, hash = bare] = bare.split(":");
  return hash.length > 16 ? `${algorithm}:${hash.slice(0, 12)}…${hash.slice(-4)}` : bare;
};

const isDeploying = (deploy: Sources.UnitDeploy | null) =>
  deploy !== null && ["waiting", "building", "deploying", "watching"].includes(deploy.state);

export const releaseName = ({ image, imageDigest, buildId, ref, commit }: Sources.UnitRelease) => {
  if (ref === null && buildId !== null) return `Dockerfile (${shortDigest(imageDigest)})`;
  if (ref === null) return isPinned(image) ? shortDigest(imageDigest) : image;
  if (commit === null) return ref;
  return commit === ref ? shortCommit(commit) : `${ref} (${shortCommit(commit)})`;
};

interface DeployAction {
  readonly label: string;
  readonly icon: IconName;
  readonly tip?: string;
  readonly runs: boolean;
}

/** What the header offers for the image of a server that does not follow a recipe. */
export const deployActionOf = (
  unit: Catalog.Unit,
  deploy: Sources.UnitDeploy | null,
  source: Sources.UnitSource | null,
): DeployAction | null => {
  const process = unit.config?.process ?? null;
  if (process === null || unit.recipeId !== null) return null;
  if (isDeploying(deploy)) {
    return {
      label:
        deploy?.state === "watching"
          ? "Watching…"
          : deploy?.buildId === null
            ? "Deploying…"
            : "Building…",
      icon: deploy?.state === "watching" ? "pulse" : "hammer",
      runs: true,
    };
  }
  if (process.buildId !== null && source?.kind === "dockerfile") {
    return {
      label: "Rebuild",
      icon: "hammer",
      tip: "Builds the Dockerfile again, then restarts the server with it.",
      runs: false,
    };
  }
  if (process.buildId !== null) {
    return {
      label: "Deploy latest",
      icon: "hammer",
      tip: "Builds the newest commit, then restarts the server with it.",
      runs: false,
    };
  }
  return isPinned(process.image)
    ? null
    : {
        label: "Update",
        icon: "refresh",
        tip: "Checks for a newer image and restarts the server if there is one.",
        runs: false,
      };
};

/** Why the last deploy is not on the server, until a later image is. */
export const troubleOf = (
  { deploy, current }: Pick<Sources.UnitSourceView, "deploy" | "current">,
  name: string,
) => {
  if (deploy?.state === "needs_attention") {
    return {
      text: "This deploy stopped partway and needs a decision.",
      after: "Review it in Activity, under Operations.",
    };
  }
  if (deploy?.state !== "failed") return null;
  const reaches = (at: DateTime.Utc | null) =>
    current !== null && at !== null && DateTime.isGreaterThanOrEqualTo(current.deployedAt, at);
  const landed = reaches(deploy.startedAt);
  if (landed && reaches(deploy.finishedAt)) return null;
  // What became of the server follows why the image failed, but for the backups' IDs.
  const said = (deploy.error ?? "").split("\n").slice(1);
  const became = said.filter((line) => line !== "" && !line.startsWith("Safety backups:"));
  const stayed = `The new image is on ${name}, but the restart did not finish.`;
  return {
    text: deploy.error === null ? "The deploy failed." : failureReason(deploy.error),
    after: landed ? (became.length > 0 ? became.join(" ") : stayed) : `Nothing changed on ${name}.`,
  };
};
