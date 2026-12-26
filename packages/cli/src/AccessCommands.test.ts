import { Access } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, type Sent } from "./TestApi.ts";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const ROLE = "rol_01m83gn9e8ef7bz15dxksj99sv";
const PERSON = "per_01m83gn9e8ef7bz15dxksj99sv";
const MEMBERSHIP = "mem_01m83gn9e8ef7bz15dxksj99sv";
const AT = "2026-11-23T10:00:00.000Z";

const nodeRole = {
  id: ROLE,
  organisationId: null,
  name: "Deployer",
  permissions: ["node.read", "node.orgs", "node.recipes", "node.settings"],
  builtIn: false,
  revision: 2,
  holders: 1,
};

const membership = {
  id: MEMBERSHIP,
  person: { id: PERSON, username: "ada", disabled: false },
  roleId: Access.NODE_ADMIN_ROLE_ID,
  scope: "node",
  createdAt: AT,
};

const NODE_ROLES = "/v1/node/roles";

/** A node holding one custom node role and answering every write as `json`. */
const fakeNode = () =>
  node(({ method, path }) => {
    if (method === "GET" && path === NODE_ROLES) {
      return { status: 200, json: { cursor: CURSOR, roles: [nodeRole] } };
    }
    if (method === "GET" && path.startsWith("/v1/memberships")) {
      const deployer = {
        ...membership,
        roleId: ROLE,
        person: { ...membership.person, username: "bea" },
      };
      const { id, name, permissions, builtIn } = nodeRole;
      return {
        status: 200,
        json: {
          cursor: CURSOR,
          memberships: [membership, deployer],
          roles: [{ id, name, permissions, builtIn }],
          places: [{ scope: "node", kind: "node", orgId: null, projectId: null, path: [] }],
        },
      };
    }
    if (method === "DELETE") return { status: 204 };
    const status = method === "PATCH" ? 200 : 201;
    return { status, json: path.startsWith("/v1/memberships") ? membership : nodeRole };
  });

const sent = (all: ReadonlyArray<Sent>) =>
  Arr.map(all, ({ method, path, body }) => [method, path, body] as const);

