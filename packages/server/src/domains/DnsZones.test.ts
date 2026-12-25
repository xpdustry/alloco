import { assert, describe, it } from "@effect/vitest";

import * as Zones from "./DnsZones.ts";

describe("domains/Zones", () => {
  it("takes the registrable domain for a hostname's zone, however deep the name", () => {
    assert.strictEqual(Zones.of("example.com"), "example.com");
    assert.strictEqual(Zones.of("a.b.example.com"), "example.com");
    assert.strictEqual(Zones.of("*.example.com"), "example.com");
    assert.strictEqual(Zones.of("shop.example.co.uk"), "example.co.uk");
    assert.strictEqual(Zones.of("play.example.internal"), "example.internal");
  });

  it("keeps each customer of a shared suffix in a zone of its own", () => {
    assert.strictEqual(Zones.of("blog.alice.github.io"), "alice.github.io");
    assert.strictEqual(Zones.of("alice.github.io"), "alice.github.io");
    assert.strictEqual(Zones.of("app.bob.pages.dev"), "bob.pages.dev");
  });

  it("has no zone for a public suffix", () => {
    for (const suffix of ["com", "co.uk", "github.io", "pages.dev", "*.co.uk"]) {
      assert.isNull(Zones.of(suffix), suffix);
    }
  });

  it("covers a name and what lies beneath it, never a name that only ends alike", () => {
    assert.isTrue(Zones.covers("example.com", "example.com"));
    assert.isTrue(Zones.covers("example.com", "a.b.example.com"));
    assert.isTrue(Zones.covers("example.com", "*.example.com"));
    assert.isFalse(Zones.covers("example.com", "badexample.com"));
    assert.isFalse(Zones.covers("a.example.com", "example.com"));
  });

  it("touches a zone a wildcard holds in part, beneath its base", () => {
    assert.isTrue(Zones.touches("sub.example.com", "*.example.com"));
    assert.isTrue(Zones.touches("a.sub.example.com", "*.example.com"));
    assert.isTrue(Zones.touches("example.com", "*.example.com"));
    assert.isFalse(Zones.touches("example.com", "*.sub.badexample.com"));
    assert.isFalse(Zones.touches("sub.example.com", "play.example.com"));
    assert.isFalse(Zones.touches("subexample.com", "*.example.com"));
  });
});
