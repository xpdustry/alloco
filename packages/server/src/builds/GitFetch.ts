/** The `git-fetch` worker: it checks the commit out into `/work/src` with its history and tags. */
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
const COMMIT = /^alloco-commit (?<commit>[0-9a-f]{40}(?:[0-9a-f]{24})?)\s*$/u;

export interface Source {
  readonly id: Ids.BuildId;
  readonly repository: string;
  readonly ref: string;
  readonly context: string;
  readonly dockerfile: string;
}

/** `secret` is a token or `username:token`. Git sends it only to URLs under `url`. */
export interface Credential {
  readonly url: string;
  readonly secret: Redacted.Redacted<string>;
  readonly version: string;
}

const signIn = ({ url, secret, version }: Credential) => {
  const value = Redacted.value(secret);
  const colon = value.indexOf(":");
  return {
    ALLOCO_CREDENTIAL_URL: url,
    // The username GitHub and Gitea take with a token.
    GIT_USER: colon === -1 ? "x-access-token" : value.slice(0, colon),
    GIT_TOKEN: { secret: Redacted.make(value.slice(colon + 1)), version },
  };
};

export const fetchRequest = (
  source: Source,
  image: string,
  scratch: string,
  network: string,
  credential: Credential | undefined,
): StepDefinitions.StepWorkerRequest => ({
  kind: "git-fetch",
  image,
  entrypoint: ["/bin/sh", "-c"],
  command: [gitFetch, "git-fetch"],
  env: {
    ALLOCO_BUILD: source.id,
    ALLOCO_REPOSITORY: source.repository,
    ALLOCO_REF: source.ref,
    ALLOCO_CONTEXT: contextPath(source.context),
    ALLOCO_DOCKERFILE: source.dockerfile,
    ...(credential === undefined ? {} : signIn(credential)),
  },
  user: BUILDER_USER,
  mounts: [{ type: "folder", source: scratch, target: "/work" }],
  network: { mode: "bridge", network },
  ...(credential === undefined ? {} : { alsoSecret: [credential.secret] }),
});

export const commitOf = (logs: string) =>
  Option.flatMap(Arr.findLast(Str.split(logs, "\n"), Str.startsWith(COMMIT_PREFIX)), (line) =>
    Option.fromNullishOr(COMMIT.exec(line)?.groups?.["commit"]),
  );
