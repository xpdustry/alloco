import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as DnsWire from "./DnsWire.ts";
import * as TestDns from "./TestDns.ts";

const web = TestDns.queryBytes("web", DnsWire.Type.A);

const replace = (bytes: Uint8Array, at: number, value: number) => {
  const copy = Uint8Array.from(bytes);
  copy[at] = value;
  return copy;
};

const rejection = (bytes: Uint8Array) =>
  Result.match(DnsWire.readQuery(bytes), {
    onSuccess: ({ name }) => `read ${name}`,
    onFailure: (failure) =>
      failure._tag === "Ignored" ? "ignored" : TestDns.describe(failure.response).join(),
  });

describe("queries", () => {
  it("reads the question and keeps the client's EDNS support", () => {
    const { name, type, edns } = TestDns.query("Web.Internal", DnsWire.Type.AAAA, true);
    assert.deepStrictEqual({ name, type, edns }, { name: "web.internal", type: 28, edns: true });
    assert.isFalse(TestDns.query("web", DnsWire.Type.A).edns);
    assert.strictEqual(TestDns.query("", DnsWire.Type.NS).name, "");
  });

  it("never answers a response or a message without a header", () => {
    assert.strictEqual(rejection(web.subarray(0, 11)), "ignored");
    assert.strictEqual(rejection(replace(web, 2, 0x81)), "ignored");
  });

  it("answers an error to a message it cannot read", () => {
    assert.strictEqual(rejection(web.subarray(0, 14)), "formatError");
    assert.strictEqual(rejection(web.subarray(0, web.length - 1)), "formatError");
    assert.strictEqual(rejection(replace(web, 5, 2)), "formatError");
    assert.strictEqual(rejection(replace(web, 12, 0xc0)), "formatError");
    assert.strictEqual(rejection(replace(web, 2, 0x28)), "notImplemented");
    assert.strictEqual(rejection(replace(web, web.length - 1, 3)), "refused");
  });
});

describe("responses", () => {
  const query = TestDns.query("web", DnsWire.Type.A);
  const response = DnsWire.respond(query, DnsWire.Rcode.success);

  it("belong to a query only under its ID and question", () => {
    const id = DnsWire.idOf(web);
    const other = TestDns.query("db", DnsWire.Type.A);
    assert.isTrue(DnsWire.answers(query, id, response));
    assert.isFalse(DnsWire.answers(query, id + 1, response));
    assert.isFalse(DnsWire.answers(other, id, response));
    assert.isFalse(DnsWire.answers(query, id, web));
  });

  it("carry an OPT record only for a client that sent one", () => {
    const edns = TestDns.query("web", DnsWire.Type.A, true);
    assert.strictEqual(response[11], 0);
    assert.strictEqual(DnsWire.respond(edns, DnsWire.Rcode.success)[11], 1);
  });
});

it("splits TCP frames wherever the segments fall", () => {
  const bytes = Uint8Array.from([...DnsWire.frame(web), 0]);
  assert.isTrue(Option.isNone(DnsWire.takeFrame(bytes.subarray(0, 1))));
  assert.isTrue(Option.isNone(DnsWire.takeFrame(bytes.subarray(0, web.length + 1))));
  const { message, rest } = Option.getOrThrow(DnsWire.takeFrame(bytes));
  assert.deepStrictEqual(message, web);
  assert.deepStrictEqual(rest, Uint8Array.from([0]));
});
