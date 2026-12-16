import { assert, describe, it } from "vitest";

import * as TokenExtension from "./TokenExtension.ts";

const token = "tok_01h455vb4pex5vsknk084sn02q";
const project = "prj_01h455vb4pex5vsknk084sn02q";
const unit = "unt_01h455vb4pex5vsknk084sn02q";
const org = "org_01h455vb4pex5vsknk084sn02q";

describe("pure/TokenExtension", () => {
  it("builds the link for several additions and reads it back", () => {
    const extension: TokenExtension.Extension = {
      tokenId: token,
      add: [
        { category: "node", level: "write", scope: "node" },
        { category: "config", level: "write", scope: `project:${project}` },
        { category: "power", level: "write", scope: `unit:${unit}` },
        { category: "access", level: "read", scope: `org:${org}` },
      ],
      reason: "update the node and restart the lobby",
    };
    const link = TokenExtension.build(extension);
    assert.strictEqual(
      link,
      `/account/tokens/${token}?add=node%3Awrite&add=config%3Awrite%3A${project}&add=power%3Awrite%3A${unit}&add=access%3Aread%3A${org}&reason=update+the+node+and+restart+the+lobby`,
    );
    const url = new URL(link ?? "", "https://panel.example");
    assert.deepStrictEqual(TokenExtension.parse(url.pathname, url.search), extension);
  });

  it("reads short IDs as it reads long ones", () => {
    const extension: TokenExtension.Extension = {
      tokenId: "tok_k7m4t9",
      add: [
        { category: "config", level: "write", scope: "project:prj_0k7m4t9k7m" },
        { category: "power", level: "write", scope: "unit:unt_k7m4t9k7m4t9" },
        { category: "access", level: "read", scope: "org:org_zt9k7m" },
      ],
      reason: null,
    };
    const url = new URL(TokenExtension.build(extension) ?? "", "https://panel.example");
    assert.deepStrictEqual(TokenExtension.parse(url.pathname, url.search), extension);
    assert.isUndefined(TokenExtension.parseAddition("power:write:unt_k7m4t"));
  });

  it("resolves the link against the node's public address when it has one", () => {
    const add: ReadonlyArray<TokenExtension.Addition> = [
      { category: "node", level: "full", scope: "node" },
    ];
    assert.strictEqual(
      TokenExtension.build({ tokenId: token, add, reason: null }, "https://panel.example/"),
      `https://panel.example/account/tokens/${token}?add=node%3Afull`,
    );
  });

  it("asks the highest level once for each category and place", () => {
    const link = TokenExtension.build({
      tokenId: token,
      add: [
        { category: "data", level: "read", scope: `unit:${unit}` },
        { category: "data", level: "full", scope: `unit:${unit}` },
        { category: "data", level: "write", scope: `unit:${unit}` },
      ],
      reason: null,
    });
    assert.strictEqual(link, `/account/tokens/${token}?add=data%3Afull%3A${unit}`);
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
      `?add=node:read&reason=${encodeURIComponent("a\u0007b\r\nc")}`,
    );
    assert.strictEqual(parsed?.reason, "a b c");
  });

  it("builds no link for an ask that is not valid", () => {
    const add: ReadonlyArray<TokenExtension.Addition> = [
      { category: "node", level: "read", scope: "node" },
    ];
    assert.isUndefined(TokenExtension.build({ tokenId: "tok_nope", add, reason: null }));
    assert.isUndefined(TokenExtension.build({ tokenId: token, add: [], reason: null }));
    assert.isUndefined(
      TokenExtension.build({
        tokenId: token,
        add: [{ category: "node", level: "read", scope: `org:${org}` }],
        reason: null,
      }),
    );
    assert.isUndefined(
      TokenExtension.build({
        tokenId: token,
        add: [{ category: "data", level: "read", scope: `unit:${org}` }],
        reason: null,
      }),
    );
  });

  it("reads a link whole or not at all", () => {
    const path = `/account/tokens/${token}`;
    const refused = [
      [path, ""],
      [path, "?reason=only"],
      [path, "?add=node"],
      [path, "?add=node:none"],
      [path, "?add=node:admin"],
      [path, "?add=root:full"],
      [path, `?add=node:read:${org}`],
      [path, `?add=data:read:${token}`],
      [path, `?add=data:read:unit:${unit}`],
      [path, `?add=data:read:${unit}x`],
      [path, `?add=data:read:${unit}&add=nonsense`],
      [path, `?${"add=node:read&".repeat(TokenExtension.MAX_ADDITIONS + 1)}`],
      ["/account/tokens/tok_short", "?add=node:read"],
      [`/account/sessions/${token}`, "?add=node:read"],
    ] as const;
    for (const [pathname, search] of refused) {
      assert.isUndefined(TokenExtension.parse(pathname, search), `${pathname}${search}`);
    }
    assert.deepStrictEqual(TokenExtension.parse(`${path}/`, `?add=power:write:${unit}`), {
      tokenId: token,
      add: [{ category: "power", level: "write", scope: `unit:${unit}` }],
      reason: null,
    });
  });
});
