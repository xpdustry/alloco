import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as FastCheck from "fast-check";

import * as Masking from "./Masking.ts";

const KEY = "tr0ub4dor&3/é zz";
const PEM = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
  "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu",
  "-----END PRIVATE KEY-----",
].join("\n");

const bytesOf = (text: string) => new TextEncoder().encode(text);
const textOf = (chunks: ReadonlyArray<Uint8Array>) => Buffer.concat(chunks).toString("utf8");
const maskOf = (...values: ReadonlyArray<string>) =>
  Masking.make(Arr.map(values, (value) => Redacted.make(value)));
const masked = (values: ReadonlyArray<string>, text: string) => maskOf(...values).text(text);

const pushed = (mask: Masking.Mask, chunks: ReadonlyArray<Uint8Array>) => {
  const masker = mask.masker();
  return Buffer.concat([...chunks.map(masker.push), masker.flush()]);
};

describe("engine/Masking", () => {
  it("replaces a secret however programs write it", () => {
    const bytes = Buffer.from(KEY);
    const shown = [
      KEY,
      encodeURIComponent(KEY),
      encodeURIComponent(KEY).replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()),
      new URLSearchParams({ k: KEY }).toString().slice(2),
      "tr0ub4dor\\u00263\\/\\u00e9 zz".replace("\\/", "/").replace("\\u0026", "&"),
      "tr0ub4dor\\u00263/é zz",
      "tr0ub4dor&3\\/é zz",
    ];
    for (const text of shown) {
      assert.strictEqual(masked([KEY], `a ${text} b`), "a [secret] b", text);
    }
    for (const before of ["", "u", "us"]) {
      const encoded = Buffer.concat([Buffer.from(before), bytes, Buffer.from(":x")]);
      for (const kind of ["base64", "base64url"] as const) {
        assert.include(masked([KEY], encoded.toString(kind)), "[secret]", `${kind} ${before}`);
      }
    }
  });

  it("knows the stricter and looser ways to write a secret in a URL or in base64", () => {
    const secret = "a/b!c'd(e)f*g~~~???>>>";
    const component = encodeURIComponent(secret);
    const strict = "a%2Fb%21c%27d%28e%29f%2Ag~~~%3F%3F%3F%3E%3E%3E";
    for (const text of [encodeURI(secret), component, strict, strict.replace("%2F", "/")]) {
      assert.strictEqual(masked([secret], `x=${text}&`), "x=[secret]&", text);
    }
    const encoded = Buffer.from(secret).toString("base64");
    assert.match(encoded, /[+/]/u);
    assert.notInclude(masked([secret], encoded), encoded.slice(0, 8));
    const urlSafe = Buffer.from(secret).toString("base64url");
    assert.match(masked([secret], urlSafe), /^\[secret\].?$/u);
  });

  it("ignores the space and line ends around a value and its lines", () => {
    assert.strictEqual(masked(["  s3cr3t-value\r\n"], "<s3cr3t-value>"), "<[secret]>");
    assert.strictEqual(masked(["first one\r\nsecond one\r\n"], "<second one>"), "<[secret]>");
  });

  it("does not wait for the rest of a long secret", () => {
    const long = Array.from({ length: 200 }, (_, index) => `${index}k`).join("");
    const masker = maskOf(long).masker();
    assert.strictEqual(textOf([masker.push(bytesOf(`x ${long.slice(0, 500)}`))]), "x [secret]");
    assert.strictEqual(textOf([masker.push(bytesOf(`${long.slice(500)} y`))]), " y");
    assert.isFalse(masker.isHolding());
  });

  it("shows the marker as soon as a secret is complete", () => {
    const masker = maskOf("s3cr3t-value").masker();
    assert.strictEqual(textOf([masker.push(bytesOf("is s3cr3t-value"))]), "is [secret]");
    assert.isFalse(masker.isHolding());
  });

  it("masks the start of a secret at the end of the output once it is half of it", () => {
    const end = (text: string) => masked(["s3cr3t-value", "abcdef"], text);
    assert.strictEqual(end("is s3cr3"), "is s3cr3");
    assert.strictEqual(end("is s3cr3t"), "is [secret]");
    assert.strictEqual(end("is s3cr3t-valu"), "is [secret]");
    assert.strictEqual(end("is abc"), "is abc");
    assert.strictEqual(end("is abcd"), "is [secret]");
  });

  it("splits masked text into lines without the last line end", () => {
    const text = masked(["s3cr3t-value"], "one s3cr3t-value\ntwo\n");
    assert.deepStrictEqual(Masking.splitLines(text), ["one [secret]", "two"]);
  });

  it("masks every line of a long key, with its lines apart too", () => {
    assert.strictEqual(masked([PEM], `key: ${PEM}.`), "key: [secret].");
    assert.strictEqual(masked([PEM], PEM.replaceAll("\n", "\\n")), "[secret]");
    const logged = PEM.split("\n").map((line) => `INFO ${line}`);
    assert.strictEqual(
      masked([PEM], logged.join("\n")),
      "INFO -----BEGIN PRIVATE KEY-----\nINFO [secret]\nINFO [secret]\nINFO -----END PRIVATE KEY-----",
    );
  });

  it("covers secrets that overlap, and says nothing about how long they are", () => {
    assert.strictEqual(masked(["abcdefgh", "efghijkl"], "-abcdefghijkl-"), "-[secret]-");
    assert.strictEqual(masked(["abcdefgh"], "abcdefghabcdefgh"), "[secret]");
  });

  it("leaves values alone that ordinary text contains", () => {
    for (const value of [
      "",
      "1234",
      "true",
      "      ",
      "  1234  ",
      "000000000",
      "ababab",
      "secret",
    ]) {
      assert.isFalse(Masking.isMaskable(value), value);
      assert.strictEqual(masked([value], `x ${value} y`), `x ${value} y`);
    }
    assert.isTrue(Masking.isMaskable("abc123"));
    assert.isTrue(Masking.isMaskable("aabbcc"));
  });

  it("masks a value that a rotation replaced", () => {
    let current = [Redacted.make("first-value")];
    const mask = Masking.make([Redacted.make("started-with")], () => current);
    assert.strictEqual(mask.text("started-with first-value"), "[secret] [secret]");
    current = [Redacted.make("second-value")];
    assert.strictEqual(
      mask.text("started-with first-value second-value"),
      "[secret] [secret] [secret]",
    );
  });

  it("gives the same output wherever the input is cut, binary included", () => {
    const secrets = [KEY, PEM, "abcabcabd", "cabcabc-long", "hunter22"];
    const piece = FastCheck.oneof(
      FastCheck.constantFrom(...secrets),
      FastCheck.constantFrom(...secrets).chain((value) =>
        FastCheck.nat(value.length).map((end) => value.slice(0, end)),
      ),
      FastCheck.constantFrom("abc", "\n", "é", "[secret]", encodeURIComponent(KEY)),
      FastCheck.string({ maxLength: 8 }),
    ).map(bytesOf);
    const input = FastCheck.array(FastCheck.oneof(piece, FastCheck.uint8Array({ maxLength: 6 })), {
      maxLength: 12,
    }).map((parts) => Buffer.concat(parts));
    const mask = maskOf(...secrets);
    FastCheck.assert(
      FastCheck.property(
        input,
        FastCheck.array(FastCheck.nat(400), { maxLength: 8 }),
        (text, cuts) => {
          const at = [0, ...cuts.map((cut) => cut % (text.length + 1)), text.length].toSorted(
            (a, b) => a - b,
          );
          const chunks = at.slice(1).map((end, index) => text.subarray(at[index], end));
          const whole = pushed(mask, [text]);
          assert.deepStrictEqual(pushed(mask, chunks), whole);
          assert.deepStrictEqual(
            pushed(
              mask,
              Array.from(text, (byte) => Uint8Array.of(byte)),
            ),
            whole,
          );
          for (const secret of secrets) assert.isFalse(whole.includes(secret), secret);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("finds what a plain search finds", () => {
    const letter = FastCheck.constantFrom("a", "b", "c");
    const word = FastCheck.array(letter, { minLength: 6, maxLength: 9 }).map((all) => all.join(""));
    FastCheck.assert(
      FastCheck.property(
        FastCheck.array(word, { minLength: 1, maxLength: 6 }),
        FastCheck.array(letter, { maxLength: 60 }).map((all) => all.join("")),
        (words, text) => {
          const hidden = Array.from(text, () => false);
          for (const secret of words.filter(Masking.isMaskable)) {
            for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
              hidden.fill(true, at, at + secret.length);
            }
          }
          const expected = Array.from(text, (char, at) =>
            hidden[at] === true ? (hidden[at - 1] === true ? "" : "[secret]") : char,
          ).join("");
          const chunks = pushed(maskOf(...words), [bytesOf(`${text}.`)]);
          assert.strictEqual(chunks.toString(), `${expected}.`);
        },
      ),
      { numRuns: 500 },
    );
  });

  it.effect("shows a prompt soon, and still masks a secret that comes slowly", () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<Uint8Array>();
      const seen: Array<Uint8Array> = [];
      const mask = maskOf("s3cr3t-value", "first line\nsecond line");
      yield* Masking.through(Stream.fromQueue(input), mask.masker()).pipe(
        Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))),
        Effect.forkScoped,
      );
      const says = Effect.fnUntraced(function* (text: string, now: string, later: string) {
        seen.length = 0;
        yield* Queue.offer(input, bytesOf(text));
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(textOf(seen), now);
        yield* TestClock.adjust(Masking.HOLD);
        assert.strictEqual(textOf(seen), later);
      });
      yield* says("Password: ", "Password: ", "Password: ");
      yield* says("Options", "Option", "Options");
      yield* says("3cr3t-value!", "[secret]!", "[secret]!");
      yield* says("is s3cr3t", "is ", "is [secret]");
      yield* says("-value, done\n", ", done\n", ", done\n");
      yield* says("first line\n", "", "[secret]\n");
      yield* says("other\n", "other\n", "other\n");
    }),
  );

  it.effect("joins a secret whose pieces come quickly, and shows each piece once", () =>
    Effect.gen(function* () {
      const pieces = Stream.make(
        "one s3",
        "cr3t-",
        "value two ",
        "s3cr3",
        "t-value",
        " three",
      ).pipe(Stream.mapEffect((text) => Effect.delay(Effect.succeed(bytesOf(text)), "10 millis")));
      const fiber = yield* Effect.forkChild(
        Stream.runCollect(Masking.through(pieces, maskOf("s3cr3t-value").masker())),
      );
      yield* TestClock.adjust("1 second");
      const shown = yield* Fiber.join(fiber);
      assert.strictEqual(textOf(shown), "one [secret] two [secret] three");
    }),
  );

  it.effect("shows everything once the output ends, and goes on after a pause", () =>
    Effect.gen(function* () {
      const mask = maskOf("s3cr3t-value");
      const slow = Stream.concat(
        Stream.make(bytesOf("one s3")),
        Stream.fromEffect(Effect.delay(Effect.succeed(bytesOf("cr3t-value two s3c")), "1 second")),
      );
      const fiber = yield* Effect.forkChild(
        Stream.runCollect(Masking.through(slow, mask.masker())),
      );
      yield* TestClock.adjust("2 seconds");
      const shown = yield* Fiber.join(fiber);
      assert.strictEqual(textOf(shown), "one s3[secret] two s3c");
    }),
  );
});
