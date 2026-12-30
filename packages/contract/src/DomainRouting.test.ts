import { assert, describe, it } from "vitest";

import * as DomainRouting from "./DomainRouting.ts";

const redirect = (
  to: string,
  more: Partial<DomainRouting.Redirect> = {},
): DomainRouting.Redirect => ({ to, status: 308, preservePath: true, ...more });

describe("DomainRouting", () => {
  it("takes path prefixes ending in /*, one or more segments deep", () => {
    for (const path of [
      "/api/*",
      "/api/users/*",
      "/a.b-c_d~e/*",
      "/@scope/pkg/*",
      "/:id/*",
      `/${"a".repeat(125)}/*`,
    ]) {
      assert.isUndefined(DomainRouting.pathProblem(path), path);
    }
  });

  it("refuses paths that are no plain prefix, saying why", () => {
    const refused: ReadonlyArray<readonly [string, string]> = [
      ["api/*", "start with /"],
      ["/*", "domain's own port"],
      ["/api", "end with /*"],
      ["/api/", "end with /*"],
      ["/api*", "end with /*"],
      ["//api/*", "empty segment"],
      ["/a//b/*", "empty segment"],
      ["/../*", ". or .."],
      ["/api/../admin/*", ". or .."],
      ["/./*", ". or .."],
      ["/a*b/*", "letters, digits"],
      ["/%2e%2e/*", "letters, digits"],
      ["/{http.request.host}/*", "letters, digits"],
      ["/a b/*", "letters, digits"],
      ["/é/*", "letters, digits"],
      [`/${"a".repeat(130)}/*`, "at most 128"],
    ];
    for (const [path, why] of refused) {
      assert.include(DomainRouting.pathProblem(path) ?? "", why, path);
    }
  });

  it("refuses redirects Caddy would misread, that loop, or carry a login", () => {
    for (const to of [
      "https://www.example.com{uri}",
      "https://{env.SECRET}.example.org",
      "https://www.example.com/\\x",
      "https://www.example.com/a b",
      "https://www.exämple.com",
      "/relative",
      "https:new.example.org",
      "https:/new.example.org",
      "https:///new.example.org",
      "https://",
      "https://?x",
      "//new.example.org",
      "https://example.com./elsewhere",
      "ftp://example.org",
      "javascript:alert(1)",
      "https://user:pass@example.org",
      "https://EXAMPLE.com/elsewhere",
      `https://example.org/${"a".repeat(2048)}`,
      `https://example.org/${"^".repeat(700)}`,
      "https://%7b.example",
      "https://a%7Db.example/x",
      "https://%65xample.com/elsewhere",
      "https://user@example.org",
      "https://example.org:bad",
      "ftp://example.org/https://a.com",
    ]) {
      assert.strictEqual(
        DomainRouting.redirectProblem("Example.com", redirect(to))?.pointer,
        "/redirect/to",
        to,
      );
    }
  });

  it("refuses a query or fragment when preserving the request path", () => {
    for (const suffix of ["?x=1", "/#top", "/?"]) {
      const target = redirect(`https://www.example.com${suffix}`);
      assert.strictEqual(
        DomainRouting.redirectProblem("example.com", target)?.pointer,
        "/redirect/preservePath",
        suffix,
      );
    }
  });

  it("refuses a wildcard domain's redirect to a name it covers, not to its apex", () => {
    assert.strictEqual(
      DomainRouting.redirectProblem("*.example.com", redirect("https://a.example.com"))?.pointer,
      "/redirect/to",
    );
    assert.isUndefined(
      DomainRouting.redirectProblem("*.example.com", redirect("https://example.com")),
    );
    assert.isUndefined(
      DomainRouting.redirectProblem("*.example.com", redirect("https://a.b.example.com")),
    );
  });
});
