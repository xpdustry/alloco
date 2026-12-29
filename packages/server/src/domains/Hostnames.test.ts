import { assert, describe, it } from "@effect/vitest";

import * as Hostnames from "./Hostnames.ts";

describe("domains/Hostnames", () => {
  it("takes the registrable domain for a hostname's zone, however deep the name", () => {
    assert.strictEqual(Hostnames.zoneOf("example.com"), "example.com");
    assert.strictEqual(Hostnames.zoneOf("a.b.example.com"), "example.com");
    assert.strictEqual(Hostnames.zoneOf("*.example.com"), "example.com");
    assert.strictEqual(Hostnames.zoneOf("shop.example.co.uk"), "example.co.uk");
    assert.strictEqual(Hostnames.zoneOf("play.example.internal"), "example.internal");
  });

  it("keeps each customer of a shared suffix in a zone of its own", () => {
    assert.strictEqual(Hostnames.zoneOf("blog.alice.github.io"), "alice.github.io");
    assert.strictEqual(Hostnames.zoneOf("alice.github.io"), "alice.github.io");
    assert.strictEqual(Hostnames.zoneOf("app.bob.pages.dev"), "bob.pages.dev");
  });

  it("has no zone for a public suffix", () => {
    for (const suffix of ["com", "co.uk", "github.io", "pages.dev", "*.co.uk"]) {
      assert.isNull(Hostnames.zoneOf(suffix), suffix);
    }
  });

  it("covers a name and what lies beneath it, never a name that only ends alike", () => {
    assert.isTrue(Hostnames.covers("example.com", "example.com"));
    assert.isTrue(Hostnames.covers("example.com", "a.b.example.com"));
    assert.isTrue(Hostnames.covers("example.com", "*.example.com"));
    assert.isFalse(Hostnames.covers("example.com", "badexample.com"));
    assert.isFalse(Hostnames.covers("a.example.com", "example.com"));
  });
});
