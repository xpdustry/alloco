import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as TestClock from "effect/testing/TestClock";

import * as Ids from "./Ids.ts";
import { linkCodeOf } from "./IdSuffix.ts";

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
      const minted = yield* Effect.replicateEffect(Ids.make("org"), 64);
      for (const id of minted) assert.isTrue(isOrgId(id), id);
      assert.lengthOf(new Set(minted), 64);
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
});
