import { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

/**
 * Running a command in a server's container takes one permission, `console.exec`, where it took
 * sending to the console, editing files and editing settings with their secrets on the server, met
 * from any of the caller's grants together. Now one role, or one token grant, must hold it.
 *
 * - A role that holds all four permissions those are now holds it too: nothing it could do is lost.
 * - A token keeps it where a role it follows now holds it, or where its own permission rows on a
 *   place and above came to all four: one row of it is added on the highest such place. A role's
 *   permissions never pass into a row, or the token would keep them after the role lost them.
 * - A person holds roles, not permissions, and a token whose four met only through a role it
 *   follows and something else holds no role whole: either no longer holds it there, even where
 *   only recipes run, since nobody hands out or acts for more than they hold. The node's history
 *   names each of them and where, with the fix.
 *
 * Frozen as the catalog stood: a later change to it must not rewrite what a grant of this time held.
 */
const FOUR = ["console.send", "files.write", "settings.write", "secrets.manage"] as const;
const EXEC = "console.exec";

const RoleRow = Schema.Struct({
  id: Schema.String,
  permissions_json: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const PlaceRow = Schema.Struct({
  scope: Schema.String,
  parent: Schema.NullOr(Schema.String),
  name: Schema.String,
});

const HeldRow = Schema.Struct({
  holder: Schema.String,
  scope: Schema.String,
  /** A role's permissions, or the one permission a token was granted there. */
  permissions_json: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const PersonRow = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  disabled_at: Schema.NullOr(Schema.Int),
});

const TokenRow = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  owner_disabled_at: Schema.NullOr(Schema.Int),
});

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** A role's permissions with `console.exec` in its place in the catalog, after `console.send`. */
const withExec = (held: ReadonlyArray<string>) => {
  const at = held.indexOf("console.send");
  return [...held.slice(0, at + 1), EXEC, ...held.slice(at + 1)];
};

const holdsAll = (held: ReadonlySet<string>) => FOUR.every((each) => held.has(each));

interface Place {
  /** The node, its organisation, its project and itself, as far down as it is. */
  readonly path: ReadonlyArray<string>;
  /** Its organisation's name down to its own, for the admin to read. */
  readonly named: ReadonlyArray<string>;
}

/** Every place that still is: what a grant on a deleted one held, the loader never read. */
const livePlaces = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 'org:' || o.id AS scope, NULL AS parent, o.name
    FROM organisation o WHERE o.deleted_at IS NULL
    UNION ALL
    SELECT 'project:' || p.id, 'org:' || o.id, p.name
    FROM project p JOIN organisation o ON o.id = p.organisation_id AND o.deleted_at IS NULL
    WHERE p.deleted_at IS NULL
    UNION ALL
    SELECT 'unit:' || u.id, 'project:' || p.id, u.name
    FROM unit u
    JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
    JOIN organisation o ON o.id = p.organisation_id AND o.deleted_at IS NULL
    WHERE u.deleted_at IS NULL
  `.pipe(Rows.all(PlaceRow));
  const places = new Map<string, Place>([["node", { path: ["node"], named: [] }]]);
  // Parents come first: organisations, then projects, then units.
  for (const row of rows) {
    const parent = places.get(row.parent ?? "node");
    if (parent === undefined) continue;
    places.set(row.scope, {
      path: [...parent.path, row.scope],
      named: [...parent.named, row.name],
    });
  }
  return places;
});

interface Grant {
  readonly scope: string;
  readonly permissions: ReadonlySet<string>;
}

/** Each holder's grants on places that still are. */
const byHolder = (rows: ReadonlyArray<typeof HeldRow.Type>, places: ReadonlyMap<string, Place>) => {
  const grants = new Map<string, Array<Grant>>();
  for (const row of rows) {
    if (!places.has(row.scope)) continue;
    const own = grants.get(row.holder) ?? [];
    own.push({ scope: row.scope, permissions: new Set(row.permissions_json) });
    grants.set(row.holder, own);
  }
  return grants;
};

const heldOn = (grants: ReadonlyArray<Grant>, place: Place): ReadonlySet<string> =>
  new Set(
    grants
      .filter((grant) => place.path.includes(grant.scope))
      .flatMap((grant) => [...grant.permissions]),
  );

/** Where `place` is, for the admin: the node, or its organisation down to it. */
const nameOf = (place: Place) =>
  place.named.length === 0 ? "the whole node" : place.named.join(" › ");

/**
 * The places `grants` are on where `meets` holds, and none under one found: what holds on a place
 * holds on all below it, and a place without a grant holds what its parent does. Sorted by name, so
 * the entry reads the same on every run.
 */
const highestWhere = (
  grants: ReadonlyArray<Grant>,
  places: ReadonlyMap<string, Place>,
  meets: (place: Place) => boolean,
) => {
  const found: Array<Place & { readonly scope: string }> = [];
  const scopes = [...new Set(grants.map((grant) => grant.scope))];
  const depth = (scope: string) => places.get(scope)?.path.length ?? 0;
  for (const scope of scopes.toSorted((a, b) => depth(a) - depth(b))) {
    const place = places.get(scope);
    if (place === undefined || found.some((above) => place.path.includes(above.scope))) continue;
    if (meets(place)) found.push({ ...place, scope });
  }
  return found
    .toSorted(
      (a, b) => nameOf(a).localeCompare(nameOf(b), "en") || a.scope.localeCompare(b.scope, "en"),
    )
    .map((place) => place.scope);
};

/** Where `grants` held the four together and nothing among them holds `console.exec`. */
const lostBy = (grants: ReadonlyArray<Grant>, places: ReadonlyMap<string, Place>) =>
  highestWhere(grants, places, (place) => {
    const held = heldOn(grants, place);
    return holdsAll(held) && !held.has(EXEC);
  });

const rolesGain = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A deleted role grants nothing: it is left as it was.
  const roles = yield* sql`
    SELECT id, permissions_json FROM role WHERE deleted_at IS NULL
  `.pipe(Rows.all(RoleRow));
  for (const role of roles) {
    const held = new Set(role.permissions_json);
    if (!holdsAll(held) || held.has(EXEC)) continue;
    const stored = yield* Effect.orDie(encode(withExec(role.permissions_json)));
    yield* sql`UPDATE role SET permissions_json = ${stored} WHERE id = ${role.id}`;
  }
});

interface Lost<Holder> {
  readonly holder: Holder;
  readonly id: string;
  readonly lost: ReadonlyArray<string>;
}

/**
 * Each live token's own rows, and the roles it follows as they hold now that `rolesGain` ran. A
 * revoked or expired token, or one whose owner is gone, acts no more, a deleted role grants
 * nothing, as the loader reads them, and a token that follows its owner holds what they hold,
 * whatever its own grants say.
 *
 * A row is added where its own rows alone met the four, and a role it follows does not hold it.
 * Where the four met only with a role's help, the token loses it, and is listed if its owner may
 * still be let back in.
 */
const tokensKeep = Effect.fn("0030.tokensKeep")(function* (
  places: ReadonlyMap<string, Place>,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const live = sql`
    JOIN token t ON t.id = g.token_id AND t.revoked_at IS NULL AND t.follows_owner = 0
      AND (t.expires_at IS NULL OR t.expires_at > ${now})
    JOIN person p ON p.id = t.person_id AND p.deactivated_at IS NULL
  `;
  const followed = yield* sql`
    SELECT g.token_id AS holder, g.scope, r.permissions_json
    FROM token_grant g ${live}
    JOIN role r ON r.id = g.role_id AND r.deleted_at IS NULL
  `.pipe(Rows.all(HeldRow));
  const own = yield* sql`
    SELECT g.token_id AS holder, g.scope, json_array(g.permission) AS permissions_json
    FROM token_grant g ${live}
    WHERE g.permission IS NOT NULL
  `.pipe(Rows.all(HeldRow));
  const tokens = yield* sql`
    SELECT t.id, p.username AS owner, p.disabled_at AS owner_disabled_at
    FROM token t JOIN person p ON p.id = t.person_id AND p.deactivated_at IS NULL
    ORDER BY p.username, t.id
  `.pipe(Rows.all(TokenRow));
  const roles = byHolder(followed, places);
  const rows = byHolder(own, places);
  const kept = new Map<string, ReadonlyArray<Grant>>();
  for (const [token, granted] of rows) {
    const follows = roles.get(token) ?? [];
    const added = highestWhere(
      granted,
      places,
      (place) => holdsAll(heldOn(granted, place)) && !heldOn(follows, place).has(EXEC),
    );
    for (const scope of added) {
      yield* sql`
        INSERT INTO token_grant (token_id, scope, permission, created_at)
        VALUES (${token}, ${scope}, ${EXEC}, ${now})
      `;
    }
    kept.set(token, [
      ...granted,
      ...added.map((scope) => ({ scope, permissions: new Set([EXEC]) })),
    ]);
  }
  return tokens.flatMap((token): ReadonlyArray<Lost<typeof TokenRow.Type>> => {
    const lost = lostBy([...(roles.get(token.id) ?? []), ...(kept.get(token.id) ?? [])], places);
    return lost.length === 0 ? [] : [{ holder: token, id: token.id, lost }];
  });
});

/**
 * Each person whose roles only together held the four on a place, with the highest such places.
 * Only a role that holds `console.exec` gives it to them now. Where only recipes run they ran no
 * command, but they can no longer give, or edit, a role that holds it there.
 */
const peopleLose = Effect.fn("0030.peopleLose")(function* (places: ReadonlyMap<string, Place>) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT m.person_id AS holder, m.scope, r.permissions_json
    FROM membership m
    JOIN person p ON p.id = m.person_id AND p.deactivated_at IS NULL
    JOIN role r ON r.id = m.role_id AND r.deleted_at IS NULL
  `.pipe(Rows.all(HeldRow));
  // A disabled person may be let back in: they are named too, and said to be disabled.
  const people = yield* sql`
    SELECT id, username, disabled_at FROM person WHERE deactivated_at IS NULL ORDER BY username, id
  `.pipe(Rows.all(PersonRow));
  const grants = byHolder(rows, places);
  return people.flatMap((person): ReadonlyArray<Lost<typeof PersonRow.Type>> => {
    const lost = lostBy(grants.get(person.id) ?? [], places);
    return lost.length === 0 ? [] : [{ holder: person, id: person.id, lost }];
  });
});

