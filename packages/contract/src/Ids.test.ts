import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import * as Ids from "./Ids.ts";

const fromHex = (text: string) =>
  Uint8Array.from({ length: text.length / 2 }, (_, index) =>
    Number.parseInt(Str.substring(index * 2, index * 2 + 2)(text), 16),
  );

const hex = (bytes: Uint8Array) =>
  Arr.join(
    Array.from(bytes, (byte) => Str.padStart(2, "0")(byte.toString(16))),
    "",
  );

const isUnitId = Schema.is(Ids.UnitId);
const isOrgId = Schema.is(Ids.OrgId);
const isAnyId = Schema.is(Ids.AnyId);

describe("Ids", () => {
  it("encodes the TypeID reference vector", () => {
    // github.com/jetify-com/typeid: 01890a5d-ac96-774b-bcce-b302099a8057.
    const bytes = fromHex("01890a5dac96774bbcceb302099a8057");
    assert.strictEqual(Ids.encode(bytes), "01h455vb4pex5vsknk084sn02q");
    assert.strictEqual(Ids.unixMillisOf("01h455vb4pex5vsknk084sn02q"), 0x0189_0a5d_ac96);
    assert.strictEqual(Ids.encode(new Uint8Array(16).fill(0xff)), "7zzzzzzzzzzzzzzzzzzzzzzzzz");
  });

  it("sets the UUIDv7 version and variant bits", () => {
    const bytes = Ids.uuidv7(0x0189_0a5d_ac96, new Uint8Array(10).fill(0xff));
    assert.strictEqual(hex(bytes), "01890a5dac967fffbfffffffffffffff");
  });

  it("rejects suffixes that are not 26 lowercase Crockford characters", () => {
    assert.isUndefined(Ids.unixMillisOf("81h455vb4pex5vsknk084sn02q"));
    assert.isUndefined(Ids.unixMillisOf("01H455VB4PEX5VSKNK084SN02Q"));
    assert.isUndefined(Ids.unixMillisOf("01h455vb4pex5vsknk084sn0iu"));
    assert.isUndefined(Ids.unixMillisOf("01h455vb4pex5vsknk084sn02"));
  });

  it.effect("makes prefixed IDs that carry the clock's time", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_763_800_000_000);
      const first = yield* Ids.make("org");
      const second = yield* Ids.make("org");
      assert.match(first, /^org_[0-7][0-9a-hjkmnp-tv-z]{25}$/u);
      assert.notStrictEqual(first, second);
      assert.strictEqual(Ids.unixMillisOf(first), 1_763_800_000_000);
    }),
  );

  it.effect("is strictly monotonic within the same millisecond", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_763_900_000_000);
      const ids: Array<string> = [];
      for (let index = 0; index < 256; index++) {
        const id = yield* Ids.make("aud");
        ids.push(id);
      }
      for (let index = 1; index < ids.length; index++) {
        const previous = ids[index - 1] ?? "";
        const current = ids[index] ?? "";
        assert.isTrue(previous < current, `expected ${previous} < ${current}`);
      }
    }),
  );

  it("declares every entity prefix once, with a schema of its own", () => {
    for (const [name, schema] of Object.entries(Ids)) {
      if (Schema.isSchema(schema)) {
        assert.strictEqual(SchemaAST.resolveIdentifier(schema.ast), name);
      }
    }

    const suffix = "01h455vb4pex5vsknk084sn02q";
    const schemas = Arr.filter(Record.values(Ids), Schema.isSchema);
    for (const prefix of Ids.prefixes) {
      const accepting = Arr.filter(schemas, (schema) => Schema.is(schema)(`${prefix}_${suffix}`));
      assert.lengthOf(accepting, 2, `${prefix}: its own schema and AnyId`);
    }
    assert.isFalse(isAnyId(`nope_${suffix}`));
    assert.isFalse(isAnyId("org_short"));
  });

  it.effect("makes bare suffixes in the same alphabet and order", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_764_000_000_000);
      const first = yield* Ids.unprefixed();
      const second = yield* Ids.unprefixed();
      assert.match(first, /^[0-7][0-9a-hjkmnp-tv-z]{25}$/u);
      assert.isTrue(first < second);
      assert.strictEqual(Ids.unixMillisOf(first), 1_764_000_000_000);
    }),
  );

  it.effect("brands IDs of one prefix only", () =>
    Effect.gen(function* () {
      const id = yield* Ids.make("unt");
      assert.isTrue(isUnitId(id));
      assert.isFalse(isOrgId(id));
      assert.isFalse(isUnitId("unt_nope"));
    }),
  );
});
