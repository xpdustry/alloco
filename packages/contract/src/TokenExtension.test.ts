import { assert, describe, it } from "vitest";

import { PERMISSION_IDS, PERMISSIONS } from "./Permissions.ts";
import { kindOfScope, reaches } from "./PermissionScopes.ts";
import * as TokenExtension from "./TokenExtension.ts";

const token = "tok_01h455vb4pex5vsknk084sn02q";
const project = "prj_01h455vb4pex5vsknk084sn02q";
const unit = "unt_01h455vb4pex5vsknk084sn02q";
const org = "org_01h455vb4pex5vsknk084sn02q";

describe("TokenExtension", () => {
  it("builds the link for several additions and reads it back", () => {
    const extension: TokenExtension.Extension = {
      tokenId: token,
      add: [
        { permission: "node.settings", scope: "node" },
        { permission: "settings.write", scope: `project:${project}` },
        { permission: "power.control", scope: `unit:${unit}` },
        { permission: "members.read", scope: `org:${org}` },
      ],
      reason: "update the node and restart the lobby",
    };
    const link = TokenExtension.build(extension);
    assert.strictEqual(
      link,
      `/account/tokens/${token}?add=node.settings&add=settings.write%3A${project}&add=power.control%3A${unit}&add=members.read%3A${org}&reason=update+the+node+and+restart+the+lobby`,
    );
    const url = new URL(link ?? "", "https://panel.example");
    assert.deepStrictEqual(TokenExtension.parse(url.pathname, url.search), extension);
  });

  it("reads short IDs as it reads long ones", () => {
    const extension: TokenExtension.Extension = {
      tokenId: "tok_k7m4t9",
      add: [
        { permission: "settings.write", scope: "project:prj_0k7m4t9k7m" },
        { permission: "power.control", scope: "unit:unt_k7m4t9k7m4t9" },
        { permission: "members.read", scope: "org:org_zt9k7m" },
      ],
      reason: null,
    };
    const url = new URL(TokenExtension.build(extension) ?? "", "https://panel.example");
    assert.deepStrictEqual(TokenExtension.parse(url.pathname, url.search), extension);
    assert.isUndefined(TokenExtension.parseAddition("power.control:unt_k7m4t"));
  });

  it("resolves the link against the node's public address when it has one", () => {
    const add: ReadonlyArray<TokenExtension.Addition> = [
      { permission: "node.settings", scope: "node" },
    ];
    assert.strictEqual(
      TokenExtension.build({ tokenId: token, add, reason: null }, "https://panel.example/"),
      `https://panel.example/account/tokens/${token}?add=node.settings`,
    );
  });

  it("asks each permission once on each place, in the order first asked", () => {
    const link = TokenExtension.build({
      tokenId: token,
      add: [
        { permission: "files.write", scope: `unit:${unit}` },
        { permission: "files.read", scope: `unit:${unit}` },
        { permission: "files.write", scope: `unit:${unit}` },
        { permission: "files.write", scope: `project:${project}` },
      ],
      reason: null,
    });
    assert.strictEqual(
      link,
      `/account/tokens/${token}?add=files.write%3A${unit}&add=files.read%3A${unit}&add=files.write%3A${project}`,
    );
  });

  it("keeps a reason to one printable line of bounded length", () => {
    assert.strictEqual(
      TokenExtension.cleanReason("  deploy\u001b[31m\nthe‮ new\u0000 build\t "),
      "deploy [31m the new build",
    );
    assert.strictEqual(TokenExtension.cleanReason(" \n​ "), null);
    const long = TokenExtension.cleanReason("é".repeat(500));
    assert.strictEqual(Array.from(long ?? "").length, TokenExtension.MAX_REASON_LENGTH);
    const parsed = TokenExtension.parse(
      `/account/tokens/${token}`,
      `?add=node.read&reason=${encodeURIComponent("a\u0007b\r\nc")}`,
    );
    assert.strictEqual(parsed?.reason, "a b c");
  });

  it("builds no link for an ask that is not valid", () => {
    const add: ReadonlyArray<TokenExtension.Addition> = [
      { permission: "node.read", scope: "node" },
    ];
    assert.isUndefined(TokenExtension.build({ tokenId: "tok_nope", add, reason: null }));
    assert.isUndefined(TokenExtension.build({ tokenId: token, add: [], reason: null }));
    assert.isUndefined(
      TokenExtension.build({
        tokenId: token,
        add: [{ permission: "people.manage", scope: `org:${org}` }],
        reason: null,
      }),
    );
    assert.isUndefined(
      TokenExtension.build({
        tokenId: token,
        add: [{ permission: "files.read", scope: `unit:${org}` }],
        reason: null,
      }),
    );
  });

  it("fits every permission, each where it does something, in one link", () => {
    const where = {
      node: "node",
      org: `org:${org}`,
      project: `project:${project}`,
      unit: `unit:${unit}`,
    } as const;
    const everything: ReadonlyArray<TokenExtension.Addition> = PERMISSIONS.map((each) => ({
      permission: each.id,
      scope: where[each.reach],
    }));
    const link = TokenExtension.build({ tokenId: token, add: everything, reason: null });
    assert.isDefined(link);
    const url = new URL(link ?? "", "https://panel.example");
    assert.lengthOf(TokenExtension.parse(url.pathname, url.search)?.add ?? [], everything.length);
    // All that works on three places is more than one page should ask at once.
    const places = [where.unit, where.project, where.org];
    const thrice = places.flatMap((scope) =>
      PERMISSION_IDS.filter((permission) => reaches(permission, kindOfScope(scope))).map(
        (permission) => ({ permission, scope }),
      ),
    );
    assert.isAbove(thrice.length, TokenExtension.MAX_ADDITIONS);
    assert.isUndefined(TokenExtension.build({ tokenId: token, add: thrice, reason: null }));
  });

  it("refuses a permission asked where it does nothing, and says where to ask it", () => {
    assert.isUndefined(TokenExtension.parseAddition(`servers.create:${unit}`));
    assert.isDefined(TokenExtension.parseAddition(`servers.create:${project}`));
    assert.isUndefined(
      TokenExtension.build({
        tokenId: token,
        add: [{ permission: "projects.manage", scope: `unit:${unit}` }],
        reason: null,
      }),
    );
    assert.strictEqual(
      TokenExtension.misplaced(`servers.create:${unit}`),
      "servers.create does nothing on a server: ask for it on a project (prj_...), its organisation or the whole node",
    );
    assert.strictEqual(
      TokenExtension.misplaced(`node.read:${org}`),
      "node.read does nothing on an organisation: ask for it on the whole node, with no ID",
    );
    assert.isUndefined(TokenExtension.misplaced(`power.control:${unit}`), "it reads");
    assert.isUndefined(
      TokenExtension.misplaced("power:write"),
      "not spelled right is another matter",
    );
  });

  it("reads a link whole or not at all", () => {
    const path = `/account/tokens/${token}`;
    const refused = [
      [path, ""],
      [path, "?reason=only"],
      [path, "?add=node"],
      [path, "?add=node:read"],
      [path, `?add=power:write:${unit}`],
      [path, "?add=power.control:node"],
      [path, "?add=root.full"],
      [path, `?add=node.read:${org}`],
      [path, `?add=files.read:${token}`],
      [path, `?add=files.read:unit:${unit}`],
      [path, `?add=files.read:${unit}x`],
      [path, `?add=files.read:${unit}&add=nonsense`],
      [path, `?${"add=node.read&".repeat(TokenExtension.MAX_ADDITIONS + 1)}`],
      ["/account/tokens/tok_short", "?add=node.read"],
      [`/account/sessions/${token}`, "?add=node.read"],
    ] as const;
    for (const [pathname, search] of refused) {
      assert.isUndefined(TokenExtension.parse(pathname, search), `${pathname}${search}`);
    }
    assert.deepStrictEqual(TokenExtension.parse(`${path}/`, `?add=power.control:${unit}`), {
      tokenId: token,
      add: [{ permission: "power.control", scope: `unit:${unit}` }],
      reason: null,
    });
  });
});
