import { Access } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./Exit.ts";
import { alloco, CURSOR, node } from "./TestNode.ts";

const ADA = "per_01m83gn9e8ef7bz15dxksj99sv";
const BOB = "per_01m83gn9e8ef7bz15dxksj99sw";
const CAROL = "per_01m83gn9e8ef7bz15dxksj99sx";
const CUSTOM = "rol_01m83gn9e8ef7bz15dxksj99sv";
const AT = "2026-11-23T10:00:00.000Z";

const person = (id: string, username: string, roleId: string | null, disabled = false) => ({
  id,
  username,
  nodeMembership: roleId === null ? null : { id: "mem_01m83gn9e8ef7bz15dxksj99sv", roleId },
  disabled,
  createdAt: AT,
  activeSessionCount: 1,
});

const ADA_WIRE = person(ADA, "ada", Access.NODE_ADMIN_ROLE_ID);

const fakeNode = () =>
  node(({ method }) => {
    if (method === "GET") {
      return {
        status: 200,
        json: {
          cursor: CURSOR,
          people: [ADA_WIRE, person(BOB, "bob", CUSTOM), person(CAROL, "carol", null, true)],
        },
      };
    }
    return { status: method === "POST" ? 201 : 200, json: person(BOB, "bob", null) };
  });

describe("cli/api people", () => {
  it.effect("lists the role each person holds on the node, by name when it is built in", () =>
    Effect.gen(function* () {
      const listed = yield* alloco(["people", "list"], fakeNode());
      assert.strictEqual(listed.code, EXIT.ok);
      const [header, ada, bob, carol] = listed.out;
      assert.match(header ?? "", /^PERSON\s+USERNAME\s+NODE ROLE\s+DISABLED/u);
      assert.match(ada ?? "", new RegExp(`^${ADA}\\s+ada\\s+node admin\\s+no`, "u"));
      assert.match(bob ?? "", new RegExp(`^${BOB}\\s+bob\\s+${CUSTOM}\\s+no`, "u"));
      assert.match(carol ?? "", new RegExp(`^${CAROL}\\s+carol\\s+-\\s+yes`, "u"));
    }),
  );

  it.effect("creates with a username and password only, and updates only enable or disable", () =>
    Effect.gen(function* () {
      const fake = fakeNode();
      const created = yield* alloco(
        ["people", "create", "--username", "bob", "--password-stdin"],
        fake,
        { stdin: "correct horse battery\n" },
      );
      assert.strictEqual(created.code, EXIT.ok);
      const disabled = yield* alloco(["people", "update", BOB, "--disable"], fake);
      assert.strictEqual(disabled.code, EXIT.ok);
      const enabled = yield* alloco(["people", "update", BOB, "--enable"], fake);
      assert.strictEqual(enabled.code, EXIT.ok);
      assert.deepStrictEqual(
        fake.sent.map(({ method, path, body }) => [method, path, body]),
        [
          ["POST", "/v1/people", { username: "bob", password: "correct horse battery" }],
          ["PATCH", `/v1/people/${BOB}`, { disabled: true }],
          ["PATCH", `/v1/people/${BOB}`, { disabled: false }],
        ],
      );
      const nothing = yield* alloco(["people", "update", BOB], fake);
      assert.strictEqual(nothing.code, EXIT.invalid);
      const admin = yield* alloco(["people", "update", BOB, "--admin"], fake);
      assert.strictEqual(admin.code, EXIT.invalid);
      assert.strictEqual(fake.sent.length, 3);
    }),
  );

  it.effect("whoami shows what the credential holds on the node", () =>
    Effect.gen(function* () {
      const fake = node(() => ({
        status: 200,
        json: {
          cursor: CURSOR,
          person: { id: ADA, username: "ada" },
          sessionId: null,
          tokenId: "tok_01m83gn9e8ef7bz15dxksj99sv",
          followsOwner: false,
          node: { ...Access.BUILT_IN_ROLES[0]?.levels, node: "read", access: "none" },
        },
      }));
      const ran = yield* alloco(["auth", "whoami"], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.include(
        ran.out.join("\n"),
        "node:   console write, power write, data full, config full, network write, node read",
      );
    }),
  );

  it.effect("whoami never offers to extend a token that already has its owner's account", () =>
    Effect.gen(function* () {
      const TOKEN = "tok_01m83gn9e8ef7bz15dxksj99sv";
      const asking = (followsOwner: boolean) =>
        node(() => ({
          status: 200,
          json: {
            cursor: CURSOR,
            person: { id: ADA, username: "ada" },
            sessionId: null,
            tokenId: TOKEN,
            followsOwner,
            node: { ...Access.BUILT_IN_ROLES[0]?.levels, node: "none" },
          },
        }));
      const account = yield* alloco(["auth", "whoami"], asking(true));
      assert.include(account.out.join("\n"), `via:    token ${TOKEN} (same as your account)`);
      assert.notInclude(account.out.join("\n"), "extend-url");
      const scoped = yield* alloco(["auth", "whoami"], asking(false));
      assert.include(scoped.out.join("\n"), "extend-url");
    }),
  );
});
