import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";

import * as Masker from "./LogSecretMasker.ts";

const secrets = (...values: ReadonlyArray<string>) =>
  Arr.map(values, (value) => Redacted.make(value));

/** `text` pushed in pieces cut at `cuts`, then flushed. */
const pushed = (
  redact: ReadonlyArray<Redacted.Redacted<string>>,
  text: string,
  cuts: ReadonlyArray<number>,
) => {
  const masker = Masker.masker(redact);
  let out = "";
  let from = 0;
  for (const cut of [...cuts, text.length]) {
    out += masker.push(text.slice(from, cut));
    from = cut;
  }
  return out + masker.flush();
};

describe("runtime/worker/Masker", () => {
  it("masks every secret, the longest where several start at once", () => {
    const redact = secrets("abc", "abcdef", "x");
    assert.strictEqual(
      Masker.masked(redact, "abcdef abc abcd x"),
      "[REDACTED] [REDACTED] [REDACTED]d [REDACTED]",
    );
    assert.strictEqual(Masker.masked([], "as is"), "as is");
    assert.strictEqual(Masker.masked(secrets(""), "as is"), "as is");
  });

  it("masks a secret whichever pushes split it, as if it came whole", () => {
    const redact = secrets("s3cret", "s3cret-longer", "\nline");
    const text = "a s3cret, a s3cret-longer, s3cre\nline and s3cret-long";
    const whole = Masker.masked(redact, text);
    assert.strictEqual(whole, "a [REDACTED], a [REDACTED], s3cre[REDACTED] and [REDACTED]-long");
    for (let one = 0; one <= text.length; one += 1) {
      for (let two = one; two <= text.length; two += 1) {
        assert.strictEqual(pushed(redact, text, [one, two]), whole, `cut at ${one} and ${two}`);
      }
    }
  });

  it("holds back only what could still begin a secret", () => {
    const masker = Masker.masker(secrets("token"));
    assert.strictEqual(masker.push("line one\n"), "line one\n");
    assert.strictEqual(masker.push("tail tok"), "tail ");
    assert.strictEqual(masker.push("e"), "");
    assert.strictEqual(masker.push("n!\n"), "[REDACTED]!\n");
    assert.strictEqual(masker.push("to"), "");
    assert.strictEqual(masker.flush(), "to");
  });
});
