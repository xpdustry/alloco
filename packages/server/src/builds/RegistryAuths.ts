/**
 * Every registry credential a build may sign its pulls in with, by registry host, and the Docker
 * config that hands them to `buildctl`, which picks one per registry it calls.
 */
import type { Ids } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { Registries } from "#catalog/Registries.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";

/** What a registry call signs in with. */
export interface RegistryAuth {
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
}

/** Credentials by registry host as alloco keys it (`docker.io` for Docker Hub). */
export type ByHost = Readonly<Record<string, RegistryAuth>>;

/**
 * Docker's config keys Docker Hub by its v1 index URL, and BuildKit's auth provider looks
 * `registry-1.docker.io` up under that key; every other registry is keyed by its host.
 */
const DOCKER_HUB_KEY = "https://index.docker.io/v1/";

const keyOf = (host: string) => (host === "docker.io" ? DOCKER_HUB_KEY : host);

const encodedOf = (auth: RegistryAuth) =>
  Buffer.from(`${auth.username}:${Redacted.value(auth.password)}`).toString("base64");

/** The `$DOCKER_CONFIG/config.json` signing each of `auths` in at its registry. */
export const dockerConfig = (auths: ByHost): Redacted.Redacted<string> =>
  Redacted.make(
    canonicalJson({
      auths: Object.fromEntries(
        Arr.map(Object.entries(auths), ([host, auth]) => [keyOf(host), { auth: encodedOf(auth) }]),
      ),
    }),
  );

/** Each value of `auths` a log could show: passwords and the encoded pairs carrying them. */
export const redactions = (auths: ByHost) =>
  Arr.flatMap(Object.values(auths), (auth) => [auth.password, Redacted.make(encodedOf(auth))]);

interface Shape {
  /**
   * Every credential a build in `project` may pull with: its organisation's, one per registry,
   * and the node's Docker Hub account where the organisation has none for `docker.io`.
   */
  readonly authsFor: (project: Ids.ProjectId) => Effect.Effect<ByHost, StoreFailure>;
}

export class RegistryAuths extends Context.Service<RegistryAuths, Shape>()(
  "alloco/builds/RegistryAuths",
) {}

/** Reads them from the catalog: the organisation's registry integrations and the node's Docker Hub. */
const make = Effect.map(Registries, (registries) =>
  RegistryAuths.of({ authsFor: registries.authsFor }),
);

export const layer = Layer.effect(RegistryAuths, make);
