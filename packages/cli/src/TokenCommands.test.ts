import { Access, Ids, TokenExtension } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, parsed, type Sent } from "./TestApi.ts";

const ORIGIN = "http://127.0.0.1:4180";
const TOKEN = "tok_01m83gn9e8ef7bz15dxksj99sv";
const OWN_TOKEN = "tok_01m83gn9e8ef7bz15dxksj99sw";
const PERSON = "per_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const AT = "2026-11-23T10:00:00.000Z";

/** `GET /v1/me` for a credential that is `tokenId`, or a session when `null`. */
const me = (tokenId: string | null) => ({
  status: 200,
  json: {
    cursor: CURSOR,
    person: { id: PERSON, username: "ada" },
    sessionId: tokenId === null ? "ses_01m83gn9e8ef7bz15dxksj99sv" : null,
    tokenId,
    followsOwner: false,
    node: [],
    organisations: [],
    pins: { projects: [], files: [] },
  },
});

const asking = (tokenId: string | null) =>
  node(({ method, path }) => (method === "GET" && path === "/v1/me" ? me(tokenId) : undefined));

const paths = (sent: ReadonlyArray<Sent>) =>
  Arr.map(sent, ({ method, path }) => `${method} ${path}`);

const extendUrl = Effect.fn("Tokens.extendUrl")(function* (
  argv: ReadonlyArray<string>,
  tokenId: string | null = OWN_TOKEN,
) {
  const fake = asking(tokenId);
  const ran = yield* alloco(["token", "extend-url", ...argv], fake);
  return { ...ran, sent: paths(fake.sent) };
});

describe("cli/api token extend-url", () => {
  it.effect("prints the link for the token named, on one line, without asking the node", () =>
    Effect.gen(function* () {
      const ran = yield* extendUrl([
        TOKEN,
        "--add",
        `power.control:${UNIT}`,
        "--add",
        "node.read",
        "--reason",
        "restart the lobby",
      ]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.sent, []);
      assert.deepStrictEqual(ran.err, []);
      assert.strictEqual(ran.out.length, 1);
      const url = new URL(ran.out[0] ?? "");
      assert.strictEqual(url.origin, ORIGIN);
      assert.deepStrictEqual(TokenExtension.parse(url.pathname, url.search), {
        tokenId: TOKEN,
        add: [
          { permission: "power.control", scope: `unit:${UNIT}` },
          { permission: "node.read", scope: "node" },
        ],
        reason: "restart the lobby",
      });
      const json = yield* extendUrl([TOKEN, "--add", "node.read", "--json"]);
      const printed = yield* parsed(json.out[0]);
      assert.deepStrictEqual(printed, {
        url: `${ORIGIN}/account/tokens/${TOKEN}?add=node.read`,
      });
    }),
  );

  it.effect("extends the token the CLI signs in with when none is named", () =>
    Effect.gen(function* () {
      const ran = yield* extendUrl(["--add", `files.read:${PROJECT}`]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.sent, ["GET /v1/me"]);
      assert.deepStrictEqual(ran.out, [
        `${ORIGIN}/account/tokens/${OWN_TOKEN}?add=files.read%3A${PROJECT}`,
      ]);
    }),
  );

  it.effect("is a usage error for a person who does not name a token", () =>
    Effect.gen(function* () {
      const ran = yield* extendUrl(["--add", "node.read"], null);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.deepStrictEqual(ran.out, []);
      assert.include(ran.err.join("\n"), "signed in as a person");
    }),
  );

  it.effect("names each --add it cannot read, before asking the node anything", () =>
    Effect.gen(function* () {
      const refused = ["power", "power:write", "root.read", `node.read:${UNIT}`, "files.read:x"];
      for (const bad of refused) {
        const ran = yield* extendUrl(["--add", "status.read", "--add", bad]);
        assert.strictEqual(ran.code, EXIT.invalid, bad);
        assert.deepStrictEqual(ran.sent, [], bad);
        assert.deepStrictEqual(ran.out, [], bad);
        assert.include(ran.err.join("\n"), `invalid --add "${bad}"`, bad);
      }
      const nothingThere = yield* extendUrl(["--add", `servers.create:${UNIT}`]);
      assert.strictEqual(nothingThere.code, EXIT.invalid);
      assert.deepStrictEqual(nothingThere.sent, []);
      assert.include(
        nothingThere.err.join("\n"),
        `invalid --add "servers.create:${UNIT}": servers.create does nothing on a server: ask for it on a project`,
      );
      const none = yield* extendUrl([TOKEN]);
      assert.strictEqual(none.code, EXIT.invalid);
      const many = yield* extendUrl([
        TOKEN,
        ...Arr.flatMap(Arr.range(1, TokenExtension.MAX_ADDITIONS + 1), (index) => [
          "--add",
          `status.read:unt_01m83gn9e8ef7bz15dxksj99${String(index).padStart(2, "0")}`,
        ]),
      ]);
      assert.strictEqual(many.code, EXIT.invalid);
      assert.include(many.err.join("\n"), `at most ${TokenExtension.MAX_ADDITIONS}`);
    }),
  );

  it.effect("keeps a reason to one printable line, and refuses one empty or too long", () =>
    Effect.gen(function* () {
      const cleaned = yield* extendUrl([
        TOKEN,
        "--add",
        "node.read",
        "--reason",
        "line one\n\u001b[31mline\ttwo\u0007",
      ]);
      assert.strictEqual(cleaned.code, EXIT.ok);
      const url = new URL(cleaned.out[0] ?? "");
      assert.strictEqual(url.searchParams.get("reason"), "line one [31mline two");

      const blank = yield* extendUrl([TOKEN, "--add", "node.read", "--reason", " \u0007\n "]);
      assert.strictEqual(blank.code, EXIT.invalid);
      assert.include(blank.err.join("\n"), "invalid --reason");

      const long = "x".repeat(TokenExtension.MAX_REASON_LENGTH + 1);
      const tooLong = yield* extendUrl([TOKEN, "--add", "node.read", "--reason", long]);
      assert.strictEqual(tooLong.code, EXIT.invalid);
      assert.include(
        tooLong.err.join("\n"),
        `--reason is ${TokenExtension.MAX_REASON_LENGTH + 1} characters long`,
      );
      const longest = "x".repeat(TokenExtension.MAX_REASON_LENGTH);
      const fits = yield* extendUrl([TOKEN, "--add", "node.read", "--reason", longest]);
      assert.strictEqual(fits.code, EXIT.ok);
    }),
  );
});

