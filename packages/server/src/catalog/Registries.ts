/**
 * Which credentials a registry call carries. An organisation's `registry` integration for the
 * registry Docker reads the reference as naming wins; Docker Hub falls back to the node's own
 * account; anything else goes anonymously. The daemon gets them per request (`X-Registry-Auth`)
 * and never keeps them.
 */
import { Ids, type System } from "@alloco/contract";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import { DOCKER_HUB } from "@alloco/core/images/ImageReference.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict, Invalid, type StoreFailure } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

const DOCKER_HUB_ALIASES = new Set([DOCKER_HUB, "index.docker.io", "registry-1.docker.io"]);

/** `host` as alloco keys registries: lowercase, with Docker Hub's aliases spelled `docker.io`. */
export const canonicalRegistry = (host: string): string => {
  const lower = host.toLowerCase();
  return DOCKER_HUB_ALIASES.has(lower) ? DOCKER_HUB : lower;
};

/** The registry the engine calls for `ref`, as alloco keys it. None when `ref` does not parse. */
export const registryOf = (ref: string): Option.Option<string> =>
  Result.match(ImageReference.parse(ref), {
    onSuccess: (parsed) => Option.some(canonicalRegistry(parsed.domain)),
    onFailure: () => Option.none(),
  });

/** What a registry call signs in with; the engine sends it as `X-Registry-Auth`. */
interface RegistryAuth {
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
  readonly serveraddress: string;
}

/** A stored account: its username and the sealed secret signing it in. */
interface Account {
  readonly username: string;
  readonly secret: Ids.SecretVersionId;
}

/**
 * The account a call to `registry` signs in with: the organisation's own for that registry, else
 * the node's Docker Hub account for Docker Hub, else none.
 */
export const select = <A>(
  registry: string,
  organisation: Option.Option<A>,
  dockerHub: Option.Option<A>,
): Option.Option<A> =>
  Option.orElse(organisation, () => (registry === DOCKER_HUB ? dockerHub : Option.none()));

const AccountRow = Schema.Struct({
  username: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Ids.SecretVersionId),
});

const accountOf = (row: Option.Option<typeof AccountRow.Type>): Option.Option<Account> =>
  Option.flatMap(row, (found) =>
    found.username === null || found.secret === null
      ? Option.none()
      : Option.some({ username: found.username, secret: found.secret }),
  );

const organisationAccount = (project: Ids.ProjectId, registry: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT i.username AS username, i.credential_secret_version_id AS secret
      FROM integration i JOIN project p ON p.organisation_id = i.organisation_id
      WHERE p.id = ${project} AND i.kind = 'registry' AND i.address = ${registry}
    `.pipe(Rows.oneOption(AccountRow), Effect.map(accountOf)),
  );

const RegistryAccountRow = Schema.Struct({
  registry: Schema.String,
  username: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Ids.SecretVersionId),
});

const organisationAccounts = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT i.address AS registry, i.username AS username,
        i.credential_secret_version_id AS secret
      FROM integration i JOIN project p ON p.organisation_id = i.organisation_id
      WHERE p.id = ${project} AND i.kind = 'registry'
    `.pipe(Rows.all(RegistryAccountRow)),
  );

const DockerHubRow = Schema.Struct({
  username: Schema.NullOr(Schema.String),
  secret: Schema.NullOr(Ids.SecretVersionId),
  revision: Schema.Int,
});

const readDockerHubRow = ReadSql.use((sql) =>
  sql`
    SELECT docker_hub_username AS username, docker_hub_secret_version_id AS secret,
      docker_hub_revision AS revision
    FROM installation WHERE singleton = 1
  `.pipe(Rows.one(DockerHubRow)),
);

/** The node's Docker Hub account as the API shows it: the token never leaves. */
export const readDockerHub = Effect.map(readDockerHubRow, (row): System.DockerHubCredential => ({
  username: row.username,
  hasCredential: row.secret !== null,
  revision: row.revision,
}));

interface Shape {
  /** The credentials a resolve or pull of `ref` for `project`'s organisation carries, if any. */
  readonly authFor: (
    project: Ids.ProjectId,
    ref: string,
  ) => Effect.Effect<RegistryAuth | undefined, StoreFailure>;
  /**
   * Every account a pull for `project`'s organisation may sign in with, by registry: its own,
   * plus the node's Docker Hub account where it has none for Docker Hub. A build hands BuildKit
   * them all, as it cannot know which registries a Dockerfile calls.
   */
  readonly authsFor: (
    project: Ids.ProjectId,
  ) => Effect.Effect<Readonly<Record<string, RegistryAuth>>, StoreFailure>;
  /** Saves the node's Docker Hub account a caller read at `revision`, inside its commit. */
  readonly writeDockerHub: (
    edit: System.DockerHubCredentialUpdate,
    now: number,
  ) => Effect.Effect<
    System.DockerHubCredential,
    StoreFailure | SqlError.SqlError | Conflict | Invalid,
    Tx
  >;
}