const disabled = (name: string, at: number | null) => (at === null ? name : `${name} (disabled)`);

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* rolesGain;
  const places = yield* livePlaces;
  const tokens = yield* tokensKeep(places, now);
  const people = yield* peopleLose(places);
  if (people.length === 0 && tokens.length === 0) return;
  const where = (lost: ReadonlyArray<string>) =>
    lost
      .map((scope) => {
        const place = places.get(scope);
        return place === undefined ? scope : nameOf(place);
      })
      .join(", ");
  const detail = yield* Effect.orDie(
    encodeDetail({
      count: String(people.length),
      people: people
        .map(
          ({ holder, lost }) => `${disabled(holder.username, holder.disabled_at)}: ${where(lost)}`,
        )
        .join("\n"),
      tokenCount: String(tokens.length),
      // Someone's tokens are theirs alone to see: one is known by the end of its ID, as the other
      // token entries know it, never by its name.
      tokens: tokens
        .map(
          ({ holder, lost }) =>
            `API token …${holder.id.slice(-6)} of ${disabled(holder.owner, holder.owner_disabled_at)}: ${where(lost)}`,
        )
        .join("\n"),
      // Who and where, by ID: names change, and these never do.
      lost: [...people, ...tokens]
        .flatMap(({ id, lost }) => lost.map((scope) => `${id}@${scope}`))
        .join(" "),
    }),
  );
  // Migrations run before the ID counter opens: this row gets a long ID, as 0029's roles did.
  const id = `aud_${yield* Ids.unprefixed()}`;
  yield* sql`
    INSERT INTO history_entry (id, at, organisation_id, actor, verb, detail_json)
    VALUES (${id}, ${now}, NULL, 'system', 'access.exec.lost', ${detail})
  `;
  // Node › Logs is open to whoever reads the node, Node › Activity shows this entry only to those
  // who may list its members: the log says how many, and leaves who and where to the entry.
  const who = [
    ...(people.length === 0 ? [] : [counted(people.length, "person", "people")]),
    ...(tokens.length === 0 ? [] : [counted(tokens.length, "API token", "API tokens")]),
  ].join(" and ");
  const holds = people.length + tokens.length === 1 ? "holds" : "hold";
  yield* Effect.logWarning(
    `Running commands in a container now takes one permission. ${who} no longer ${holds} it where it came only from several grants together: see Node › Activity for who and where.`,
  );
});