const tokenWire = (grants: ReadonlyArray<Access.TokenGrant>) => ({
  id: TOKEN,
  name: "agent",
  ownerId: PERSON,
  grants,
  followsOwner: false,
  createdAt: AT,
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
});

const GRANTS: ReadonlyArray<Access.TokenGrant> = [
  { scope: Access.projectScope(Ids.ProjectId.make(PROJECT)), roleId: Access.VIEWER_ROLE_ID },
  { scope: Access.NODE_SCOPE, permission: "node.read" },
  { scope: Access.unitScope(Ids.UnitId.make(UNIT)), permission: "power.control" },
];

describe("cli/api token grants", () => {
  it.effect("mints and updates with role and permission grants, and lists both", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method === "POST" && path === "/v1/me/tokens") {
          return { status: 201, json: { token: tokenWire(GRANTS), secret: "alloco_secret" } };
        }
        if (method === "PATCH" && path === `/v1/me/tokens/${TOKEN}`) {
          return { status: 200, json: tokenWire(GRANTS) };
        }
        if (method === "GET" && path === "/v1/me/tokens") {
          return { status: 200, json: { cursor: CURSOR, tokens: [tokenWire(GRANTS)] } };
        }
        return undefined;
      });
      const flags = [
        "--grant",
        `project:${PROJECT}=viewer`,
        "--grant",
        "node.read",
        "--grant",
        `power.control:${UNIT}`,
      ];
      const minted = yield* alloco(["token", "mint", "--name", "agent", "--never", ...flags], fake);
      assert.strictEqual(minted.code, EXIT.ok);
      assert.deepStrictEqual(fake.sent[0]?.body, {
        name: "agent",
        grants: GRANTS,
        expiresAt: null,
      });
      const shown = `project:${PROJECT}=viewer, node.read, power.control:${UNIT}`;
      assert.deepStrictEqual(minted.out, [
        `minted ${TOKEN} (agent): ${shown}`,
        "Never expires. Revoke this token when you stop using it.",
        "secret (shown once): alloco_secret",
      ]);

      const updated = yield* alloco(["token", "update", TOKEN, ...flags], fake);
      assert.strictEqual(updated.code, EXIT.ok);
      assert.deepStrictEqual(fake.sent[1]?.body, { grants: GRANTS });

      const listed = yield* alloco(["token", "list"], fake);
      assert.include(listed.out[1] ?? "", shown);
    }),
  );

  it.effect(
    "asks for an expiry, takes a date or days, without expanding the grants or annotating JSON",
    () =>
      Effect.gen(function* () {
        const flags = ["token", "mint", "--name", "agent", "--grant", `project:${PROJECT}=viewer`];
        const grants = GRANTS.slice(0, 1);
        const now = yield* DateTime.now;
        const expiresAt = DateTime.formatIso(DateTime.add(now, { days: 30 }));
        const token = { ...tokenWire(grants), expiresAt };
        const fake = node(() => ({ status: 201, json: { token, secret: "example" } }));
        // No expiry is no longer 30 days without a word: both choices are named, nothing is sent.
        const unsaid = yield* alloco(flags, fake);
        assert.strictEqual(unsaid.code, EXIT.invalid);
        assert.include(unsaid.err.join("\n"), "--expires-at 30d");
        assert.include(unsaid.err.join("\n"), "--never");
        assert.lengthOf(fake.sent, 0);
        const ran = yield* alloco([...flags, "--expires-at", "30d"], fake);
        assert.strictEqual(ran.code, EXIT.ok);
        assert.deepStrictEqual(fake.sent[0]?.body, { name: "agent", grants, expiresAt });
        assert.include(ran.out.join("\n"), "node.read");
        const json = yield* alloco([...flags, "--expires-at", AT, "--json"], fake);
        assert.deepStrictEqual(fake.sent[1]?.body, { name: "agent", grants, expiresAt: AT });
        const printed = yield* parsed(json.out[0]);
        assert.deepStrictEqual(printed, { token, secret: "example" });
        // A bare number would be read as a year: 3650 is ten years without its `d`.
        for (const when of ["3650", " 3650 ", "30", "0d", "2w"]) {
          const sent = fake.sent.length;
          const refused = yield* alloco([...flags, "--expires-at", when], fake);
          assert.strictEqual(refused.code, 2, when);
          assert.lengthOf(fake.sent, sent, when);
          assert.include(refused.err.join("\n"), "or days such as 30d", when);
        }
        const invalid = yield* alloco([...flags, "--expires-at", AT, "--never"], fake);
        assert.strictEqual(invalid.code, EXIT.invalid);
        assert.lengthOf(fake.sent, 2);
      }),
  );

  it.effect("explains an absent node grant for a token without promising the owner holds it", () =>
    Effect.gen(function* () {
      const fake = node(() => me(TOKEN));
      const ran = yield* alloco(["auth", "whoami"], fake);
      assert.include(ran.out.join("\n"), "alloco token extend-url --add node.read");
      const plain = yield* alloco(
        ["auth", "whoami"],
        node(() => me(null)),
      );
      assert.notInclude(plain.out.join("\n"), "extend-url");
    }),
  );

  it.effect(
    "mints a token --as-me with a date or --never, and says what it is wherever it is listed",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const expiresAt = DateTime.formatIso(DateTime.add(now, { days: 7 }));
        const token = { ...tokenWire([]), followsOwner: true, expiresAt };
        const fake = node(({ method }) =>
          method === "POST"
            ? { status: 201, json: { token, secret: "example" } }
            : { status: 200, json: { cursor: CURSOR, tokens: [token] } },
        );
        const asMe = ["token", "mint", "--name", "agent", "--as-me"];
        for (const [flags, said] of [
          [[], "say when the token stops working"],
          [["--expires-at", "7d", "--grant", "node.read"], "either --as-me or --grant"],
        ] as const) {
          const refused = yield* alloco([...asMe, ...flags], fake);
          assert.strictEqual(refused.code, EXIT.invalid, said);
          assert.include(refused.err.join("\n"), said);
        }
        const none = yield* alloco(["token", "mint", "--name", "agent", "--never"], fake);
        assert.strictEqual(none.code, EXIT.invalid);
        assert.include(none.err.join("\n"), "--grant (repeatable), or --as-me");
        assert.lengthOf(fake.sent, 0);

        const minted = yield* alloco([...asMe, "--expires-at", "7d"], fake);
        assert.strictEqual(minted.code, EXIT.ok);
        assert.deepStrictEqual(fake.sent[0]?.body, {
          name: "agent",
          grants: [],
          expiresAt,
          followsOwner: true,
        });
        assert.deepStrictEqual(minted.out.slice(0, 3), [
          `minted ${TOKEN} (agent): same as your account`,
          `expires ${minted.out[1]?.slice("expires ".length) ?? ""}`,
          "Anyone with this token can do nearly everything you can. Expiry leaves invitations and permissions granted with it in place.",
        ]);
        assert.notInclude(minted.out.join("\n"), "node.read");
        const permanent = node(() => ({
          status: 201,
          json: { token: { ...token, expiresAt: null }, secret: "example" },
        }));
        const forever = yield* alloco([...asMe, "--never"], permanent);
        assert.strictEqual(forever.code, EXIT.ok);
        assert.include(forever.out[1] ?? "", "Never expires");
        assert.include(forever.out[2] ?? "", "Revocation leaves invitations");
        assert.deepStrictEqual(permanent.sent[0]?.body, {
          name: "agent",
          grants: [],
          expiresAt: null,
          followsOwner: true,
        });
        const listed = yield* alloco(["token", "list"], fake);
        assert.include(listed.out[1] ?? "", "same as your account");
      }),
  );

  it.effect("names a grant it cannot read, and sends nothing", () =>
    Effect.gen(function* () {
      const fake = node(() => undefined);
      for (const bad of ["project:prj_x=viewer", "node:read", `node.read:${UNIT}`, "org:x=boss"]) {
        const ran = yield* alloco(["token", "mint", "--name", "agent", "--grant", bad], fake);
        assert.strictEqual(ran.code, EXIT.invalid, bad);
      }
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});

describe("cli/api check", () => {
  it.effect("prints the approval link whole, and keeps it as it came in JSON", () =>
    Effect.gen(function* () {
      const link = `/account/tokens/${TOKEN}?add=power.control%3A${UNIT}`;
      const fake = node(({ method, path }) =>
        method === "POST" && path === "/v1/checks"
          ? {
              status: 200,
              json: {
                cursor: CURSOR,
                decisions: [
                  {
                    status: "deny",
                    reason: "The token lacks the rights for this. Its owner can add them.",
                    missing: [
                      { kind: "permission", permission: "power.control", scope: `unit:${UNIT}` },
                    ],
                    extendUrl: link,
                  },
                ],
              },
            }
          : undefined,
      );
      const ran = yield* alloco(["check", "power.restart", "--unit", UNIT], fake);
      assert.strictEqual(ran.code, EXIT.denied);
      assert.strictEqual(ran.out.at(-1), `${ORIGIN}${link}`);
      const json = yield* alloco(["check", "power.restart", "--unit", UNIT, "--json"], fake);
      const printed = yield* parsed(json.out[0]);
      assert.nestedPropertyVal(printed, "decisions[0].extendUrl", link);
    }),
  );

  it.effect("says who can lift a denial no link would, in text alone", () =>
    Effect.gen(function* () {
      const decisions = [
        {
          status: "deny",
          reason: "The token's owner lacks the rights for this.",
          missing: [{ kind: "permission", permission: "node.orgs", scope: "node" }],
          extendUrl: null,
        },
      ];
      const fake = node(() => ({ status: 200, json: { cursor: CURSOR, decisions } }));
      const ran = yield* alloco(["check", "org.create"], fake);
      assert.strictEqual(ran.code, EXIT.denied);
      assert.match(
        ran.out.at(-1) ?? "",
        /^ {2}hint: No approval link can add these here\..*someone who holds “Give and change access to the node” on the node to give them to the owner first\.$/u,
      );
      const json = yield* alloco(["check", "org.create", "--json"], fake);
      const printed = yield* parsed(json.out[0]);
      assert.deepNestedPropertyVal(printed, "decisions", decisions);
    }),
  );
});