export class Registries extends Context.Service<Registries, Shape>()("alloco/catalog/Registries") {}

const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;

  const authFor: Shape["authFor"] = Effect.fn("Registries.authFor")(function* (project, ref) {
    // The daemon would call a registry alloco cannot name: it goes there anonymously.
    const parsed = registryOf(ref);
    if (Option.isNone(parsed)) return undefined;
    const registry = parsed.value;
    const { organisation, dockerHub } = yield* readDb.read(
      Effect.all(
        {
          organisation: organisationAccount(project, registry),
          dockerHub: Effect.map(readDockerHubRow, (row) => accountOf(Option.some(row))),
        },
        { concurrency: 1 },
      ),
    );
    const chosen = select(registry, organisation, dockerHub);
    if (Option.isNone(chosen)) return undefined;
    // A secret that no longer opens is a broken node, not a registry refusal.
    const password = yield* Effect.orDie(secrets.decryptVersion(chosen.value.secret));
    const auth: RegistryAuth = {
      username: chosen.value.username,
      password,
      serveraddress: registry,
    };
    return auth;
  });

  const authsFor: Shape["authsFor"] = Effect.fn("Registries.authsFor")(function* (project) {
    const { organisation, dockerHub } = yield* readDb.read(
      Effect.all(
        {
          organisation: organisationAccounts(project),
          dockerHub: Effect.map(readDockerHubRow, (row) => accountOf(Option.some(row))),
        },
        { concurrency: 1 },
      ),
    );
    const accounts = new Map<string, Account>();
    for (const row of organisation) {
      const account = accountOf(Option.some(row));
      if (Option.isSome(account)) accounts.set(row.registry, account.value);
    }
    const hub = select(DOCKER_HUB, Option.fromNullishOr(accounts.get(DOCKER_HUB)), dockerHub);
    if (Option.isSome(hub)) accounts.set(DOCKER_HUB, hub.value);
    const auths = yield* Effect.forEach(
      accounts,
      ([registry, account]) =>
        // A secret that no longer opens is a broken node, not a registry refusal.
        Effect.map(Effect.orDie(secrets.decryptVersion(account.secret)), (password) => {
          const auth: RegistryAuth = {
            username: account.username,
            password,
            serveraddress: registry,
          };
          return [registry, auth] as const;
        }),
      { concurrency: 1 },
    );
    return Object.fromEntries(auths);
  });

  const writeDockerHub: Shape["writeDockerHub"] = Effect.fn("Registries.writeDockerHub")(
    function* (edit, now) {
      const sql = yield* WriteSql;
      const current = yield* readDockerHubRow;
      if (current.revision !== edit.revision) {
        return yield* Conflict.make({
          code: "stale_revision",
          detail: `The Docker Hub account changed since revision ${edit.revision}. Reload and retry.`,
        });
      }
      const username = edit.username === null ? null : edit.username.trim();
      if (username === "" || (username !== null && /\s/u.test(username))) {
        return yield* Invalid.make({
          code: "invalid_integration",
          detail: "The username cannot be blank or hold spaces.",
        });
      }
      const credential = edit.credential;
      if (credential !== undefined && (credential === "" || /\s/u.test(credential))) {
        return yield* Invalid.make({
          code: "invalid_integration",
          detail: "The token cannot be blank or hold spaces.",
        });
      }
      const secret =
        username === null
          ? null
          : credential === undefined
            ? current.secret
            : yield* secrets.createVersion({
                scope: "node",
                keyName: `registry:${DOCKER_HUB}`,
                plaintext: Redacted.make(credential),
              });
      if (username !== null && secret === null) {
        return yield* Invalid.make({
          code: "invalid_integration",
          detail: "Send the account's token with its username.",
        });
      }
      yield* sql`
        UPDATE installation
        SET docker_hub_username = ${username}, docker_hub_secret_version_id = ${secret},
          docker_hub_revision = docker_hub_revision + 1, updated_at = ${now}
        WHERE singleton = 1
      `;
      return yield* readDockerHub;
    },
  );

  return Registries.of({ authFor, authsFor, writeDockerHub });
});

export const layer = Layer.effect(Registries, make);
