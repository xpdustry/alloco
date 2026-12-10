import { assert, describe, it } from "vitest";

import { approvalHint, entryProblem } from "./approvedDomains.ts";

const HINT = "This domain is approved for your organisation and will be verified immediately.";

describe("org/approvedDomains", () => {
  it("hints only at a hostname an approved domain covers", () => {
    const approved = ["*.example.org", "play.example.com"];
    assert.strictEqual(approvalHint(approved, "play.example.com"), HINT);
    assert.strictEqual(approvalHint(approved, "a.b.example.org"), HINT);
    assert.strictEqual(approvalHint(approved, "*.shop.example.org"), HINT);
    assert.isNull(approvalHint(approved, "example.org"), "a wildcard leaves its apex out");
    assert.isNull(approvalHint(approved, "www.play.example.com"), "an exact name is just itself");
    assert.isNull(approvalHint(approved, ""));
    assert.isNull(approvalHint(undefined, "play.example.com"), "nothing read yet");
    assert.isNull(approvalHint([], "play.example.com"));
  });

  it("hints at nothing the claim form refuses as a hostname", () => {
    assert.isNull(approvalHint(["*.example.org"], "bad host.example.org"));
    assert.isNull(approvalHint(["*.example.org"], "a..example.org"));
  });

  it("reads the hostname as the node does", () => {
    assert.strictEqual(approvalHint(["play.example.com"], "Play.Example.COM."), HINT);
  });

  it("refuses an entry that is no hostname, already listed, or one too many", () => {
    assert.isNull(entryProblem("", []));
    assert.isNull(entryProblem("*.Example.org.", ["example.org"]));
    assert.isNotNull(entryProblem("not a host", []));
    assert.isNotNull(entryProblem("a.*.example.org", []));
    assert.isNotNull(entryProblem("example.org", ["example.org"]));
    const full = Array.from({ length: 64 }, (_, at) => `n${at}.example.org`);
    assert.isNotNull(entryProblem("example.org", full));
  });
});
