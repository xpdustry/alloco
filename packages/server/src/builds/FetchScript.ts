/**
 * Builds the `git-fetch` worker request. Passes credentials via an env-backed git credential
 * helper scoped to the integration's URL (never in URLs, `.git/config`, or logs) and checks the
 * commit out into `/work/src` with its `.git`, history, tags and HTTPS submodules, so builds can
 * run `git rev-parse HEAD` and `git describe --tags`.
 */
import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";

import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import gitFetch from "#shell/git-fetch.sh" with { type: "text" };

import { BUILDER_USER, contextPath } from "./BuildKit.ts";

/** What `shell/git-fetch.sh` prints before the commit. */
export const COMMIT_PREFIX = "alloco-commit ";

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

export interface Source {
  readonly buildId: Ids.BuildId;
  readonly repository: string;
  readonly ref: string;
  readonly context: string;
  readonly dockerfile: string;
}

/** Git credential (`token` or `username:token`); defaults username to `x-access-token` for GitHub/Gitea. */
export interface Credential {
  /** Integration URL prefix the credential helper matches against. */
  readonly url: string;
  readonly secret: Redacted.Redacted<string>;
  readonly version: string;
}

const DEFAULT_USER = "x-access-token";

const split = (credential: Credential) => {
  const value = Redacted.value(credential.secret);
  const colon = value.indexOf(":");
  return colon === -1
    ? { user: DEFAULT_USER, token: value }
    : { user: value.slice(0, colon), token: value.slice(colon + 1) };
};

export const fetchRequest = (
  source: Source,
  image: string,
  scratch: string,
  network: string,
  credential: Credential | undefined,
): StepDefinitions.StepWorkerRequest => {
  const secret = credential === undefined ? undefined : split(credential);
  return {
    kind: "git-fetch",
    image,
    entrypoint: ["/bin/sh", "-c"],
    command: [gitFetch, "git-fetch"],
    env: {
      ALLOCO_BUILD: source.buildId,
      ALLOCO_REPOSITORY: source.repository,
      ALLOCO_REF: source.ref,
      ALLOCO_CONTEXT: contextPath(source.context),
      ALLOCO_DOCKERFILE: source.dockerfile,
      ...(credential === undefined || secret === undefined
        ? {}
        : {
            ALLOCO_CREDENTIAL_URL: credential.url,
            GIT_USER: secret.user,
            GIT_TOKEN: { secret: Redacted.make(secret.token), version: credential.version },
          }),
    },
    user: BUILDER_USER,
    mounts: [{ type: "folder", source: scratch, target: "/work" }],
    network: { mode: "bridge", network },
    redact:
      credential === undefined || secret === undefined
        ? []
        : [credential.secret, Redacted.make(secret.token)],
  };
};

export const commitOf = (logs: string) =>
  Option.filter(
    Option.map(Arr.findLast(Str.split(logs, "\n"), Str.startsWith(COMMIT_PREFIX)), (line) =>
      Str.trim(line.slice(COMMIT_PREFIX.length)),
    ),
    (commit) => COMMIT.test(commit),
  );
