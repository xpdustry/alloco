/**
 * Migration 30 against the rule it replaces. Running a command in a container took
 * `console.send`, `files.write`, `settings.write` and `secrets.manage` on the server, met from any
 * of the caller's grants together; it now takes `console.exec`, from one. Databases built through migration 29 are
 * migrated, read back through the loader, and decided both ways: the old rule on the data before,
 * the new one on the data after.
 */
import type * as NodeSqlite from "node:sqlite";

import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import * as TestStore from "#store/TestStore.ts";

import * as PermissionRules from "./PermissionRules.ts";
import type { Place } from "./Places.ts";
import {
  ACME,
  EXEC,
  filedIn,
  GONE,
  id,
  IN_ATTIC,
  IN_GONE,
  inAcme,
  inGames,
  inVetted,
  inWeb,
  LATER,
  migrated,
  MIGRATED_AT,
  ON_GHOST,
  ON_OLD,
  onFarm,
  onLobby,
  onPaper,
  onSite,
  type Permission,
  person,
  ranBefore,
  type Read,
  rowsOf,
  runsNow,
  S,
  seedMemberships,
  seedPerson,
  seedRole,
  seedToken,
  SERVERS,
  FOUR,
  token,
  type TokenSeed,
  VETTED,
} from "./TestExecMigration.ts";

/** The built-in roles migration 30 leaves: Maintainer comes with migration 31. */
const SEEDED_BY_30 = BuiltInRoles.ALL_ROLES.filter(
  (role) => role.id !== BuiltInRoles.MAINTAINER_ROLE_ID,
);

/** A role of Acme's for each subset of the four: bit 1 sends, 2 writes files, 4 writes settings, 8 secrets. */
const subsetRole = (mask: number) => id("rol", 100 + mask);
const subsetOf = (mask: number): ReadonlyArray<Permission> => [
  "console.read",
  ...Arr.filter(FOUR, (_, index) => (mask & (1 << index)) !== 0),
];

/** What editing settings, their secrets included, is held as: the two came from one level. */
const SETTINGS = ["settings.write", "secrets.manage"] as const;

const NODE_SENDS = id("rol", 120);
const DELETED_SETTINGS = id("rol", 122);
const DELETED_FOUR = id("rol", 123);
const VETTED_SENDS = id("rol", 130);
const VETTED_SETTINGS = id("rol", 131);
const GONE_SENDS = id("rol", 140);
const GONE_SETTINGS = id("rol", 141);

/** Ada's token rows that bring the four together on paper only. */
const SPLIT_ROWS = [
  ["console.send", S(inAcme)],
  ["files.write", S(inAcme)],
  ["settings.write", S(onPaper)],
  ["secrets.manage", S(onPaper)],
] as const;

const settingsRows = (scope: string) =>
  Arr.map(SETTINGS, (permission) => [permission, scope] as const);
const allRows = (scope: string) => Arr.map(FOUR, (permission) => [permission, scope] as const);