describe("cli/api role --node", () => {
  it.effect("reaches each of the node's role endpoints in place of an organisation's", () =>
    Effect.gen(function* () {
      const fake = fakeNode();
      const listed = yield* alloco(["role", "list", "--node"], fake);
      assert.strictEqual(listed.code, EXIT.ok);
      assert.include(listed.out.join("\n"), "Deployer");
      assert.include(listed.out[0] ?? "", "PERMISSIONS");
      assert.include(listed.out[1] ?? "", "node.read, node.orgs, node.recipes, node.settings");

      const created = yield* alloco(
        [
          "role",
          "create",
          "--node",
          "--name",
          "Deployer",
          "--permission",
          "node.orgs",
          "--permission",
          "node.recipes",
        ],
        fake,
      );
      assert.strictEqual(created.code, EXIT.ok);
      const duplicated = yield* alloco(
        ["role", "duplicate", Access.NODE_ADMIN_ROLE_ID, "--node", "--name", "Copy"],
        fake,
      );
      assert.strictEqual(duplicated.code, EXIT.ok);
      const updated = yield* alloco(
        [
          "role",
          "update",
          ROLE,
          "--node",
          "--add",
          "node.access",
          "--remove",
          "node.read",
          "--add",
          "node.settings",
        ],
        fake,
      );
      assert.strictEqual(updated.code, EXIT.ok);
      const deleted = yield* alloco(["role", "delete", ROLE, "--node"], fake);
      assert.strictEqual(deleted.code, EXIT.ok);

      assert.deepStrictEqual(sent(fake.sent), [
        ["GET", NODE_ROLES, undefined],
        ["POST", NODE_ROLES, { name: "Deployer", permissions: ["node.orgs", "node.recipes"] }],
        ["POST", `${NODE_ROLES}/${Access.NODE_ADMIN_ROLE_ID}/duplicate`, { name: "Copy" }],
        ["GET", NODE_ROLES, undefined],
        [
          "PATCH",
          `${NODE_ROLES}/${ROLE}`,
          // Taking node.read away takes all that includes it; what is added comes after.
          { name: "Deployer", permissions: ["node.access", "node.settings"], revision: 2 },
        ],
        ["DELETE", `${NODE_ROLES}/${ROLE}`, undefined],
      ]);
    }),
  );

  it.effect("takes --org or --node, never both, and a built-in copy needs one", () =>
    Effect.gen(function* () {
      const fake = fakeNode();
      const both = yield* alloco(["role", "list", "--node", "--org", ORG], fake);
      assert.strictEqual(both.code, EXIT.invalid);
      const neither = yield* alloco(["role", "list"], fake);
      assert.strictEqual(neither.code, EXIT.invalid);
      const homeless = yield* alloco(
        ["role", "duplicate", Access.NODE_VIEWER_ROLE_ID, "--name", "Copy"],
        fake,
      );
      assert.strictEqual(homeless.code, EXIT.invalid);
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});

describe("cli/api member --node", () => {
  it.effect("grants, lists, moves and names the node's built-in roles", () =>
    Effect.gen(function* () {
      const fake = fakeNode();
      const granted = yield* alloco(["member", "grant", PERSON, "Node Admin", "--node"], fake);
      assert.strictEqual(granted.code, EXIT.ok);
      assert.include(granted.out.join("\n"), "node admin");
      const listed = yield* alloco(["member", "list", "--node"], fake);
      assert.strictEqual(listed.code, EXIT.ok);
      assert.include(listed.out.join("\n"), "node admin");
      assert.include(listed.out.join("\n"), "Deployer", "a custom role by the name its list gives");
      const moved = yield* alloco(
        ["member", "update", MEMBERSHIP, "--node", "--role", "node viewer"],
        fake,
      );
      assert.strictEqual(moved.code, EXIT.ok);
      assert.deepStrictEqual(sent(fake.sent), [
        [
          "POST",
          "/v1/memberships",
          { personId: PERSON, scope: "node", roleId: Access.NODE_ADMIN_ROLE_ID },
        ],
        ["GET", "/v1/memberships?scope=node", undefined],
        [
          "PATCH",
          `/v1/memberships/${MEMBERSHIP}`,
          { scope: "node", roleId: Access.NODE_VIEWER_ROLE_ID },
        ],
      ]);
      const operator = yield* alloco(
        ["member", "grant", PERSON, "node operator", "--node", "--org", ORG],
        fake,
      );
      assert.strictEqual(operator.code, EXIT.invalid);
    }),
  );
});

const INVITE = "inv_01m83gn9e8ef7bz15dxksj99sv";
const INVITE_CODE = "inv_01m83gn9e8ef7bz15dxksj99sv.code";

const nodeInvite = {
  id: INVITE,
  organisationId: null,
  roleId: Access.NODE_ADMIN_ROLE_ID,
  scope: "node",
  createdBy: PERSON,
  createdAt: AT,
  expiresAt: AT,
  state: "pending",
  usedBy: null,
};

const NODE_INVITES = "/v1/node/invites";

/** A node holding one pending invite to itself. */
const invitingNode = () =>
  node(({ method, path }) => {
    if (method === "GET" && path === NODE_INVITES) {
      return { status: 200, json: { cursor: CURSOR, invites: [nodeInvite] } };
    }
    if (method === "GET") {
      return {
        status: 200,
        json: {
          organisationName: null,
          roleName: "Node Admin",
          scope: "node",
          scopeName: null,
          expiresAt: AT,
        },
      };
    }
    if (method === "DELETE") return { status: 204 };
    return { status: 201, json: { invite: nodeInvite, code: INVITE_CODE } };
  });

describe("cli/api invite --node", () => {
  it.effect("invites a Node Admin, lists the node's invites, previews one and withdraws it", () =>
    Effect.gen(function* () {
      const fake = invitingNode();
      const created = yield* alloco(["invite", "create", "Node Admin", "--node"], fake);
      assert.strictEqual(created.code, EXIT.ok);
      assert.include(created.out[0] ?? "", "invited to node as node admin");
      assert.include(created.out.join("\n"), INVITE_CODE);

      const listed = yield* alloco(["invite", "list", "--node"], fake);
      assert.strictEqual(listed.code, EXIT.ok);
      assert.include(listed.out.join("\n"), INVITE);

      const previewed = yield* alloco(["invite", "preview", "--code-env", "INVITE"], fake, {
        env: { INVITE: INVITE_CODE },
      });
      assert.strictEqual(previewed.code, EXIT.ok);
      assert.match(previewed.out.join("\n"), /place:\s+the node/u);

      const withdrawn = yield* alloco(["invite", "withdraw", INVITE], fake);
      assert.strictEqual(withdrawn.code, EXIT.ok);

      assert.deepStrictEqual(sent(fake.sent), [
        ["POST", "/v1/invites", { scope: "node", roleId: Access.NODE_ADMIN_ROLE_ID }],
        ["GET", NODE_INVITES, undefined],
        ["GET", `/v1/invites/preview?code=${encodeURIComponent(INVITE_CODE)}`, undefined],
        ["DELETE", `/v1/invites/${INVITE}`, undefined],
      ]);
    }),
  );

  it.effect("takes one place to invite to, and --org or --node to list", () =>
    Effect.gen(function* () {
      const fake = invitingNode();
      const both = yield* alloco(["invite", "create", "Node Admin", "--node", "--org", ORG], fake);
      assert.strictEqual(both.code, EXIT.invalid);
      const nowhere = yield* alloco(["invite", "create", "Node Admin"], fake);
      assert.strictEqual(nowhere.code, EXIT.invalid);
      const unlisted = yield* alloco(["invite", "list"], fake);
      assert.strictEqual(unlisted.code, EXIT.invalid);
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});

const PROJECT_SCOPE = "project:prj_01m83gn9e8ef7bz15dxksj99sv";
const UNIT_SCOPE = "unit:unt_01m83gn9e8ef7bz15dxksj99sv";

/** A node holding one pending invite to a project and a unit. */
const sharingNode = () => {
  const places = { scope: PROJECT_SCOPE, additionalScopes: [UNIT_SCOPE] };
  const held = {
    ...nodeInvite,
    ...places,
    organisationId: ORG,
    roleId: Access.VIEWER_ROLE_ID,
  };
  return node(({ method, path }) => {
    if (method === "POST") return { status: 201, json: { invite: held, code: INVITE_CODE } };
    return path.startsWith("/v1/invites/preview")
      ? {
          status: 200,
          json: {
            ...places,
            organisationName: "acme",
            roleName: "Viewer",
            scopeName: "acme / games",
            additionalScopeNames: ["acme / web / site"],
            expiresAt: AT,
          },
        }
      : { status: 200, json: { cursor: CURSOR, invites: [held] } };
  });
};

describe("cli/api invite create --also", () => {
  const onProject = ["invite", "create", "viewer", "--project", PROJECT_SCOPE.slice(8)];

  it.effect("invites to several projects and units at once, and shows each of them", () =>
    Effect.gen(function* () {
      const fake = sharingNode();
      const created = yield* alloco([...onProject, "--also", UNIT_SCOPE], fake);
      assert.strictEqual(created.code, EXIT.ok);
      assert.include(created.out[0] ?? "", `invited to ${PROJECT_SCOPE}, ${UNIT_SCOPE} as viewer`);
      const listed = yield* alloco(["invite", "list", "--org", ORG], fake);
      assert.include(listed.out.join("\n"), `${PROJECT_SCOPE}, ${UNIT_SCOPE}`);
      const previewed = yield* alloco(["invite", "preview", "--code-env", "INVITE"], fake, {
        env: { INVITE: INVITE_CODE },
      });
      assert.match(previewed.out.join("\n"), /place:\s+acme \/ games\nand:\s+acme \/ web \/ site/u);
      assert.deepStrictEqual(sent(fake.sent)[0], [
        "POST",
        "/v1/invites",
        {
          scope: PROJECT_SCOPE,
          additionalScopes: [UNIT_SCOPE],
          roleId: Access.VIEWER_ROLE_ID,
        },
      ]);
    }),
  );

  it.effect("refuses a whole organisation, the node, a repeated or an unreadable place", () =>
    Effect.gen(function* () {
      const fake = sharingNode();
      for (const place of [`org:${ORG}`, "node", PROJECT_SCOPE, "project:nowhere"]) {
        const refused = yield* alloco([...onProject, "--also", place], fake);
        assert.strictEqual(refused.code, EXIT.invalid, place);
      }
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});
