import * as NodeUtil from "node:util";

import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as FastCheck from "fast-check";

import type { RawChunk } from "./EngineTypes.ts";
import * as Masking from "./Masking.ts";
import { Matcher, Scanner } from "./SecretMatcher.ts";
import * as SecretPatterns from "./SecretPatterns.ts";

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

const bytesOf = (text: string) => new TextEncoder().encode(text);
const textOf = (chunks: ReadonlyArray<Uint8Array>) => Buffer.concat(chunks).toString("utf8");
const maskOf = (...values: ReadonlyArray<string>) =>
  Masking.make(Arr.map(values, (value) => Redacted.make(value)));
const masked = (values: ReadonlyArray<string>, text: string) => maskOf(...values).text(text);

const ESC = "\u001b";
const BEL = "\u0007";
const ST = `${ESC}\\`;
/** What starts a terminal code, without its end. */
const openers = ["[", "]", "P", "_", "^", "X", "(", ""].map((kind) => `${ESC}${kind}`);
const strings = ["]", "P", "_", "^", "X"].map((kind) => `${ESC}${kind}`);
/** Terminal codes of every kind, finished or not. */
const code = FastCheck.oneof(
  FastCheck.constantFrom(`${ESC}[31m`, `${ESC}[2K`, `${ESC}(B`, `${ESC}7`, "\u009b1m"),
  // A terminal obeys these alone, and shows nothing for them.
  FastCheck.constantFrom("\u0084", "\u0085", "\u008e", "\u008f", "\u009a", "\u009c"),
  FastCheck.constantFrom(...openers, `${ESC}[31`, `${ESC}[?25`, "\u009b", "\u009b0;"),
  FastCheck.tuple(
    FastCheck.constantFrom(...strings, "\u0090", "\u0098", "\u009d", "\u009e", "\u009f"),
    FastCheck.constantFrom("", "0;", "8;;", "8;;https://x.y/?q=“é”", "#".repeat(1500)),
    FastCheck.constantFrom("", BEL, ST, "\u009c"),
  ).map((parts) => parts.join("")),
);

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
    assert.isFalse(masker.held() !== undefined);
  });

  it("shows the marker as soon as a secret is complete", () => {
    const masker = maskOf("s3cr3t-value").masker();
    assert.strictEqual(textOf([masker.push(bytesOf("is s3cr3t-value"))]), "is [alloco_secret]");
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

  it("finds secrets inside the codes that clients strip, and around them", () => {
    const escape = String.fromCharCode(27);
    const bell = String.fromCharCode(7);
    const link = `${escape}]8;;https://x.y/?t=s3cr3t-value${bell}s3cr${escape}]8;;${bell}3t-value`;
    assert.strictEqual(
      masked(["s3cr3t-value"], link),
      `${escape}]8;;https://x.y/?t=[alloco_secret]${bell}[alloco_secret]`,
    );
    const part = FastCheck.constantFrom(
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
    );
    FastCheck.assert(
      FastCheck.property(FastCheck.array(part, { maxLength: 6 }), (parts) => {
        const shown = masked(["s3cr3t-value"], `s3cr${parts.join("")}3t-value`);
        assert.notInclude(NodeUtil.stripVTControlCharacters(shown), "s3cr3t-value");
      }),
      { numRuns: 3000 },
    );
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
          assert.isAtMost(run.length, 16, `${width} ${before}`);
        }
        assert.include(shown.join(""), "[alloco_secret]");
      }
    }
  });

  it("masks a secret as URLSearchParams writes it", () => {
    const secret = "p*ss w(o)rd~x";
    const written = new URLSearchParams({ k: secret }).toString();
    assert.strictEqual(masked([secret], written), "k=[alloco_secret]");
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

  it("masks a secret after an unfinished code that follows the start of another", () => {
    const mask = maskOf("Lorem-1", "cabcabc-long");
    for (const opener of openers) {
      const text = `L${opener}cabcabc-long`;
      const shown = `L${opener}[alloco_secret]`;
      assert.strictEqual(pushed(mask, [bytesOf(text)]).toString(), shown);
      assert.strictEqual(mask.text(text), shown);
    }
  });

  it("masks a secret in, after and around any codes, wherever it is cut", () => {
    const codes = FastCheck.array(code, { maxLength: 2 }).map((all) => all.join(""));
    const mask = maskOf("s3cr3t-value", "hunter22");
    FastCheck.assert(
      FastCheck.property(
        FastCheck.constantFrom("", "x "),
        codes,
        FastCheck.nat(8),
        codes,
        FastCheck.nat(4000),
        (word, before, at, between, cut) => {
          const text = `${word}${before}${"hunter22".slice(0, at)}${between}${"hunter22".slice(at)}`;
          const isSplit = at > 0 && at < 8;
          const shown = `${word}${before}${isSplit ? "" : at === 0 ? between : ""}[alloco_secret]${at === 8 ? between : ""}`;
          assert.strictEqual(mask.text(text), shown);
          const bytes = bytesOf(text);
          const chunks = [
            bytes.subarray(0, cut % bytes.length),
            bytes.subarray(cut % bytes.length),
          ];
          assert.strictEqual(pushed(mask, chunks).toString(), shown);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("shows no secret after unfinished codes, wherever the input is cut", () => {
    const secrets = ["Lorem-1", "cabcabc-long", "hunter22"];
    const mask = maskOf(...secrets);
    const piece = FastCheck.tuple(
      FastCheck.constantFrom("", "L", "c", "h", "hun", "x "),
      FastCheck.constantFrom(...openers),
      FastCheck.constantFrom("", "0;", " "),
      FastCheck.constantFrom(...secrets),
    ).map((parts) => parts.join(""));
    FastCheck.assert(
      FastCheck.property(
        FastCheck.array(piece, { minLength: 1, maxLength: 3 }),
        FastCheck.nat(60),
        (pieces, cut) => {
          const bytes = bytesOf(pieces.join(""));
          const cuts = [[bytes], [bytes.subarray(0, cut), bytes.subarray(cut)]];
          for (const chunks of [...cuts, Array.from(bytes, (byte) => Uint8Array.of(byte))]) {
            const shown = pushed(mask, chunks).toString();
            for (const secret of secrets) assert.notInclude(shown, secret);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  /** What a mask shows of `text`, which has to be the same wherever it is cut. */
  const everyCut = (mask: Masking.Mask, text: string | Uint8Array) => {
    const bytes = typeof text === "string" ? bytesOf(text) : text;
    const whole = pushed(mask, [bytes]).toString();
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const parts = [bytes.subarray(0, cut), bytes.subarray(cut)];
      assert.strictEqual(pushed(mask, parts).toString(), whole, String(cut));
    }
    const single = Array.from(bytes, (byte) => Uint8Array.of(byte));
    assert.strictEqual(pushed(mask, single).toString(), whole, "one by one");
    return whole;
  };

  it("hides a secret from its first start on when its code has another start inside", () => {
    const text = `s3cr3t-valu${ESC}]0;s3cr3t-valu${ST}e.`;
    assert.strictEqual(everyCut(maskOf("s3cr3t-value"), text), "[alloco_secret].");
    const nested = everyCut(maskOf("000bam]a"), "00\u009b\u009b1m00bam]a and 00bam]a");
    assert.strictEqual(nested, "[alloco_secret] and 00bam]a");
  });

  it("goes on after a byte in a title that is not text", () => {
    for (const end of [[7], [27, 92], [0xc2, 0x9c], []]) {
      const title = Buffer.concat([bytesOf(`${ESC}]0;x`), Uint8Array.of(0xc2, ...end)]);
      const text = Buffer.concat([bytesOf("hun"), title, bytesOf("ter22.")]);
      assert.strictEqual(everyCut(maskOf("hunter22"), text), "[alloco_secret].", String(end));
    }
  });

  it("hides only the start of a secret at a pause, and not what follows its colour", () => {
    const masker = maskOf("s3cr3t-value").masker();
    const rest = `${ESC}[0mstatus=ok&mode=fast`;
    const shown = [masker.push(bytesOf(`s3cr${rest}`)), masker.settle()];
    assert.strictEqual(textOf(shown), `[alloco_secret]${rest}`);
  });

  /** Characters that look random, the same for each seed. */
  const varied = (seed: number, length: number) =>
    Array.from({ length }, (_, at) => {
      const mixed = Math.imul(seed * 65_537 + at + 1, 0x9e3779b1);
      const again = Math.imul(mixed ^ (mixed >>> 15), 0x85ebca6b);
      return ALPHABET[(again ^ (again >>> 13)) & 63];
    }).join("");

  it("hides nothing in coloured logs, whatever the secrets", () => {
    const secrets = Array.from({ length: 50 }, (_, at) =>
      at % 2 === 0 ? varied(at, 24 + at) : `postgres://user${at}:${varied(at, 16)}@db.internal/app`,
    );
    const lines = Array.from({ length: 1500 }, (_, at) =>
      [
        `${ESC}[32m[12:00:${at % 60}]${ESC}[0m ${ESC}[1;34mINFO${ESC}[0m`,
        `Player ${ESC}[38;5;${at % 256}m${varied(at + 900, 9)}${ESC}[0m joined, id=${at * 7919}`,
        `${ESC}]8;;https://example.com/p/${varied(at + 5000, 30)}${ST}open${ESC}]8;;${ST}`,
        `${ESC}[2K${ESC}[1mDownloading${ESC}[0m [=====>    ] ${at % 100}%\n`,
      ].join(" "),
    ).join("");
    assert.strictEqual(pushed(maskOf(...secrets), [bytesOf(lines)]).toString(), lines);
  });

  it("does not block the node, whatever the secrets and the output", () => {
    // Of three letters only, so that nearly every way to go on is the start of some piece.
    const long = Array.from(varied(1, 61 * 1024), (char) => "abc"[char.charCodeAt(0) % 3]).join("");
    const repeated = `${"a".repeat(62)}bc`;
    const brackets = `${"]".repeat(40)}ab`;
    const attacks = [
      [long, `${ESC}]a${ESC}]b${ESC}]c`],
      [repeated, `${ESC}]${"a".repeat(50)}`],
      [repeated, `a${ESC}]${"a".repeat(3000)}\n`],
      [repeated, `a${ESC}[0m`],
      [brackets, `]]]${ESC}]]]]]]]]]]]]]]\n`],
      [`${"a\u00a0".repeat(20)}bc`, "a\u00a0"],
    ] as const;
    for (const [secret, part] of attacks) {
      const bytes = bytesOf(part.repeat(Math.ceil(65_536 / part.length)));
      for (const size of [bytes.length, 16]) {
        const matcher = new Matcher(SecretPatterns.ofAll([secret]).patterns);
        const before = matcher.trie.lookups;
        const scanner = new Scanner(matcher);
        let chunks = 0;
        for (let at = 0; at < bytes.length; at += size) {
          scanner.push(bytes.subarray(at, at + size));
          chunks += 1;
        }
        const work = matcher.trie.lookups - before;
        // A chunk looks again at the 63 bytes before it, and never at more.
        assert.isBelow(
          work,
          4096 + 100 * bytes.length + 5000 * chunks,
          `${part.slice(0, 20)} ${size}`,
        );
      }
    }
  });

  it("hides the rest of the line when a secret could go on in too many ways", () => {
    const secret = `${"]".repeat(40)}ab`;
    const text = `x ]]]${ESC}${"]".repeat(3000)} ${secret} end\nnext line`;
    const shown = everyCut(maskOf(secret), text);
    assert.strictEqual(shown, "x [alloco_secret]\nnext line");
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

  it("gives the same output wherever the input is cut, binary included", () => {
    const secrets = [KEY, PEM, "abcabcabd", "cabcabc-long", "hunter22"];
    const piece = FastCheck.oneof(
      FastCheck.constantFrom(...secrets),
      FastCheck.constantFrom(...secrets).chain((value) =>
        FastCheck.nat(value.length).map((end) => value.slice(0, end)),
      ),
      FastCheck.constantFrom("abc", "\n", "é", "[alloco_secret]", encodeURIComponent(KEY)),
      code,
      // A letter that a secret can start with, so that it is still open when the code comes.
      FastCheck.tuple(
        FastCheck.constantFrom("c", "h", "L"),
        code,
        FastCheck.constantFrom(...secrets),
      ).map((parts) => parts.join("")),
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
      { numRuns: 1000 },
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

  it("does not hide base64 of other text that begins like a secret", () => {
    const mask = maskOf("postgres://app:s3cr3t@db.internal/app");
    const other = Buffer.from("postgrey").toString("base64");
    assert.strictEqual(mask.text(other), other);
  });

  it.effect("gives each new hold its own time", () =>
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<RawChunk>();
      const seen: Array<RawChunk> = [];
      yield* Masking.masked(maskOf("s3cr3t-value"), Stream.fromQueue(input)).output.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))),
        Effect.forkScoped,
      );
      yield* Queue.offer(input, told("one s"));
      yield* TestClock.adjust("85 millis");
      yield* Queue.offer(input, told("o s3"));
      yield* TestClock.adjust("90 millis");
      assert.strictEqual(shownOf(seen), "one so ");
      yield* TestClock.adjust("10 millis");
      assert.strictEqual(shownOf(seen), "one so s3");
    }),
  );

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

  it("shows no 4 characters of a secret in a row, however it is written, cut or paused", () => {
    const secret = FastCheck.string({ minLength: 6, maxLength: 150 }).filter(
      (value) => value === value.trim() && isMaskable(value),
    );
    /** Some hold another one, as a database's URL holds its password. */
    const large = [1, 2, 3].map((seed) =>
      Array.from({ length: 50 }, (_, at) => `${seed}${at}${ALPHABET.slice(at, at + 61)}`).join(
        "\n",
      ),
    );
    const secrets = FastCheck.tuple(secret, secret, FastCheck.boolean()).map(([one, two, isIn]) => [
      ...(isIn ? [one, `db://${one}@${two}`] : [one, two]),
      ...large,
    ]);
    const bell = String.fromCharCode(7);
    const escape = String.fromCharCode(27);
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
    const plan = FastCheck.record({
      secrets,
      parts: FastCheck.array(
        FastCheck.record({
          before: FastCheck.string({ maxLength: 12 }),
          which: FastCheck.nat(1),
          form: FastCheck.nat(forms.length - 1),
          wrap: FastCheck.constantFrom(0, 64, 76),
          code: FastCheck.constantFrom("", `${escape}[31m`, `${escape}]8;;http://x.y/z${bell}`),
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
        out.push(masker.push(bytes.subarray(at)), masker.settle());
        const shown = textOf(out);
        const texts = [shown, NodeUtil.stripVTControlCharacters(shown)];
        const allowed = `${own}[alloco_secret]http://x.y/z`;
        const leaks = Arr.flatMap(values.slice(0, 2), piecesOf).filter(
          (piece) => !allowed.includes(piece) && texts.some((one) => one.includes(piece)),
        );
        assert.deepStrictEqual(leaks, [], shown);
      }),
      { numRuns: 200 },
    );
  });

  it("changes nothing in text without a secret, wherever it is cut or paused", () => {
    const text = FastCheck.array(
      FastCheck.oneof(
        FastCheck.constantFrom(
          "Hello world\n",
          "Password: ",
          "pos ",
          "\u001b[31mred\u001b[0m ",
          "s3c ",
          `${ESC}]0;my server${BEL}`,
          `${ESC}]8;;https://x.y/pos?s=3${ST}docs${ESC}]8;;${ST}`,
          `\r${ESC}[2K 41% [==>  ]`,
          `50${ESC} `,
          `${ESC}]`,
        ),
        FastCheck.string({ unit: "binary", maxLength: 20 }),
      ),
      { maxLength: 12 },
    ).map((all) => all.join(""));
    const values = ["worm-42", "postgres://app:hunter22@db/app", "s3cr3t-value", PEM];
    const mask = maskOf(...values);
    FastCheck.assert(
      FastCheck.property(text, FastCheck.nat(200), (whole, cut) => {
        const masker = mask.masker();
        const bytes = bytesOf(whole);
        const out = [masker.push(bytes.subarray(0, cut)), masker.settle()];
        out.push(masker.push(bytes.subarray(cut)), masker.settle());
        assert.strictEqual(textOf(out), whole);
        assert.strictEqual(mask.text(whole), whole);
      }),
      { numRuns: 1000 },
    );
  });
});
