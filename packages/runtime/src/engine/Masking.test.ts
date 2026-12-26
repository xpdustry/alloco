import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as FastCheck from "fast-check";

import type { RawChunk } from "./EngineTypes.ts";
import * as Masking from "./Masking.ts";

const KEY = "tr0ub4dor&3/é zz";
const PEM = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
  "MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu",
  "-----END PRIVATE KEY-----",
].join("\n");

const PEM_SHOWN = PEM.replaceAll(/^M.*$/gmu, "[alloco_secret]");

// oxlint-disable-next-line effecttsgo/global-json -- stringify cannot throw on a string.
const encodeJson = (text: string) => JSON.stringify(text);
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const bytesOf = (text: string) => new TextEncoder().encode(text);
const textOf = (chunks: ReadonlyArray<Uint8Array>) => Buffer.concat(chunks).toString("utf8");
const maskOf = (...values: ReadonlyArray<string>) =>
  Masking.make(Arr.map(values, (value) => Redacted.make(value)));
const masked = (values: ReadonlyArray<string>, text: string) => maskOf(...values).text(text);

const pushed = (mask: Masking.Mask, chunks: ReadonlyArray<Uint8Array>) => {
  const masker = mask.masker();
  return Buffer.concat([...chunks.map(masker.push), masker.settle()]);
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
      assert.strictEqual(masked([KEY], `a ${text} b`), "a [alloco_secret] b", text);
    }
    for (const before of ["", "u", "us"]) {
      const encoded = Buffer.concat([Buffer.from(before), bytes, Buffer.from(":x")]);
      for (const kind of ["base64", "base64url"] as const) {
        assert.include(
          masked([KEY], encoded.toString(kind)),
          "[alloco_secret]",
          `${kind} ${before}`,
        );
      }
    }
  });

  it("knows the stricter and looser ways to write a secret in a URL or in base64", () => {
    const secret = "a/b!c'd(e)f*g~~~???>>>";
    const component = encodeURIComponent(secret);
    const strict = "a%2Fb%21c%27d%28e%29f%2Ag~~~%3F%3F%3F%3E%3E%3E";
    for (const text of [encodeURI(secret), component, strict, strict.replace("%2F", "/")]) {
      assert.strictEqual(masked([secret], `x=${text}&`), "x=[alloco_secret]&", text);
    }
    const encoded = Buffer.from(secret).toString("base64");
    assert.match(encoded, /[+/]/u);
    assert.notInclude(masked([secret], encoded), encoded.slice(0, 8));
    const urlSafe = Buffer.from(secret).toString("base64url");
    assert.match(masked([secret], urlSafe), /^\[alloco_secret\].?$/u);
  });

  it("ignores the space and line ends around a value and its lines", () => {
    assert.strictEqual(masked(["  s3cr3t-value\r\n"], "<s3cr3t-value>"), "<[alloco_secret]>");
    assert.strictEqual(
      masked(["first one\r\nsecond one\r\n"], "<second one>"),
      "<[alloco_secret]>",
    );
  });

  it("does not wait for the rest of a long secret", () => {
    const long = Array.from({ length: 200 }, (_, index) => `${index}k`).join("");
    const masker = maskOf(long).masker();
    assert.strictEqual(
      textOf([masker.push(bytesOf(`x ${long.slice(0, 500)}`))]),
      "x [alloco_secret]",
    );
    assert.strictEqual(textOf([masker.push(bytesOf(`${long.slice(500)} y`))]), " y");
    assert.isFalse(masker.isHolding());
  });

  it("shows the marker as soon as a secret is complete", () => {
    const masker = maskOf("s3cr3t-value").masker();
    assert.strictEqual(textOf([masker.push(bytesOf("is s3cr3t-value"))]), "is [alloco_secret]");
    assert.isFalse(masker.isHolding());
  });

  it("does not wait after a letter that only the base64 of a secret has", () => {
    const masker = maskOf("a-longer-s3cr3t-value/with+more").masker();
    for (const letter of "bcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      assert.strictEqual(textOf([masker.push(bytesOf(` ${letter}`))]), ` ${letter}`);
    }
  });

  it("masks the start of a secret at the end of the output from 8 characters on", () => {
    const mask = maskOf("s3cr3t-value", "world1");
    const end = (text: string) => pushed(mask, [bytesOf(text)]).toString();
    assert.strictEqual(end("is s3cr3t-"), "is s3cr3t-");
    assert.strictEqual(end("is s3cr3t-v"), "is [alloco_secret]");
    assert.strictEqual(end("Hello world"), "Hello world");
    assert.strictEqual(end("s3cr3t-values3c"), "[alloco_secret]");
  });

  it("ends in time with many or very long secrets", () => {
    const random = (seed: number, length: number) =>
      Array.from({ length }, (_, at) => ALPHABET[(seed * 7919 + at * at * 31 + at * 17) % 64]).join(
        "",
      );
    const many = Array.from({ length: 120 }, (_, index) => `p@ss/${index}&${random(index, 48)}`);
    const lines = Array.from({ length: 1500 }, (_, index) => `${index}${random(index, 60)}`);
    for (const secrets of [many, [lines.join("\n")]]) {
      const mask = maskOf(...secrets);
      assert.strictEqual(mask.text(secrets[0]?.split("\n")[0] ?? ""), "[alloco_secret]");
      mask.text("[12:00:01] [Server thread/INFO]: Player joined the game\n".repeat(200));
    }
  });

  it("hides the start of a secret that has a complete one inside", () => {
    const mask = maskOf("postgres://app:hunter22@db/app", "hunter22");
    const paused = mask.masker();
    const shown = [paused.push(bytesOf("url postgres://app:hunter22")), paused.settle()];
    assert.strictEqual(textOf(shown), "url [alloco_secret]");
    assert.strictEqual(textOf([paused.push(bytesOf("@db/app."))]), ".");
    const ended = pushed(mask, [bytesOf("url postgres://app:hunter22")]);
    assert.strictEqual(ended.toString(), "url [alloco_secret]");
    const short = pushed(maskOf("-abc123-and-more", "abc123"), [bytesOf("is -abc123")]);
    assert.strictEqual(short.toString(), "is -[alloco_secret]");
  });

  it("leaves a whole line alone that ends like the start of a secret", () => {
    assert.strictEqual(masked(["world1"], "Hello world"), "Hello world");
    assert.strictEqual(masked(["s3cr3t-value"], "is s3cr3t-valu"), "is s3cr3t-valu");
  });

  it("masks a long secret in base64 that is wrapped, wherever it starts", () => {
    const token = `eyJhbGciOiJIUzI1NiJ9.${"q8Zr_4-Tn1Wx".repeat(12)}`;
    for (const width of [64, 76]) {
      for (let before = 0; before < 80; before += 1) {
        const encoded = Buffer.from(`${"-".repeat(before)}${token}`).toString("base64");
        const wrapped = (encoded.match(new RegExp(`.{1,${width}}`, "gu")) ?? []).map(
          (line, index) => `#5 0.${index} ${line}`,
        );
        const shown = masked([token], wrapped.join("\n")).split("\n");
        const bare = shown.map((line) => line.replace(/^#5 0\.\d+ /u, ""));
        for (const run of bare.join("").split("[alloco_secret]").slice(1)) {
          assert.isAtMost(run.length, 10, `${width} ${before}`);
        }
        assert.include(shown.join(""), "[alloco_secret]");
      }
    }
  });

  it("masks a secret as URLSearchParams writes it", () => {
    const secret = "p*ss w(o)rd~x";
    const written = new URLSearchParams({ k: secret }).toString();
    assert.strictEqual(masked([secret], written), "k=[alloco_secret]");
    assert.strictEqual(
      masked([secret], "k=p%2Ass+w%28o%29rd~x"),
      "k=[alloco_secret]",
      "as Go does",
    );
  });

  it("masks a secret that terminal codes split", () => {
    const escape = String.fromCharCode(27);
    const split = `a s3cr3t${escape}[31m-va${escape}[0;1mlue${escape}[0m b`;
    assert.strictEqual(masked(["s3cr3t-value"], split), `a [alloco_secret]${escape}[0m b`);
    for (let cut = 0; cut <= split.length; cut += 1) {
      const parts = [split.slice(0, cut), split.slice(cut)].map(bytesOf);
      const shown = pushed(maskOf("s3cr3t-value"), parts).toString();
      assert.strictEqual(shown, `a [alloco_secret]${escape}[0m b`, String(cut));
    }
  });

  it("splits masked text into lines without the last line end", () => {
    const text = masked(["s3cr3t-value"], "one s3cr3t-value\ntwo\n");
    assert.deepStrictEqual(Masking.splitLines(text), ["one [alloco_secret]", "two"]);
  });

  it("masks every line of a long key, with its lines apart too", () => {
    assert.strictEqual(masked([PEM], PEM), PEM_SHOWN);
    assert.strictEqual(
      masked([PEM], PEM.replaceAll("\n", "\\n")),
      PEM_SHOWN.replaceAll("\n", "\\n"),
    );
    const logged = PEM.split("\n").map((line) => `INFO ${line}`);
    assert.strictEqual(
      masked([PEM], logged.join("\n")),
      "INFO -----BEGIN PRIVATE KEY-----\nINFO [alloco_secret]\nINFO [alloco_secret]\nINFO -----END PRIVATE KEY-----",
    );
  });

  it("covers secrets that overlap, and says nothing about how long they are", () => {
    assert.strictEqual(masked(["abcdefgh", "efghijkl"], "-abcdefghijkl-"), "-[alloco_secret]-");
    assert.strictEqual(masked(["abcdefgh"], "abcdefghabcdefgh"), "[alloco_secret]");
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
    assert.strictEqual(mask.text("started-with first-value"), "[alloco_secret] [alloco_secret]");
    current = [Redacted.make("second-value")];
    assert.strictEqual(
      mask.text("started-with first-value second-value"),
      "[alloco_secret] [alloco_secret] [alloco_secret]",
    );
  });

  it("gives the same output wherever the input is cut, binary included", () => {
    const secrets = [KEY, PEM, "abcabcabd", "cabcabc-long", "hunter22"];
    const piece = FastCheck.oneof(
      FastCheck.constantFrom(...secrets),
      FastCheck.constantFrom(...secrets).chain((value) =>
        FastCheck.nat(value.length).map((end) => value.slice(0, end)),
      ),
      FastCheck.constantFrom("abc", "\n", "é", "[alloco_secret]", encodeURIComponent(KEY)),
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
            hidden[at] === true ? (hidden[at - 1] === true ? "" : "[alloco_secret]") : char,
          ).join("");
          const chunks = pushed(maskOf(...words), [bytesOf(`${text}.`)]);
          assert.strictEqual(chunks.toString(), `${expected}.`);
        },
      ),
      { numRuns: 500 },
    );
  });

  const told = (text: string): RawChunk => ({ stream: "stdout", chunk: bytesOf(text) });
  const shownOf = (chunks: ReadonlyArray<RawChunk>) => textOf(chunks.map(({ chunk }) => chunk));

  it.effect("shows a prompt soon, and still masks a secret that comes slowly", () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<RawChunk>();
      const seen: Array<RawChunk> = [];
      const mask = maskOf("s3cr3t-value", "first line\nsecond line");
      yield* Masking.masked(mask, Stream.fromQueue(input)).output.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))),
        Effect.forkScoped,
      );
      const says = Effect.fnUntraced(function* (text: string, now: string, later: string) {
        seen.length = 0;
        yield* Queue.offer(input, told(text));
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(shownOf(seen), now);
        yield* TestClock.adjust(Masking.HOLD_MS);
        assert.strictEqual(shownOf(seen), later);
      });
      yield* says("Password: ", "Password: ", "Password: ");
      yield* says("Options", "Option", "Options");
      yield* says("3cr3t-value!", "[alloco_secret]!", "[alloco_secret]!");
      yield* says("is s3cr3t-v", "is ", "is [alloco_secret]");
      yield* says("alue, done\n", ", done\n", ", done\n");
      yield* says("first line\n", "[alloco_secret]\n", "[alloco_secret]\n");
    }),
  );

  it.effect("shows a prompt while the other stream keeps talking", () =>
    Effect.gen(function* () {
      const chatter = Stream.fromEffect(
        Effect.delay(
          Effect.succeed({ stream: "stderr", chunk: bytesOf("x s") } as const),
          "30 millis",
        ),
      ).pipe(Stream.forever, Stream.take(10));
      const seen: Array<RawChunk> = [];
      yield* Masking.masked(
        maskOf("s3cr3t-value"),
        Stream.concat(Stream.make(told("Pass")), chatter),
      ).output.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))),
        Effect.forkScoped,
      );
      yield* TestClock.adjust("110 millis");
      const prompt = () => shownOf(seen.filter(({ stream }) => stream === "stdout"));
      assert.strictEqual(prompt(), "Pass");
    }),
  );

  it.effect(
    "warns once when there are too many secrets for every form, and masks them as they are",
    () =>
      Effect.gen(function* () {
        const long = (seed: number) =>
          Array.from({ length: 3000 }, (_, at) => `${seed}-${at}.`).join("");
        const values = Array.from({ length: 8 }, (_, seed) => long(seed));
        const logged: Array<unknown> = [];
        const logger = Logger.make(({ message }) => logged.push(message));
        const mask = Masking.make(values.map((value) => Redacted.make(value)));
        const chunks = Stream.make("one", values[7] ?? "", "three").pipe(
          Stream.rechunk(1),
          Stream.map((line) => told(`${line}\n`)),
        );
        const shown = yield* Stream.runCollect(Masking.masked(mask, chunks).output).pipe(
          Effect.provide(Logger.layer([logger])),
        );
        assert.strictEqual(shownOf(shown), "one\n[alloco_secret]\nthree\n");
        assert.lengthOf(logged, 1);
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
      ).pipe(Stream.mapEffect((text) => Effect.delay(Effect.succeed(told(text)), "10 millis")));
      const fiber = yield* Effect.forkChild(
        Stream.runCollect(Masking.masked(maskOf("s3cr3t-value"), pieces).output),
      );
      yield* TestClock.adjust("1 second");
      const shown = yield* Fiber.join(fiber);
      assert.strictEqual(shownOf(shown), "one [alloco_secret] two [alloco_secret] three");
    }),
  );

  it.effect("shows everything once the output ends, and goes on after a pause", () =>
    Effect.gen(function* () {
      const slow = Stream.concat(
        Stream.make(told("one s3")),
        Stream.fromEffect(Effect.delay(Effect.succeed(told("cr3t-value two s3c")), "1 second")),
      );
      const fiber = yield* Effect.forkChild(
        Stream.runCollect(Masking.masked(maskOf("s3cr3t-value"), slow).output),
      );
      yield* TestClock.adjust("2 seconds");
      const shown = yield* Fiber.join(fiber);
      assert.strictEqual(shownOf(shown), "one s3[alloco_secret] two s3c");
    }),
  );

  it("shows no 8 characters of a secret in a row, however it is written, cut or paused", () => {
    const secret = FastCheck.string({ minLength: 6, maxLength: 150 }).filter(
      (value) => value === value.trim() && Masking.isMaskable(value),
    );
    /** Some hold another one, as a database's URL holds its password. */
    const secrets = FastCheck.tuple(secret, secret, FastCheck.boolean()).map(([one, two, isIn]) =>
      isIn ? [one, `db://${one}@${two}`] : [one, two],
    );
    const base64 = (value: string) => Buffer.from(value).toString("base64");
    const forms: ReadonlyArray<(value: string) => string> = [
      (value) => value,
      encodeURIComponent,
      (value) => new URLSearchParams([["", value]]).toString().slice(1),
      (value) => encodeJson(value).slice(1, -1),
      base64,
      (value) => base64(`u:${value}`),
      (value) => base64(`us:${value}`),
    ];
    const plan = FastCheck.record({
      secrets,
      parts: FastCheck.array(
        FastCheck.record({
          before: FastCheck.string({ maxLength: 12 }),
          which: FastCheck.nat(1),
          form: FastCheck.nat(forms.length - 1),
          wrap: FastCheck.constantFrom(0, 64, 76),
        }),
        { maxLength: 4 },
      ),
      cuts: FastCheck.array(FastCheck.tuple(FastCheck.nat(1500), FastCheck.boolean()), {
        maxLength: 12,
      }),
    });
    FastCheck.assert(
      FastCheck.property(plan, ({ secrets: values, parts, cuts }) => {
        const own = parts.map(({ before }) => before).join("");
        const text = parts
          .map(({ before, which, form, wrap }) => {
            const written = forms[form]?.(values[which] ?? "") ?? "";
            const isBase64 = form >= 4 && wrap > 0;
            return `${before}\n${isBase64 ? written.replaceAll(new RegExp(`.{${wrap}}`, "gu"), "$&\n") : written}\n`;
          })
          .join("");
        const bytes = bytesOf(text);
        const masker = maskOf(...values).masker();
        const out: Array<Uint8Array> = [];
        let at = 0;
        for (const [cut, isPause] of cuts.toSorted(([a], [b]) => a - b)) {
          out.push(masker.push(bytes.subarray(at, cut)));
          if (isPause) out.push(masker.settle());
          at = Math.max(at, cut);
        }
        out.push(masker.push(bytes.subarray(at)), masker.settle());
        const shown = textOf(out);
        for (const value of values) {
          for (const [index, form] of forms.entries()) {
            // 8 characters of a secret are 11 of its base64, after the 4 that "us:" takes.
            const size = index >= 4 ? 11 : 8;
            const written = form(value).replace(/=+$/u, "");
            for (let from = index > 4 ? 4 : 0; from + size <= written.length; from += 1) {
              const leaked = written.slice(from, from + size);
              if (own.includes(leaked) || "[alloco_secret]".includes(leaked)) continue;
              assert.isFalse(shown.includes(leaked), `${leaked} in ${shown}`);
            }
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  it("changes nothing in text without a secret, wherever it is cut or paused", () => {
    const text = FastCheck.array(
      FastCheck.oneof(
        FastCheck.constantFrom(
          "Hello world\n",
          "Password: ",
          "postgre ",
          "\u001b[31mred\u001b[0m ",
          "s3cr3t",
        ),
        FastCheck.string({ unit: "binary", maxLength: 20 }),
      ),
      { maxLength: 12 },
    ).map((all) => all.join(""));
    const values = ["world1", "postgres://app:hunter22@db/app", "s3cr3t-value", PEM];
    const mask = maskOf(...values);
    FastCheck.assert(
      FastCheck.property(text, FastCheck.nat(200), (whole, cut) => {
        const masker = mask.masker();
        const bytes = bytesOf(whole);
        const out = [masker.push(bytes.subarray(0, cut)), masker.settle()];
        out.push(masker.push(bytes.subarray(cut)), masker.settle());
        assert.strictEqual(textOf(out), new TextDecoder().decode(bytes));
        assert.strictEqual(mask.text(whole), whole);
      }),
      { numRuns: 1000 },
    );
  });
});
