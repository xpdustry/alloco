import { explore } from "@alloco/core/machines/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";

import { claim, Protection } from "./RenderProtection.ts";

interface Render {
  readonly phase: "idle" | "raised" | "writing" | "compare";
  readonly marked: boolean;
  readonly secretOnDisk: boolean;
  readonly incoming: boolean;
  readonly renamed: boolean;
}

const begin = (render: Render, secret: boolean): Render => {
  assert.strictEqual(claim(null, secret)._tag, "preserve", "the destination moved");
  const phase = secret && !render.marked ? "raised" : "writing";
  assert.strictEqual(claim(render.marked, secret)._tag, phase);
  return { ...render, phase, marked: render.marked || secret, incoming: secret, renamed: false };
};

it("protects secret bytes across failed writes, moved files and crashes", () => {
  explore<Render>({
    initial: [
      { phase: "idle", marked: false, secretOnDisk: false, incoming: false, renamed: false },
    ],
    maxStates: 50,
    *steps(render) {
      const { phase, marked, incoming, renamed } = render;
      if (phase === "idle") {
        for (const secret of [false, true]) {
          yield [secret ? "begin secret render" : "begin public render", begin(render, secret)];
        }
        return;
      }

      yield ["crash", { ...render, phase: "idle" }];
      if (phase === "compare") {
        const result = Protection.transition(
          { _tag: phase },
          { _tag: "Compared", at: 0, same: renamed },
        );
        assert.strictEqual(result._tag, renamed ? "preserve" : "revert");
        yield [
          "read back",
          { ...render, phase: "idle", marked: result._tag !== "revert" && marked },
        ];
        return;
      }

      const failure = Protection.transition({ _tag: phase }, { _tag: "Failed", at: 0 });
      assert.strictEqual(failure._tag, phase === "raised" ? "compare" : "preserve");
      yield ["write failed", { ...render, phase: failure._tag === "compare" ? "compare" : "idle" }];
      if (!renamed) {
        yield ["rename", { ...render, secretOnDisk: incoming, renamed: true }];
        return;
      }
      for (const here of [false, true]) {
        const result = Protection.transition({ _tag: phase }, { _tag: "Written", at: 0, here });
        assert.strictEqual(result._tag, here ? "commit" : "preserve");
        yield [
          here ? "commit write" : "destination moved",
          {
            ...render,
            phase: "idle",
            marked: result._tag === "commit" ? incoming : marked,
          },
        ];
      }
    },
    rules: {
      "secrets on disk always have a mark": ({ secretOnDisk, marked }) => !secretOnDisk || marked,
    },
  });
});
