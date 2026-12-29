import { assert, describe, it } from "vitest";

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