const seedScene = (db: NodeSqlite.DatabaseSync) => {
  for (const mask of Arr.range(0, 15)) seedRole(db, subsetRole(mask), ACME, subsetOf(mask));
  seedRole(db, NODE_SENDS, null, ["console.send", "files.write"]);
  seedRole(db, DELETED_SETTINGS, ACME, SETTINGS, true);
  seedRole(db, DELETED_FOUR, ACME, FOUR, true);
  seedRole(db, VETTED_SENDS, VETTED, ["console.send", "files.write"]);
  seedRole(db, VETTED_SETTINGS, VETTED, SETTINGS);
  seedRole(db, GONE_SENDS, GONE, ["console.send", "files.write"]);
  seedRole(db, GONE_SETTINGS, GONE, SETTINGS);
  const people: ReadonlyArray<
    readonly [
      number,
      string,
      "active" | "disabled" | "deactivated",
      ReadonlyArray<readonly [string, string]>,
    ]
  > = [
    // Sends and writes files across Acme, writes settings on paper alone.
    [
      1,
      "ada",
      "active",
      [
        [subsetRole(3), S(inAcme)],
        [subsetRole(12), S(onPaper)],
      ],
    ],
    // One whole role.
    [2, "bea", "active", [[BuiltInRoles.HOST_ROLE_ID, S(inGames)]]],
    [
      3,
      "cy",
      "active",
      [
        [subsetRole(1), S(inAcme)],
        [subsetRole(14), S(inGames)],
      ],
    ],
    // A deleted role brought nothing before either.
    [
      4,
      "dan",
      "active",
      [
        [subsetRole(3), S(inAcme)],
        [DELETED_SETTINGS, S(onPaper)],
      ],
    ],
    // Disabled, and may be let back in.
    [
      5,
      "eve",
      "disabled",
      [
        [subsetRole(3), S(inAcme)],
        [subsetRole(12), S(onSite)],
      ],
    ],
    // Where only recipes run, nobody ran a command, but holding it still lets one hand it out.
    [
      6,
      "fay",
      "active",
      [
        [VETTED_SENDS, S(inVetted)],
        [VETTED_SETTINGS, S(onFarm)],
      ],
    ],
    // A deleted organisation holds nothing, not even with what the node gives.
    [
      7,
      "gus",
      "active",
      [
        [NODE_SENDS, "node"],
        [GONE_SETTINGS, IN_GONE],
        [GONE_SENDS, ON_GHOST],
      ],
    ],
    // Keeps it on paper through Host there, loses it on the rest of games.
    [
      8,
      "hal",
      "active",
      [
        [subsetRole(1), S(inAcme)],
        [subsetRole(14), S(inGames)],
        [BuiltInRoles.HOST_ROLE_ID, S(onPaper)],
      ],
    ],
    // Gone, with their account.
    [
      9,
      "ivy",
      "deactivated",
      [
        [subsetRole(3), S(inAcme)],
        [subsetRole(12), S(onPaper)],
      ],
    ],
    // A role of the node's own sends and writes files everywhere; settings in Acme only.
    [
      10,
      "jo",
      "active",
      [
        [NODE_SENDS, "node"],
        [subsetRole(12), S(inAcme)],
      ],
    ],
    // Operator across Acme, settings on web.
    [
      11,
      "kim",
      "active",
      [
        [BuiltInRoles.OPERATOR_ROLE_ID, S(inAcme)],
        [subsetRole(12), S(inWeb)],
      ],
    ],
    [12, "leo", "active", [[BuiltInRoles.HOST_ROLE_ID, S(inAcme)]]],
    // Settings on a project deleted from Acme and a server deleted from games held nothing either.
    [
      13,
      "mo",
      "active",
      [
        [subsetRole(3), S(inAcme)],
        [subsetRole(12), IN_ATTIC],
        [subsetRole(12), ON_OLD],
      ],
    ],
  ];
  for (const [index, username, state, held] of people) {
    seedPerson(db, person(index), username, state);
    seedMemberships(db, person(index), held);
  }
  const ada = person(1);
  const tokens: ReadonlyArray<TokenSeed> = [
    { token: token(1), owner: ada, rows: SPLIT_ROWS },
    // Follows Operator, with settings on games beside it.
    {
      token: token(2),
      owner: ada,
      roles: [[BuiltInRoles.OPERATOR_ROLE_ID, S(inAcme)]],
      rows: settingsRows(S(inGames)),
    },
    // Leo's, following Host as leo does.
    { token: token(3), owner: person(12), roles: [[BuiltInRoles.HOST_ROLE_ID, S(inAcme)]] },
    { token: token(4), owner: ada, rows: SPLIT_ROWS, revoked: true },
    { token: token(5), owner: ada, rows: SPLIT_ROWS, expiresAt: 500 },
    // The four on the node and again in Acme: one row, on the node.
    { token: token(6), owner: ada, rows: [...allRows("node"), ...allRows(S(inAcme))] },
    {
      token: token(7),
      owner: ada,
      rows: [["console.send", IN_GONE], ["files.write", IN_GONE], ...settingsRows(ON_GHOST)],
    },
    // A role that held the four, and now holds it.
    {
      token: token(8),
      owner: ada,
      roles: [[subsetRole(15), S(inGames)]],
      rows: [["console.send", S(onPaper)]],
    },
    // Where only recipes run the token is kept whole all the same, for the day they need not.
    { token: token(9), owner: ada, rows: allRows(S(inVetted)), expiresAt: LATER },
    // Holds what ada holds: its own grants are never read.
    {
      token: token(10),
      owner: ada,
      roles: [[BuiltInRoles.OPERATOR_ROLE_ID, S(inAcme)]],
      rows: [...settingsRows(S(inGames)), ...SPLIT_ROWS],
      followsOwner: true,
    },
    // Eve's, as token 2 but on web: listed, with its owner said to be disabled.
    {
      token: token(11),
      owner: person(5),
      roles: [[BuiltInRoles.OPERATOR_ROLE_ID, S(inAcme)]],
      rows: settingsRows(S(inWeb)),
    },
    // Ivy's, who is gone: kept as it was, and not listed.
    {
      token: token(12),
      owner: person(9),
      roles: [[BuiltInRoles.OPERATOR_ROLE_ID, S(inAcme)]],
      rows: settingsRows(S(inWeb)),
    },
    // Its own rows held the four on paper, under a role across Acme that now holds it: it keeps
    // it through the role, and needs no row of its own.
    {
      token: token(13),
      owner: ada,
      roles: [[subsetRole(15), S(inAcme)]],
      rows: allRows(S(onPaper)),
    },
    // Ivy's again, whose own rows met the four: it acts no more, and gets no row.
    { token: token(14), owner: person(9), rows: SPLIT_ROWS },
    // Dan's, as dan: the deleted role it follows brought nothing to its rows before either.
    {
      token: token(15),
      owner: person(4),
      roles: [[DELETED_SETTINGS, S(onPaper)]],
      rows: [
        ["console.send", S(inAcme)],
        ["files.write", S(inAcme)],
      ],
    },
  ];
  for (const each of tokens) seedToken(db, each);
};

