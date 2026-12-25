import { assert, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as Pb from "./Protobuf.ts";

const Inner = Pb.message("test.Inner", { name: Pb.string(1), big: Pb.int64(2) });
const Outer = Pb.message("test.v1.Outer", {
  id: Pb.string(1),
  raw: Pb.bytes(2),
  labels: Pb.stringMap(4),
  inner: Pb.embedded(5, Inner),
  items: Pb.list(6, Inner),
  by_name: Pb.messageMap(16, Inner),
  on: Pb.bool(7),
});

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

it("writes and reads the proto3 wire format", () => {
  const written = Result.getOrThrow(
    Outer.encode({
      id: "a",
      raw: new Uint8Array([1, 2]),
      labels: { k: "v" },
      inner: { name: "n", big: 300 },
      items: [{ name: "x" }],
      by_name: { y: { big: 1 } },
      on: true,
    }),
  );
  // `protoc --encode` of the same message, fields in number order.
  assert.strictEqual(
    hex(written),
    "0a0161" +
      "12020102" +
      "22060a016b120176" +
      "2a060a016e10ac02" +
      "32030a0178" +
      "3801" +
      "8201070a0179120210" +
      "01",
  );
  assert.deepStrictEqual(Result.getOrThrow(Outer.decode(written)), {
    id: "a",
    raw: new Uint8Array([1, 2]),
    labels: { k: "v" },
    inner: { name: "n", big: 300 },
    items: [{ name: "x", big: 0 }],
    by_name: { y: { name: "", big: 1 } },
    on: true,
  });
});

it("reads absent fields as their defaults and skips unknown ones", () => {
  // Field 15, a string this message does not declare.
  const unknown = new Uint8Array([0x7a, 1, 0x61]);
  const decoded = Result.getOrThrow(Inner.decode(unknown));
  assert.deepStrictEqual(decoded, { name: "", big: 0 });
  assert.isTrue(Result.isFailure(Inner.decode(new Uint8Array([0x0a, 5, 0x61]))));
});
