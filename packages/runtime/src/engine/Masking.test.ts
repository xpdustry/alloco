import * as NodeUtil from "node:util";

import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import type { RawChunk } from "./EngineTypes.ts";
import * as Masking from "./Masking.ts";
import { withoutCodes } from "./SecretMatcher.ts";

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
const isMaskable = (value: string) => Masking.gapsIn([value])(value) !== "short";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const upTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));

const bytesOf = (text: string) => new TextEncoder().encode(text);
const textOf = (chunks: ReadonlyArray<Uint8Array>) => Buffer.concat(chunks).toString("utf8");
const maskOf = (...values: ReadonlyArray<string>) =>
  Masking.make(Arr.map(values, (value) => Redacted.make(value)));
const masked = (values: ReadonlyArray<string>, text: string) => maskOf(...values).text(text);

const ESC = "\u001b";
/** What starts a terminal code, without its end. */
const openers = ["[", "]", "P", "_", "^", "X", "(", ""].map((kind) => `${ESC}${kind}`);

const pushed = (mask: Masking.Mask, chunks: ReadonlyArray<Uint8Array>) => {
  const masker = mask.masker();
  return Buffer.concat([...chunks.map(masker.push), masker.end()]);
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
    assert.isFalse(masker.held() !== undefined);
  });

  it("does not wait after a letter that only the base64 of a secret has", () => {
    const masker = maskOf("a-longer-s3cr3t-value/with+more").masker();
    for (const letter of "bcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      assert.strictEqual(textOf([masker.push(bytesOf(` ${letter}`))]), ` ${letter}`);
    }
  });

  it("masks the start of a secret at the end of the output from 4 characters on", () => {
    const mask = maskOf("s3cr3t-value");
    const end = (text: string) => pushed(mask, [bytesOf(text)]).toString();
    assert.strictEqual(end("is s3c"), "is s3c");
    assert.strictEqual(end("is s3cr"), "is [alloco_secret]");
    assert.strictEqual(end("s3cr3t-values3c"), "[alloco_secret]");
  });

  const escape = String.fromCharCode(27);
  const bell = String.fromCharCode(7);
  it("strips exactly the codes that clients strip, and finds secrets inside them", () => {
    const link = `${escape}]8;;https://x.y/?t=s3cr3t-value${bell}s3cr${escape}]8;;${bell}3t-value`;
    assert.strictEqual(
      masked(["s3cr3t-value"], link),
      `${escape}]8;;https://x.y/?t=[alloco_secret]${bell}[alloco_secret]`,
    );
  });

  const CODES = [
    escape,
    "\u009b",
    "\u009c",
    bell,
    `${escape}\\`,
    "[",
    "]",
    "(",
    ")",
    "#",
    ";",
    "?",
    "0",
    "31",
    "m",
    "K",
    "8;;",
    "https://x.y/a?b=c",
    "M",
    "s",
    "p",
    " ",
    "é",
    "A",
    "~",
    ":",
    "w",
  ];
  it.prop(
    "strips from any text what clients strip",
    { parts: Schema.Array(Schema.Literals(CODES)).check(Schema.isMaxLength(14)) },
    ({ parts }) => {
      const text = parts.join("");
      const bare = withoutCodes(bytesOf(text), true).bytes;
      assert.strictEqual(textOf([bare]), NodeUtil.stripVTControlCharacters(text));
    },
    { arbitrary: { runs: 3000, size: 14 } },
  );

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
          assert.isAtMost(run.length, 16, `${width} ${before}`);
        }
        assert.include(shown.join(""), "[alloco_secret]");
      }
    }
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

  const CUT_SECRETS = ["Lorem-1", "cabcabc-long", "hunter22"];
  const cutMask = maskOf(...CUT_SECRETS);
  it.prop(
    "shows no secret after unfinished codes, wherever the input is cut",
    {
      pieces: Schema.Array(
        Schema.Tuple([
          Schema.Literals(["", "L", "c", "h", "hun", "x "]),
          Schema.Literals(openers),
          Schema.Literals(["", "0;", " "]),
          Schema.Literals(CUT_SECRETS),
        ]),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
      cut: upTo(60),
    },
    ({ pieces, cut }) => {
      const bytes = bytesOf(pieces.flat().join(""));
      const cuts = [[bytes], [bytes.subarray(0, cut), bytes.subarray(cut)]];
      for (const chunks of [...cuts, Array.from(bytes, (byte) => Uint8Array.of(byte))]) {
        const shown = pushed(cutMask, chunks).toString();
        for (const secret of CUT_SECRETS) assert.notInclude(shown, secret);
      }
    },
    { arbitrary: { runs: 500 } },
  );

  it("shows no half of a terminal code after the start of a secret when the output pauses", () => {
    const link = `${ESC}]8;;http://x.y/z\u0007`;
    const masker = maskOf("A  t !").masker();
    const push = (text: string) => textOf([masker.push(bytesOf(text))]);
    // A client would strip `ESC ]8;;h` and show its `t` behind the `A  `.
    assert.strictEqual(push(`A  ${link.slice(0, 7)}`) + textOf([masker.settle()]), "A  ");
    assert.isUndefined(masker.held());
    assert.strictEqual(push(`${link.slice(7)}t !.`), "[alloco_secret].");
    const ended = `A  ${link.slice(0, 7)}`;
    assert.strictEqual(pushed(maskOf("A  t !"), [bytesOf(ended)]).toString(), ended);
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
      assert.isFalse(isMaskable(value), value);
      assert.strictEqual(masked([value], `x ${value} y`), `x ${value} y`);
    }
    assert.isTrue(isMaskable("abc123"));
    assert.isTrue(isMaskable("aabbcc"));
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

  const ANY_SECRETS = [KEY, PEM, "abcabcabd", "cabcabc-long", "hunter22"];
  const anyMask = maskOf(...ANY_SECRETS);
  const anyBytes = Schema.Union([
    Schema.Literals(ANY_SECRETS),
    Schema.Struct({ of: Schema.Literals(ANY_SECRETS), end: upTo(PEM.length) }),
    Schema.Literals(["abc", "\n", "é", "[alloco_secret]", encodeURIComponent(KEY)]),
    Schema.String.check(Schema.isMaxLength(8)),
    Schema.Array(upTo(255)).check(Schema.isMaxLength(6)),
  ]);
  const bytesIn = (part: typeof anyBytes.Type) => {
    if (typeof part === "string") return bytesOf(part);
    return "of" in part
      ? bytesOf(part.of.slice(0, part.end % (part.of.length + 1)))
      : Uint8Array.from(part);
  };
  it.prop(
    "gives the same output wherever the input is cut, binary included",
    {
      input: Schema.Array(anyBytes).check(Schema.isMaxLength(12)),
      cuts: Schema.Array(upTo(400)).check(Schema.isMaxLength(8)),
    },
    ({ input, cuts }) => {
      const text = Buffer.concat(input.map(bytesIn));
      const at = [0, ...cuts.map((cut) => cut % (text.length + 1)), text.length].toSorted(
        (a, b) => a - b,
      );
      const chunks = at.slice(1).map((end, index) => text.subarray(at[index], end));
      const whole = pushed(anyMask, [text]);
      assert.deepStrictEqual(pushed(anyMask, chunks), whole);
      assert.deepStrictEqual(
        pushed(
          anyMask,
          Array.from(text, (byte) => Uint8Array.of(byte)),
        ),
        whole,
      );
      for (const secret of ANY_SECRETS) assert.isFalse(whole.includes(secret), secret);
    },
    { arbitrary: { runs: 500, size: 12 } },
  );

  const letter = Schema.Literals(["a", "b", "c"]);
  const word = Schema.Array(letter).check(Schema.isMinLength(6), Schema.isMaxLength(9));
  it.prop(
    "finds what a plain search finds",
    {
      drawn: Schema.Array(word).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
      letters: Schema.Array(letter).check(Schema.isMaxLength(60)),
    },
    ({ drawn, letters }) => {
      const words = drawn.map((all) => all.join(""));
      const text = letters.join("");
      const hidden = Array.from(text, () => false);
      for (const secret of words.filter(isMaskable)) {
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
    { arbitrary: { runs: 500, size: 60 } },
  );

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
        yield* TestClock.adjust("1 second");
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

  it("keeps a small secret in every form when large ones use up the room", () => {
    const url = "postgres://app:s3cr3t w@rd+42@db.internal:5432/app?sslmode=require&pool=10";
    const random = (seed: number) =>
      Array.from({ length: 60 }, (_, at) => ALPHABET[(seed * 7919 + at * at * 31 + at * 17) % 64]);
    const bundle = (seed: number) =>
      Array.from({ length: 700 }, (_, at) => `${at}${random(seed + at).join("")}`).join("\n");
    const mask = maskOf(bundle(1), bundle(5000), bundle(9000), bundle(13_000), url);
    assert.strictEqual(mask.text(url), "[alloco_secret]");
    assert.strictEqual(mask.text(encodeURIComponent(url)), "[alloco_secret]");
    const encoded = mask.text(Buffer.from(url).toString("base64"));
    assert.match(encoded, /^\[alloco_secret\].?.?=*$/u);
    const large = [bundle(1), bundle(5000), bundle(9000)];
    const gapOf = Masking.gapsIn([...large, url, "1234"]);
    assert.deepStrictEqual([url, "1234", ...large].map(gapOf), [
      undefined,
      "short",
      "long",
      "long",
      "long",
    ]);
  });

  it.effect("waits a second from 4 characters of a secret on, and then hides them", () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<RawChunk>();
      const seen: Array<RawChunk> = [];
      yield* Masking.masked(maskOf("s3cr3t-value"), Stream.fromQueue(input)).output.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))),
        Effect.forkScoped,
      );
      yield* Queue.offer(input, told("is s3cr3t"));
      yield* TestClock.adjust("900 millis");
      assert.strictEqual(shownOf(seen), "is ");
      yield* TestClock.adjust("100 millis");
      assert.strictEqual(shownOf(seen), "is [alloco_secret]");
      for (const text of ["password: ", "Option", "> ", "\r 41%", "\r 42%"]) {
        seen.length = 0;
        yield* Queue.offer(input, told(text));
        yield* TestClock.adjust("1 millis");
        assert.strictEqual(shownOf(seen), text);
      }
    }),
  );

  const secret = Schema.String.check(
    Schema.isMinLength(6),
    Schema.isMaxLength(150),
    Schema.makeFilter((value) => value === value.trim() && isMaskable(value)),
  );
  const large = [1, 2, 3].map((seed) =>
    Array.from({ length: 50 }, (_, at) => `${seed}${at}${ALPHABET.slice(at, at + 61)}`).join("\n"),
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
  /** Every run of characters of `value`, in any form, that is too long to be seen. */
  const piecesOf = (value: string) =>
    Arr.flatMap(forms, (form, index) => {
      // The characters of base64 that a cut line can show, after the 4 that "us:" takes.
      const size = index < 4 ? 4 : value.length < 24 ? 8 : 12;
      const written = form(value)
        .replace(/=+$/u, "")
        .slice(index > 4 ? 4 : 0);
      return Array.from({ length: Math.max(0, written.length - size + 1) }, (_, from) =>
        written.slice(from, from + size),
      );
    });
  it.prop(
    "shows no 4 characters of a secret in a row, however it is written, cut or paused",
    {
      one: secret,
      two: secret,
      // As a database's URL holds its password.
      isIn: Schema.Boolean,
      parts: Schema.Array(
        Schema.Struct({
          before: Schema.String.check(Schema.isMaxLength(12)),
          which: upTo(1),
          form: upTo(forms.length - 1),
          wrap: Schema.Literals([0, 64, 76]),
          code: Schema.Literals(["", `${escape}[31m`, `${escape}]8;;http://x.y/z${bell}`]),
        }),
      ).check(Schema.isMaxLength(4)),
      cuts: Schema.Array(Schema.Tuple([upTo(1500), Schema.Boolean])).check(Schema.isMaxLength(12)),
    },
    ({ one, two, isIn, parts, cuts }) => {
      const values = [one, isIn ? `db://${one}@${two}` : two, ...large];
      const own = parts.map(({ before }) => before).join("");
      const text = parts
        .map(({ before, which, form, wrap, code }) => {
          const written = forms[form]?.(values[which] ?? "") ?? "";
          const isBase64 = form >= 4 && wrap > 0;
          const half = written.length / 2;
          const cut = `${written.slice(0, half)}${code}${written.slice(half)}`;
          const lines = written.replaceAll(new RegExp(`.{${wrap}}`, "gu"), "$&\n");
          return `${before}\n${isBase64 ? lines : cut}\n`;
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
      out.push(masker.push(bytes.subarray(at)), masker.end());
      // The "[" of the marker could pass for the next character of a secret.
      const shown = textOf(out).replaceAll("[alloco_secret]", "\n");
      const texts = [shown, NodeUtil.stripVTControlCharacters(shown)];
      const allowed = `${own}http://x.y/z`;
      const leaks = Arr.flatMap(values.slice(0, 2), piecesOf).filter(
        (piece) => !allowed.includes(piece) && texts.some((one) => one.includes(piece)),
      );
      assert.deepStrictEqual(leaks, [], shown);
    },
    { arbitrary: { runs: 200, size: 150 } },
  );

  const VALUES = ["worm-42", "postgres://app:hunter22@db/app", "s3cr3t-value", PEM];
  const plainMask = maskOf(...VALUES);
  /** Any character of Unicode: past the surrogates, a code stands for the one 2048 after it. */
  const characterOf = (code: number) => String.fromCodePoint(code < 0xd8_00 ? code : code + 0x8_00);
  it.prop(
    "changes nothing in text without a secret, wherever it is cut or paused",
    {
      parts: Schema.Array(
        Schema.Union([
          Schema.Literals([
            "Hello world\n",
            "Password: ",
            "pos ",
            "\u001b[31mred\u001b[0m ",
            "s3c ",
          ]),
          Schema.Array(Schema.Union([upTo(0x7f), upTo(0x10_f7_ff)])).check(Schema.isMaxLength(20)),
        ]),
      ).check(Schema.isMaxLength(12)),
      cut: upTo(200),
    },
    ({ parts, cut }) => {
      const whole = parts
        .map((part) => (typeof part === "string" ? part : part.map(characterOf).join("")))
        .join("");
      const masker = plainMask.masker();
      const bytes = bytesOf(whole);
      const out = [masker.push(bytes.subarray(0, cut)), masker.settle()];
      out.push(masker.push(bytes.subarray(cut)), masker.end());
      assert.strictEqual(textOf(out), new TextDecoder().decode(bytes));
      assert.strictEqual(plainMask.text(whole), whole);
    },
    { arbitrary: { runs: 1000, size: 20 } },
  );
});
