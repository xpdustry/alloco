import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";

import { type CommitFailure, CommitCoordinator } from "./Commit.ts";
import { type SecretDecryptError, SecretNotFound, type StoreFailure } from "./Errors.ts";
import { KeyRing } from "./KeyRing.ts";
import { ReadDb } from "./ReadDb.ts";
import * as Rows from "./Rows.ts";

export type SecretScope = "node" | `org:${Ids.OrgId}`;

interface Shape {
  /** Seals `plaintext` into a new immutable `scv_` row inside the caller's write transaction. */
  readonly createVersion: (input: {
    readonly scope: SecretScope;
    readonly keyName: string;
    readonly plaintext: Redacted.Redacted<string>;
  }) => Effect.Effect<Ids.SecretVersionId, SqlError.SqlError, SqlClient.SqlClient>;
  readonly decryptVersion: (
    id: Ids.SecretVersionId,
  ) => Effect.Effect<Redacted.Redacted<string>, SecretNotFound | SecretDecryptError | StoreFailure>;
  /** Deletes secret versions unreferenced by `active_secret_refs` and older than `UNREFERENCED_GRACE_MS`. */
  readonly purgeUnreferenced: Effect.Effect<ReadonlyArray<string>, CommitFailure>;
}

// Grace period prevents purging a version sealed before its referencing write commits.
const UNREFERENCED_GRACE_MS = 24 * 60 * 60 * 1000;

export class Secrets extends Context.Service<Secrets, Shape>()("alloco/store/Secrets") {}

const TABLE = "secret_versions";
const DIGEST_DOMAIN = "secret-value";

const SealedRow = Schema.Struct({
  scope: Schema.String,
  key_name: Schema.String,
  envelope: Schema.Uint8Array,
});

const make = Effect.gen(function* () {
  const keyRing = yield* KeyRing;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;

  const digest = (plaintext: Redacted.Redacted<string>) => keyRing.hmac(DIGEST_DOMAIN, plaintext);

  const createVersion: Shape["createVersion"] = Effect.fn("Secrets.createVersion")(
    function* (input) {
      const sql = yield* SqlClient.SqlClient;
      const id = yield* Ids.make("scv");
      const now = yield* Clock.currentTimeMillis;
      const envelope = yield* keyRing.seal(
        { table: TABLE, rowId: id, scope: input.scope, keyName: input.keyName },
        input.plaintext,
      );
      yield* sql`
        INSERT INTO secret_versions (id, scope, key_name, envelope, digest, created_at)
        VALUES (${id}, ${input.scope}, ${input.keyName}, ${envelope},
          ${yield* digest(input.plaintext)}, ${now})
      `;
      return id;
    },
  );

  const decryptVersion: Shape["decryptVersion"] = Effect.fn("Secrets.decryptVersion")(
    function* (id) {
      const row = yield* readDb.read(
        SqlClient.SqlClient.use(
          (sql) => sql`SELECT scope, key_name, envelope FROM secret_versions WHERE id = ${id}`,
        ).pipe(Rows.oneOr(SealedRow, () => SecretNotFound.make({ secretVersionId: id }))),
      );
      return yield* keyRing.open(
        { table: TABLE, rowId: id, scope: row.scope, keyName: row.key_name },
        row.envelope,
      );
    },
  );

  const purgeUnreferenced: Shape["purgeUnreferenced"] = commits.commit(
    SqlClient.SqlClient.use((sql) =>
      Effect.flatMap(
        Clock.currentTimeMillis,
        (now) => sql`
          DELETE FROM secret_versions
          WHERE id NOT IN (SELECT id FROM active_secret_refs)
            AND created_at < ${now - UNREFERENCED_GRACE_MS}
          RETURNING id
        `,
      ),
    ).pipe(
      Rows.ids,
      Effect.map((rows) => ({ result: Arr.map(rows, (row) => row.id) })),
    ),
  );

  return Secrets.of({ createVersion, decryptVersion, purgeUnreferenced });
});

export const layer = Layer.effect(Secrets, make);
