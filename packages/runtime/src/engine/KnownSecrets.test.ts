import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as ContainerPolicy from "./ContainerPolicy.ts";
import { KnownSecrets, maskOf } from "./KnownSecrets.ts";
import { Label } from "./Labels.ts";

describe("engine/KnownSecrets", () => {
  it.effect("follows a server's secrets for its own output only", () =>
    Effect.gen(function* () {
      const replaced = [Redacted.make("replaced-value")];
      const known = KnownSecrets.of({ of: () => Effect.succeed(() => replaced) });
      const shown = Effect.fnUntraced(function* (labels: Record<string, string>) {
        const mask = yield* maskOf(known, labels, [Redacted.make("started-with")]);
        return mask.text("started-with replaced-value");
      });
      const of = (kind: string) => shown({ [Label.unit]: "unt_a", [Label.kind]: kind });
      const all = yield* Effect.all(
        [of("server"), of("installer"), of("worker"), shown({ [Label.kind]: "server" })],
        { concurrency: 1 },
      );
      assert.deepStrictEqual(all, [
        "[alloco_secret] [alloco_secret]",
        "[alloco_secret] [alloco_secret]",
        "[alloco_secret] replaced-value",
        "[alloco_secret] replaced-value",
      ]);
    }),
  );

  it("takes the secrets of a container from its variables and from what it was given besides", () => {
    const secrets = ContainerPolicy.secretsOf({
      env: { MODE: "survival", TOKEN: { secret: Redacted.make("in-the-env"), version: "1" } },
      alsoSecret: [Redacted.make("in-a-file")],
    });
    assert.deepStrictEqual(secrets.map(Redacted.value), ["in-the-env", "in-a-file"]);
  });
});
