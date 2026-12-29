/**
 * Which account a registry call signs in with: the organisation's `registry` integration for that
 * registry, else the node's own account for Docker Hub, else none. The engine gets it with each
 * request and never keeps it.
 */
import { Ids, type System } from "@alloco/contract";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import { DOCKER_HUB } from "@alloco/core/images/ImageReference.ts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Writes from "#access/Writes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

const DOCKER_HUB_ALIASES = new Set([DOCKER_HUB, "index.docker.io", "registry-1.docker.io"]);

/** `host` as alloco keys registries: lowercase, with Docker Hub's aliases spelled `docker.io`. */
export const canonicalRegistry = (host: string): string => {
  const lower = host.toLowerCase();
  return DOCKER_HUB_ALIASES.has(lower) ? DOCKER_HUB : lower;
};

/** What a registry call signs in with; the engine sends it as `X-Registry-Auth`. */
interface RegistryAuth {
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
  readonly serveraddress: string;
}

const AccountRow = Schema.Struct({
  registry: Schema.String,
  username: Schema.String,
  secret: Ids.SecretVersionId,
});

/** The account of each registry `project`'s organisation can sign in to, its own before the node's. */
const accountsOf = Effect.fn("Registries.accountsOf")(function* (project: Ids.ProjectId) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT ${DOCKER_HUB} AS registry, docker_hub_username AS username,
      docker_hub_secret_version_id AS secret, 0 AS own
    FROM installation WHERE username IS NOT NULL AND secret IS NOT NULL
    UNION ALL
    SELECT i.address, i.username, i.credential_secret_version_id, 1
    FROM integration i JOIN project p ON p.organisation_id = i.organisation_id
    WHERE p.id = ${project} AND i.kind = 'registry' AND i.credential_secret_version_id IS NOT NULL
    ORDER BY own
  `.pipe(Rows.all(AccountRow));
  return new Map(rows.map((row) => [row.registry, row]));
});

const DockerHubRow = Schema.Struct({
  username: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Ids.SecretVersionId),
  revision: Schema.Int,
});

const dockerHub = ReadSql.use((sql) =>
  sql`
    SELECT docker_hub_username AS username, docker_hub_secret_version_id AS secret,
      docker_hub_revision AS revision
    FROM installation
  `.pipe(Rows.one(DockerHubRow)),
);

/** The node's Docker Hub account as the API shows it: the token never leaves. */
export const readDockerHub = Effect.map(
  dockerHub,
  ({ revision, secret, username }): System.DockerHubCredential => ({
    username,
    hasCredential: secret !== null,
    revision,
  }),
);

const invalid = (detail: string) => Invalid.make({ code: "invalid_integration", detail });

export const Registries = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;

  const open = ({ registry, secret, username }: typeof AccountRow.Type) =>
    // A secret that no longer opens is a broken node, not a registry refusal.
    Effect.map(Effect.orDie(secrets.decryptVersion(secret)), (password): RegistryAuth => ({
      username,
      password,
      serveraddress: registry,
    }));

  /** What a resolve or pull of `ref` for `project` signs in with, if anything. */
  const authFor = Effect.fn("Registries.authFor")(function* (project: Ids.ProjectId, ref: string) {
    const parsed = ImageReference.parse(ref);
    if (Result.isFailure(parsed)) return undefined;
    const accounts = yield* readDb.read(accountsOf(project));
    const account = accounts.get(canonicalRegistry(parsed.success.domain));
    return account === undefined ? undefined : yield* open(account);
  });

  /** Every account by registry: a build cannot know which ones its Dockerfile calls. */
  const authsFor = Effect.fn("Registries.authsFor")(function* (project: Ids.ProjectId) {
    const accounts = yield* readDb.read(accountsOf(project));
    const auths = yield* Effect.forEach(accounts.values(), open, { concurrency: 1 });
    return Object.fromEntries(auths.map((auth) => [auth.serveraddress, auth]));
  });

  /** Saves the node's Docker Hub account a caller read at `revision`, inside its commit. */
  const writeDockerHub = Effect.fn("Registries.writeDockerHub")(function* (
    { credential, revision, username: given }: System.DockerHubCredentialUpdate,
    now: number,
  ) {
    const sql = yield* WriteSql;
    const current = yield* dockerHub;
    if (current.revision !== revision) {
      return yield* Writes.stale("The Docker Hub account", revision);
    }
    const username = given?.trim() ?? null;
    if ([username, credential].some((text) => typeof text === "string" && /^$|\s/u.test(text))) {
      return yield* invalid("The username and the token cannot be blank or hold spaces.");
    }
    const isKept = username === null || credential === undefined;
    const sealed = isKept
      ? current.secret
      : yield* secrets.createVersion({
          scope: "node",
          keyName: `registry:${DOCKER_HUB}`,
          plaintext: Redacted.make(credential),
        });
    if (username !== null && sealed === null) {
      return yield* invalid("Send the account's token with its username.");
    }
    yield* sql`
      UPDATE installation
      SET docker_hub_username = ${username},
        docker_hub_secret_version_id = ${username === null ? null : sealed},
        docker_hub_revision = docker_hub_revision + 1, updated_at = ${now}
    `;
    return yield* readDockerHub;
  });

  return { authFor, authsFor, writeDockerHub };
});
