import { Access } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, AT, CURSOR, IDS, node, type Sent } from "./TestApi.ts";

const nodeRole = {
  id: IDS.role,
  organisationId: null,
  name: "Deployer",
  permissions: ["node.read", "node.orgs", "node.recipes", "node.settings"],
  builtIn: false,
  revision: 2,
  holders: 1,
};

const membership = {
  id: IDS.membership,
  person: { id: IDS.person, username: "ada", disabled: false },
  roleId: Access.NODE_ADMIN_ROLE_ID,
  scope: "node",
  createdAt: AT,
};

const NODE_ROLES = "/v1/node/roles";
const NODE_INVITES = "/v1/node/invites";
const INVITE_CODE = `${IDS.invite}.code`;
const nodeInvite = {
  id: IDS.invite,
  organisationId: null,
  roleId: Access.NODE_ADMIN_ROLE_ID,
  scope: "node",
  createdBy: IDS.person,
  createdAt: AT,
  expiresAt: AT,
  state: "pending",
  usedBy: null,
};

const fakeNode = () =>
  node(({ method, path }) => {
    if (method === "GET" && path === NODE_ROLES) {
      return { status: 200, json: { cursor: CURSOR, roles: [nodeRole] } };
    }
    if (method === "GET" && path.startsWith("/v1/memberships")) {
      const deployer = {
        ...membership,
        roleId: IDS.role,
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
    return {
      status: method === "PATCH" ? 200 : 201,
      json: path.startsWith("/v1/memberships") ? membership : nodeRole,
    };
  });

const sent = (all: ReadonlyArray<Sent>) =>
  Arr.map(all, ({ method, path, body }) => [method, path, body] as const);

describe("cli/api access commands", () => {
  it.effect("role --node reaches node role endpoints and removes implied permissions", () =>
    Effect.gen(function* () {
      const fake = fakeNode();
      const listed = yield* alloco(["role", "list", "--node"], fake);
      assert.strictEqual(listed.code, EXIT.ok);
      assert.include(listed.out[0] ?? "", "PERMISSIONS");
      assert.include(listed.out[1] ?? "", "node.read, node.orgs, node.recipes, node.settings");

      for (const argv of [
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
        ["role", "duplicate", Access.NODE_ADMIN_ROLE_ID, "--node", "--name", "Copy"],
        [
          "role",
          "update",
          IDS.role,
          "--node",
          "--add",
          "node.access",
          "--remove",
          "node.read",
          "--add",
          "node.settings",
        ],
        ["role", "delete", IDS.role, "--node"],
      ]) {
        assert.strictEqual((yield* alloco(argv, fake)).code, EXIT.ok);
      }

      assert.deepStrictEqual(sent(fake.sent), [
        ["GET", NODE_ROLES, undefined],
        ["POST", NODE_ROLES, { name: "Deployer", permissions: ["node.orgs", "node.recipes"] }],
        ["POST", `${NODE_ROLES}/${Access.NODE_ADMIN_ROLE_ID}/duplicate`, { name: "Copy" }],
        ["GET", NODE_ROLES, undefined],
        [
          "PATCH",
          `${NODE_ROLES}/${IDS.role}`,
          { name: "Deployer", permissions: ["node.access", "node.settings"], revision: 2 },
        ],
        ["DELETE", `${NODE_ROLES}/${IDS.role}`, undefined],
      ]);
    }),
  );

  it.effect("member --node grants, lists, moves and names node roles", () =>
    Effect.gen(function* () {
      const fake = fakeNode();
      const granted = yield* alloco(["member", "grant", IDS.person, "Node Admin", "--node"], fake);
      assert.strictEqual(granted.code, EXIT.ok);
      assert.include(granted.out.join("\n"), "node admin");
      const listed = yield* alloco(["member", "list", "--node"], fake);
      assert.include(listed.out.join("\n"), "Deployer");
      assert.strictEqual(
        (yield* alloco(
          ["member", "update", IDS.membership, "--node", "--role", "node viewer"],
          fake,
        )).code,
        EXIT.ok,
      );
      assert.deepStrictEqual(sent(fake.sent), [
        [
          "POST",
          "/v1/memberships",
          { personId: IDS.person, scope: "node", roleId: Access.NODE_ADMIN_ROLE_ID },
        ],
        ["GET", "/v1/memberships?scope=node", undefined],
        [
          "PATCH",
          `/v1/memberships/${IDS.membership}`,
          { scope: "node", roleId: Access.NODE_VIEWER_ROLE_ID },
        ],
      ]);
    }),
  );

  it.effect("invite --node and --also create, list, preview and withdraw invites", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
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
      const created = yield* alloco(["invite", "create", "Node Admin", "--node"], fake);
      assert.include(created.out[0] ?? "", "invited to node as node admin");
      assert.include(created.out.join("\n"), INVITE_CODE);
      assert.include(
        (yield* alloco(["invite", "list", "--node"], fake)).out.join("\n"),
        IDS.invite,
      );
      assert.match(
        (yield* alloco(["invite", "preview", "--code-env", "INVITE"], fake, {
          env: { INVITE: INVITE_CODE },
        })).out.join("\n"),
        /place:\s+the node/u,
      );
      assert.strictEqual((yield* alloco(["invite", "withdraw", IDS.invite], fake)).code, EXIT.ok);
      assert.deepStrictEqual(sent(fake.sent), [
        ["POST", "/v1/invites", { scope: "node", roleId: Access.NODE_ADMIN_ROLE_ID }],
        ["GET", NODE_INVITES, undefined],
        ["GET", `/v1/invites/preview?code=${encodeURIComponent(INVITE_CODE)}`, undefined],
        ["DELETE", `/v1/invites/${IDS.invite}`, undefined],
      ]);

      const places = { scope: `project:${IDS.project}`, additionalScopes: [`unit:${IDS.unit}`] };
      const held = {
        ...nodeInvite,
        ...places,
        organisationId: IDS.org,
        roleId: Access.VIEWER_ROLE_ID,
      };
      const multi = node(({ method, path }) =>
        method === "POST"
          ? { status: 201, json: { invite: held, code: INVITE_CODE } }
          : path.startsWith("/v1/invites/preview")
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
            : { status: 200, json: { cursor: CURSOR, invites: [held] } },
      );
      const added = yield* alloco(
        ["invite", "create", "viewer", "--project", IDS.project, "--also", `unit:${IDS.unit}`],
        multi,
      );
      assert.include(
        added.out[0] ?? "",
        `invited to project:${IDS.project}, unit:${IDS.unit} as viewer`,
      );
      assert.include(
        (yield* alloco(["invite", "list", "--org", IDS.org], multi)).out.join("\n"),
        `project:${IDS.project}, unit:${IDS.unit}`,
      );
      assert.match(
        (yield* alloco(["invite", "preview", "--code-env", "INVITE"], multi, {
          env: { INVITE: INVITE_CODE },
        })).out.join("\n"),
        /place:\s+acme \/ games\nand:\s+acme \/ web \/ site/u,
      );
    }),
  );

  it.effect(
    "refuses invalid role, member, and invite flag combinations before calling the node",
    () =>
      Effect.gen(function* () {
        const fake = fakeNode();
        const onProject = ["invite", "create", "viewer", "--project", IDS.project];
        for (const argv of [
          ["role", "list", "--node", "--org", IDS.org],
          ["role", "list"],
          ["role", "duplicate", Access.NODE_VIEWER_ROLE_ID, "--name", "Copy"],
          ["member", "grant", IDS.person, "node operator", "--node", "--org", IDS.org],
          ["invite", "create", "Node Admin", "--node", "--org", IDS.org],
          ["invite", "create", "Node Admin"],
          ["invite", "list"],
          [...onProject, "--also", `org:${IDS.org}`],
          [...onProject, "--also", "node"],
          [...onProject, "--also", `project:${IDS.project}`],
          [...onProject, "--also", "project:nowhere"],
        ]) {
          assert.strictEqual((yield* alloco(argv, fake)).code, EXIT.invalid, argv.join(" "));
        }
        assert.deepStrictEqual(fake.sent, []);
      }),
  );
});