const storedOf = (file: string, role: string) =>
  Arr.map(
    rowsOf(
      file,
      `SELECT held.value FROM role, json_each(permissions_json) held
        WHERE role.id = '${role}' ORDER BY held.key`,
    ),
    (row) => String(row["value"]),
  );

/** What a role stored for `held`: in catalog order, with all each includes. */
const stored = (held: ReadonlyArray<Permission>) => [
  ...Permissions.sorted(Permissions.closed(held)),
];

layer(TestStore.platform, { buildPerTest: true })("access/ExecMigration", (it) => {
  it.effect("gives it to the roles that held all four, and to no other", () =>
    Effect.gen(function* () {
      const { file } = yield* migrated(seedScene);
      for (const mask of Arr.range(0, 15)) {
        assert.deepStrictEqual(
          storedOf(file, subsetRole(mask)),
          stored(mask === 15 ? [...subsetOf(mask), EXEC] : subsetOf(mask)),
          `holding ${subsetOf(mask).join(", ")}`,
        );
      }
      assert.deepStrictEqual(storedOf(file, NODE_SENDS), stored(["console.send", "files.write"]));
      assert.deepStrictEqual(storedOf(file, DELETED_FOUR), stored(FOUR), "nothing reads it");
      for (const role of SEEDED_BY_30) {
        // What it holds but what migration 33 adds.
        const before33 = Arr.filter(role.permissions, (id) => id !== "servers.resize");
        assert.deepStrictEqual(storedOf(file, role.id), before33, role.name);
      }
      assert.deepStrictEqual(
        Arr.filter(BuiltInRoles.ALL_ROLES, (role) => role.permissions.includes(EXEC)).map(
          (role) => role.name,
        ),
        ["Owner", "Host", "Node Admin"],
      );
    }),
  );

  it.effect(
    "adds a token's row on the highest place its own rows met the four, and nowhere else",
    () =>
      Effect.gen(function* () {
        const { file } = yield* migrated(seedScene);
        assert.deepStrictEqual(
          rowsOf(
            file,
            `SELECT token_id, scope, created_at FROM token_grant
            WHERE permission = 'console.exec' ORDER BY token_id`,
          ),
          [
            { token_id: token(1), scope: S(onPaper), created_at: MIGRATED_AT },
            { token_id: token(6), scope: "node", created_at: MIGRATED_AT },
            { token_id: token(9), scope: S(inVetted), created_at: MIGRATED_AT },
          ],
        );
      }),
  );

  it.effect("names on the node each person and token that lost it, and the highest places", () =>
    Effect.gen(function* () {
      const live = [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13].map(person);
      const { file, before, after } = yield* migrated(seedScene, live, [
        token(1),
        token(3),
        token(13),
      ]);
      const detail = filedIn(file);
      assert.deepStrictEqual(detail, {
        count: "7",
        people: [
          "ada: acme › games › paper",
          "cy: acme › games",
          "eve (disabled): acme › web › site",
          "fay: vetted › far › farm",
          "hal: acme › games",
          "jo: acme",
          "kim: acme › web",
        ].join("\n"),
        tokenCount: "2",
        tokens: [
          "API token …000002 of ada: acme › games",
          "API token …000011 of eve (disabled): acme › web",
        ].join("\n"),
        lost: [
          `${person(1)}@${S(onPaper)}`,
          `${person(3)}@${S(inGames)}`,
          `${person(5)}@${S(onSite)}`,
          `${person(6)}@${S(onFarm)}`,
          `${person(8)}@${S(inGames)}`,
          `${person(10)}@${S(inAcme)}`,
          `${person(11)}@${S(inWeb)}`,
          `${token(2)}@${S(inGames)}`,
          `${token(11)}@${S(inWeb)}`,
        ].join(" "),
      });
      // Someone's tokens are theirs alone to see: the entry knows them by ID, never by name.
      const [{ detail_json: stored } = {}] = rowsOf(
        file,
        "SELECT detail_json FROM history_entry WHERE verb = 'access.exec.lost'",
      );
      for (const { name } of rowsOf(file, "SELECT name FROM token")) {
        assert.notInclude(String(stored), String(name), "a token's name");
      }
      const runs = (read: Read, who: number, place: Place, rule: typeof runsNow) => {
        const holder = read.people.get(person(who));
        return holder !== undefined && rule({ kind: "person", holder }, place);
      };
      // Hal keeps paper, and loses lobby.
      assert.deepStrictEqual(
        [onPaper, onLobby].map((place) => [
          runs(before, 8, place, ranBefore),
          runs(after, 8, place, runsNow),
        ]),
        [
          [true, true],
          [true, false],
        ],
      );
      assert.isTrue(runs(after, 2, onPaper, runsNow), "a whole role keeps it");
      assert.isTrue(runs(after, 12, onSite, runsNow), "a whole role keeps it");
      for (const who of [4, 6, 7, 13]) {
        assert.isFalse(
          Arr.some(SERVERS, (place) => runs(before, who, place, ranBefore)),
          `person ${who} ran nothing before`,
        );
      }
      // Ada's split token keeps paper, but runs nothing while ada cannot: it is held to its owner.
      const split = after.tokens.get(token(1));
      assert.isTrue(split?.kind === "token" && PermissionRules.holds(split.own, EXEC, onPaper));
      assert.isFalse(split !== undefined && runsNow(split, onPaper));
      assert.isTrue(
        runsNow(after.tokens.get(token(3)) ?? { kind: "person", holder: { grants: [] } }, onPaper),
      );
      // Kept through the role it follows, with no row of its own, and not listed.
      const under = after.tokens.get(token(13));
      assert.isTrue(under?.kind === "token" && PermissionRules.holds(under.own, EXEC, onPaper));
    }),
  );

  it.effect("tells the log how many lost it and where to look, and names nobody and no place", () =>
    Effect.gen(function* () {
      const said: Array<string> = [];
      const logger = Logger.make(({ message }) => {
        said.push(Arr.ensure(message).map(String).join(" "));
      });
      yield* migrated(seedScene).pipe(Effect.provide(Logger.layer([logger])));
      assert.deepStrictEqual(said, [
        "Running commands in a container now takes one permission. 7 people and 2 API tokens no longer hold it where it came only from several grants together: see Node › Activity for who and where.",
      ]);
    }),
  );

  it.effect("lists places by name, whatever order they were granted in", () =>
    Effect.gen(function* () {
      const { file } = yield* migrated((db) => {
        seedRole(db, subsetRole(3), ACME, subsetOf(3));
        seedRole(db, subsetRole(12), ACME, subsetOf(12));
        seedPerson(db, person(1), "ada");
        seedMemberships(db, person(1), [
          [subsetRole(12), S(onSite)],
          [subsetRole(12), S(onPaper)],
          [subsetRole(3), S(inAcme)],
        ]);
        seedToken(db, {
          token: token(1),
          owner: person(1),
          roles: [
            [subsetRole(12), S(onSite)],
            [subsetRole(12), S(onLobby)],
          ],
          rows: [
            ["console.send", S(inAcme)],
            ["files.write", S(inAcme)],
          ],
        });
      });
      const detail = filedIn(file);
      assert.strictEqual(detail?.people, "ada: acme › games › paper, acme › web › site");
      assert.strictEqual(
        detail?.tokens,
        "API token …000001 of ada: acme › games › lobby, acme › web › site",
      );
    }),
  );

  it.effect("files nothing when nobody lost it", () =>
    Effect.gen(function* () {
      const { file } = yield* migrated((db) => {
        seedRole(db, subsetRole(3), ACME, subsetOf(3));
        seedPerson(db, person(1), "ada");
        seedMemberships(db, person(1), [
          [subsetRole(3), S(inAcme)],
          [BuiltInRoles.HOST_ROLE_ID, S(onPaper)],
        ]);
        seedToken(db, { token: token(1), owner: person(1), rows: SPLIT_ROWS });
      });
      assert.isUndefined(filedIn(file));
      assert.strictEqual(
        rowsOf(
          file,
          "SELECT count(*) AS count FROM token_grant WHERE permission = 'console.exec'",
        )[0]?.["count"],
        1,
      );
    }),
  );
});
