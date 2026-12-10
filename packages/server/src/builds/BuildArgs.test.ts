import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as BuildArgs from "./BuildArgs.ts";

const sealed = Ids.SecretVersionId.make(`scv_${"0".repeat(26)}`);

const shown = (args: ReadonlyArray<BuildArgs.Pending>) =>
  Arr.map(args, (arg) =>
    "plain" in arg
      ? [arg.name, arg.plain]
      : "sealed" in arg
        ? [arg.name, arg.sealed]
        : [arg.name, `new:${Redacted.value(arg.secret)}`],
  );

describe("builds/BuildArgs", () => {
  it("starts from the build it repeats, replacing and dropping by name", () => {
    const inherited = [
      { name: "KEEP", value: "1", secret_version_id: null },
      { name: "TOKEN", value: null, secret_version_id: sealed },
      { name: "DROP", value: "x", secret_version_id: null },
      { name: "SWAP", value: "plain", secret_version_id: null },
    ];
    assert.deepStrictEqual(
      shown(
        BuildArgs.merge(inherited, {
          DROP: null,
          SWAP: { value: "hidden", secret: true },
          ADDED: { value: "2" },
        }),
      ),
      [
        ["ADDED", "2"],
        ["KEEP", "1"],
        ["SWAP", "new:hidden"],
        ["TOKEN", sealed],
      ],
    );
    assert.deepStrictEqual(shown(BuildArgs.merge([], undefined)), []);
  });

  it.effect("refuses more arguments than a build takes once merged", () =>
    Effect.gen(function* () {
      const many = (count: number) =>
        Arr.makeBy(count, (index) => ({ name: `A${index}`, value: "x", secret_version_id: null }));
      const fits = yield* BuildArgs.checked(BuildArgs.merge(many(32), undefined));
      assert.strictEqual(fits.length, 32);
      const over = yield* Effect.flip(
        BuildArgs.checked(BuildArgs.merge(many(32), { MORE: { value: "y" } })),
      );
      assert.strictEqual(over.code, "invalid_build_args");
    }),
  );

  it("masks a multi-line secret whole and line by line, however short a line", () => {
    const version = sealed;
    const masked = BuildArgs.redactions([
      { name: "PLAIN", plain: "visible" },
      { name: "ONE", secret: Redacted.make("one-line"), version },
      { name: "PEM", secret: Redacted.make("-----BEGIN-----\nAAAAAAAA\n }\n\n"), version },
    ]);
    assert.deepStrictEqual(Arr.map(masked, Redacted.value), [
      "one-line",
      "-----BEGIN-----\nAAAAAAAA\n }\n\n",
      "-----BEGIN-----",
      "AAAAAAAA",
      "}",
    ]);
  });
});
