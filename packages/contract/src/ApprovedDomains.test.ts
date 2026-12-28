import { assert, describe, it } from "vitest";

import { ApprovedDomains } from "./Gateway.ts";

const { approves, approving, normalize } = ApprovedDomains;

describe("ApprovedDomains", () => {
  it("approves an exact hostname alone", () => {
    assert.isTrue(approves("example.org", "example.org"));
    assert.isFalse(approves("example.org", "www.example.org"));
    assert.isFalse(approves("example.org", "*.example.org"));
    assert.isFalse(approves("example.org", "notexample.org"));
  });

  it("approves every name beneath a wildcard, at any depth, but not its apex", () => {
    assert.isTrue(approves("*.example.org", "www.example.org"));
    assert.isTrue(approves("*.example.org", "a.b.c.example.org"));
    assert.isFalse(approves("*.example.org", "example.org"));
    assert.isFalse(approves("*.example.org", "badexample.org"));
    assert.isFalse(approves("*.example.org", "example.org.evil.com"));
  });

  it("approves a wildcard claim only beneath a wildcard entry", () => {
    assert.isTrue(approves("*.example.org", "*.example.org"));
    assert.isTrue(approves("*.example.org", "*.app.example.org"));
    assert.isFalse(approves("*.app.example.org", "*.example.org"));
  });

  it("ignores case, surrounding blanks and a trailing dot", () => {
    assert.strictEqual(normalize("  WWW.Example.ORG. "), "www.example.org");
    assert.isTrue(approves("*.EXAMPLE.org", "Www.example.org."));
    assert.isTrue(approves("example.org.", "EXAMPLE.ORG"));
  });

  it("names the exact entry first, else the longest wildcard", () => {
    const entries = ["*.example.org", "*.app.example.org", "api.app.example.org"];
    assert.strictEqual(approving(entries, "api.app.example.org"), "api.app.example.org");
    assert.strictEqual(approving(entries, "web.app.example.org"), "*.app.example.org");
    assert.strictEqual(approving(entries, "www.example.org"), "*.example.org");
    assert.isUndefined(approving(entries, "example.org"));
    assert.isUndefined(approving([], "example.org"));
  });

  it("weighs wildcards by their normalised length", () => {
    const entries = ["   *.example.org.   ", "*.app.example.org"];
    assert.strictEqual(approving(entries, "web.app.example.org"), "*.app.example.org");
    assert.strictEqual(approving(entries.toReversed(), "web.app.example.org"), "*.app.example.org");
  });
});
