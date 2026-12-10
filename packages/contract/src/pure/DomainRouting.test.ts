import { assert, describe, it } from "vitest";

import * as DomainRouting from "./DomainRouting.ts";

const redirect = (
  to: string,
  more: Partial<DomainRouting.Redirect> = {},
): DomainRouting.Redirect => ({ to, status: 308, preservePath: true, ...more });

const route = (path: string): DomainRouting.PathRoute => ({ path, stripPrefix: false });

describe("pure/DomainRouting", () => {
  it("takes path prefixes ending in /*, one or more segments deep", () => {
    for (const path of ["/api/*", "/v1/users/*", "/a.b-c_d~e/*", "/@scope/pkg/*", "/:id/*"]) {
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

  it("points at the first refused route, duplicates compared without case", () => {
    assert.isUndefined(DomainRouting.routesProblem([route("/api/*"), route("/api/v2/*")]));
    assert.deepStrictEqual(DomainRouting.routesProblem([route("/api/*"), route("bad")]), {
      pointer: "/routes/1/path",
      detail: "Path must start with /, such as /api/*.",
    });
    assert.deepStrictEqual(DomainRouting.routesProblem([route("/api/*"), route("/API/*")]), {
      pointer: "/routes/1/path",
      detail: "/API/* is already routed by Route 1 (paths are case-insensitive).",
    });
    const many = Array.from({ length: 33 }, (_, index) => route(`/r${index}/*`));
    assert.deepInclude(DomainRouting.routesProblem(many), { pointer: "/routes" });
    assert.isUndefined(DomainRouting.routesProblem(many.slice(0, 32)));
  });

  it("orders routes longest prefix first, ties by path", () => {
    const ordered = DomainRouting.byPrecedence([
      route("/b/*"),
      route("/api/*"),
      route("/api/v2/*"),
      route("/a/*"),
    ]);
    assert.deepStrictEqual(
      ordered.map((each) => each.path),
      ["/api/v2/*", "/api/*", "/a/*", "/b/*"],
    );
  });

  it("takes absolute http(s) redirects off the domain's own name", () => {
    for (const to of [
      "https://www.example.com",
      "https://www.example.com/",
      "https://new.example.org/base",
      "http://legacy.example.net:8080/x",
    ]) {
      assert.isUndefined(DomainRouting.redirectProblem("example.com", redirect(to)), to);
    }
    assert.isUndefined(
      DomainRouting.redirectProblem(
        "example.com",
        redirect("https://www.example.com/landing?ref=old#top", { preservePath: false }),
      ),
    );
  });

  it("refuses redirects Caddy would read as a placeholder, that loop, or carry a login", () => {
    const refused: ReadonlyArray<readonly [DomainRouting.Redirect, string]> = [
      [redirect("https://www.example.com{uri}"), "/redirect/to"],
      [redirect("https://{env.SECRET}.example.org"), "/redirect/to"],
      [redirect("https://www.example.com/\\x"), "/redirect/to"],
      [redirect("https://www.example.com/a b"), "/redirect/to"],
      [redirect("https://www.exämple.com"), "/redirect/to"],
      [redirect("/relative"), "/redirect/to"],
      [redirect("https:new.example.org"), "/redirect/to"],
      [redirect("https:/new.example.org"), "/redirect/to"],
      [redirect("https:///new.example.org"), "/redirect/to"],
      [redirect("https://"), "/redirect/to"],
      [redirect("https://?x"), "/redirect/to"],
      [redirect("//new.example.org"), "/redirect/to"],
      [redirect("https://example.com./elsewhere"), "/redirect/to"],
      [redirect("ftp://example.org"), "/redirect/to"],
      [redirect("javascript:alert(1)"), "/redirect/to"],
      [redirect("https://user:pass@example.org"), "/redirect/to"],
      [redirect("https://EXAMPLE.com/elsewhere"), "/redirect/to"],
      [redirect("https://www.example.com?x=1"), "/redirect/preservePath"],
      [redirect("https://www.example.com/#top"), "/redirect/preservePath"],
      [redirect("https://www.example.com/?"), "/redirect/preservePath"],
      [redirect(`https://example.org/${"a".repeat(2048)}`), "/redirect/to"],
      [redirect(`https://example.org/${"^".repeat(700)}`), "/redirect/to"],
      [redirect("https://%7b.example"), "/redirect/to"],
      [redirect("https://a%7Db.example/x"), "/redirect/to"],
      [redirect("https://%65xample.com/elsewhere"), "/redirect/to"],
    ];
    for (const [given, pointer] of refused) {
      assert.strictEqual(
        DomainRouting.redirectProblem("example.com", given)?.pointer,
        pointer,
        given.to,
      );
    }
  });

  it("keeps a redirect URL as browsers read it, a bare host as typed", () => {
    const kept: ReadonlyArray<readonly [string, string]> = [
      ["https://x.example", "https://x.example"],
      ["https://x.example/", "https://x.example/"],
      ["https://x.example/base", "https://x.example/base"],
      ["https://x.example/base/", "https://x.example/base/"],
      ["HTTPS://X.Example", "https://x.example"],
      ["https://x.example:443/", "https://x.example/"],
      ["http://x.example:8080", "http://x.example:8080"],
      ["https://x.example?a=1", "https://x.example/?a=1"],
      ["https://x.example#top", "https://x.example/#top"],
      ["https://x.example/a^b", "https://x.example/a%5Eb"],
    ];
    for (const [to, canonical] of kept) {
      assert.isUndefined(
        DomainRouting.redirectProblem("example.com", redirect(to, { preservePath: false })),
        to,
      );
      assert.strictEqual(DomainRouting.canonicalRedirect(to), canonical, to);
      assert.strictEqual(DomainRouting.canonicalRedirect(canonical), canonical, `${to} twice`);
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

  it("takes back what it stores: the canonical form checks and canonicalises unchanged", () => {
    const taken: ReadonlyArray<DomainRouting.Redirect> = [
      redirect("https://xn--bcher-kva.example/a"),
      redirect("HTTPS://WWW.Example.ORG/Base"),
      redirect("https://x.example:443"),
      redirect("http://x.example:80/"),
      redirect("https://x.example"),
      redirect("https://x.example/"),
      redirect("https://x.example/path/"),
      redirect("https://x.example/a^b"),
      redirect("https://x.example/landing?ref=old#top", { preservePath: false }),
      redirect("https://x.example#top", { preservePath: false }),
    ];
    for (const given of taken) {
      assert.isUndefined(DomainRouting.redirectProblem("example.com", given), given.to);
      const canonical = DomainRouting.canonicalRedirect(given.to);
      assert.isUndefined(
        DomainRouting.redirectProblem("example.com", { ...given, to: canonical }),
        canonical,
      );
      assert.strictEqual(DomainRouting.canonicalRedirect(canonical), canonical, given.to);
    }
  });
});
