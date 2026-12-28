import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import * as Ids from "./Ids.ts";
import { IdSuffix } from "./Ids.ts";

const { linkCodeOf } = IdSuffix;
import * as ShortIds from "./ShortIds.ts";

const fromHex = (text: string) =>
  Uint8Array.from({ length: text.length / 2 }, (_, index) =>
    Number.parseInt(Str.substring(index * 2, index * 2 + 2)(text), 16),
  );

const hex = (bytes: Uint8Array) =>
  Arr.join(
    Array.from(bytes, (byte) => Str.padStart(2, "0")(byte.toString(16))),
    "",
  );

/** The millisecond a long suffix's first 10 digits hold. */
const millisOf = (suffix: string) =>
  Array.from(suffix.slice(0, 10)).reduce(
    (millis, digit) => millis * 32 + "0123456789abcdefghjkmnpqrstvwxyz".indexOf(digit),
    0,
  );

const LONG = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/u;

const isUnitId = Schema.is(Ids.UnitId);
const isOrgId = Schema.is(Ids.OrgId);
const isAnyId = Schema.is(Ids.AnyId);
const isInstallationId = Schema.is(Ids.InstallationId);
const isSystemBackupId = Schema.is(Ids.SystemBackupId);

describe("Ids", () => {
  it("encodes the TypeID reference vector", () => {
    // github.com/jetify-com/typeid: 01890a5d-ac96-774b-bcce-b302099a8057.
    const bytes = fromHex("01890a5dac96774bbcceb302099a8057");
    assert.strictEqual(Ids.encode(bytes), "01h455vb4pex5vsknk084sn02q");
    assert.strictEqual(millisOf("01h455vb4pex5vsknk084sn02q"), 0x0189_0a5d_ac96);
    assert.strictEqual(Ids.encode(new Uint8Array(16).fill(0xff)), "7zzzzzzzzzzzzzzzzzzzzzzzzz");
  });

  it("sets the UUIDv7 version and variant bits", () => {
    const bytes = Ids.uuidv7(0x0189_0a5d_ac96, new Uint8Array(10).fill(0xff));
    assert.strictEqual(hex(bytes), "01890a5dac967fffbfffffffffffffff");
  });

  it("reads a long ID or one of 6 to 12 lowercase Crockford digits, and nothing else", () => {
    for (const suffix of ["01h455vb4pex5vsknk084sn02q", "k7m4t9", "0123456789ab", "zzzzzzzzzz"]) {
      assert.isTrue(isUnitId(`unt_${suffix}`), suffix);
      assert.isTrue(isAnyId(`unt_${suffix}`), suffix);
    }
    for (const suffix of [
      "k7m4t",
      "0123456789abc",
      "K7M4T9",
      "k7m4ti",
      "k7m4tu",
      "81h455vb4pex5vsknk084sn02q",
      "01h455vb4pex5vsknk084sn02",
    ]) {
      assert.isFalse(isUnitId(`unt_${suffix}`), suffix);
      assert.isFalse(isAnyId(`unt_${suffix}`), suffix);
    }
  });

  it("keeps the installation's ID long: engine labels tell installations apart by it", () => {
    assert.isTrue(isInstallationId("ins_01h455vb4pex5vsknk084sn02q"));
    assert.isFalse(isInstallationId("ins_k7m4t9"));
  });

  it.effect("makes entity IDs its readers accept", () =>
    Effect.gen(function* () {
      const first = yield* Ids.make("org");
      const second = yield* Ids.make("org");
      assert.isTrue(isOrgId(first));
      assert.notStrictEqual(first, second);
    }),
  );

  it.effect("makes long random IDs for what lives outside the database", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_763_800_000_000);
      const backup = yield* Ids.random("sbk");
      const installation = yield* Ids.random("ins");
      assert.isTrue(isSystemBackupId(backup));
      assert.isTrue(isInstallationId(installation));
      assert.match(backup.slice("sbk_".length), LONG);
      assert.strictEqual(millisOf(backup.slice("sbk_".length)), 1_763_800_000_000);
    }),
  );

  it.effect("makes 8-digit nonces in the ID alphabet", () =>
    Effect.gen(function* () {
      const nonces = yield* Effect.forEach(Arr.range(1, 64), () => Ids.nonce, { concurrency: 1 });
      for (const nonce of nonces) assert.match(nonce, /^[0-9a-hjkmnp-tv-z]{8}$/u);
      assert.lengthOf(new Set(nonces), nonces.length);
    }),
  );

  it.effect("is strictly monotonic within the same millisecond", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_763_900_000_000);
      const ids: Array<string> = [];
      for (let index = 0; index < 256; index++) {
        const id = yield* Ids.unprefixed();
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

    const schemas = Arr.filter(Record.values(Ids), Schema.isSchema);
    for (const prefix of Ids.prefixes) {
      const accepting = (suffix: string) =>
        Arr.filter(schemas, (schema) => Schema.is(schema)(`${prefix}_${suffix}`)).length;
      assert.strictEqual(accepting("01h455vb4pex5vsknk084sn02q"), 2, `${prefix}: own and AnyId`);
      assert.strictEqual(accepting("k7m4t9"), prefix === "ins" ? 0 : 2, `${prefix}: short`);
    }
    assert.isFalse(isAnyId("nope_01h455vb4pex5vsknk084sn02q"));
    assert.isFalse(isAnyId("org_short"));
  });

  it.effect("makes bare suffixes in the same alphabet and order", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_764_000_000_000);
      const first = yield* Ids.unprefixed();
      const second = yield* Ids.unprefixed();
      assert.match(first, LONG);
      assert.isTrue(first < second);
      assert.strictEqual(millisOf(first), 1_764_000_000_000);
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

  it("links a long ID by its last ten digits and a short one by its whole suffix", () => {
    assert.strictEqual(
      linkCodeOf("unt_01h455vb4pex5vsknk084sn02q"),
      "pex5vsknk084sn02q".slice(-10),
    );
    assert.strictEqual(linkCodeOf("unt_k7m4t9"), "k7m4t9");
    assert.strictEqual(linkCodeOf("unt_0123456789ab"), "0123456789ab");
  });

  it.effect("mints with the newest open scope's counter, whatever order scopes close in", () =>
    Effect.gen(function* () {
      const first = Ids.inMemory(100);
      const second = Ids.inMemory(200);
      const suffix = Effect.map(Ids.make("unt"), (id) => id.slice(4));
      const outer = yield* Scope.make();
      const inner = yield* Scope.make();
      yield* Scope.provide(Ids.minting(Ids.counted(first)), outer);
      yield* Scope.provide(Ids.minting(Ids.counted(second)), inner);
      const newest = yield* suffix;
      assert.strictEqual(newest, ShortIds.suffixOf(200, second.salt));
      yield* Scope.close(outer, Exit.void);
      const stillNewest = yield* suffix;
      assert.strictEqual(stillNewest, ShortIds.suffixOf(201, second.salt));
      yield* Scope.close(inner, Exit.void);
      // Back to the test's own minter: neither counter mints any more.
      const own = yield* suffix;
      assert.notStrictEqual(own, ShortIds.suffixOf(202, second.salt));
      assert.notStrictEqual(own, ShortIds.suffixOf(101, first.salt));
    }),
  );

  it.effect("mints from the counter it is given", () =>
    Effect.gen(function* () {
      const counter = Ids.inMemory(41);
      const [first, second] = yield* Effect.scoped(
        Effect.andThen(
          Ids.minting(Ids.counted(counter)),
          Effect.all([Ids.make("unt"), Ids.make("org")], { concurrency: 1 }),
        ),
      );
      assert.strictEqual(first, `unt_${ShortIds.suffixOf(41, counter.salt)}`);
      assert.strictEqual(second, `org_${ShortIds.suffixOf(42, counter.salt)}`);
    }),
  );
});
