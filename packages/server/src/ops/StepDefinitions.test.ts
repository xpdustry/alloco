import { Ids, type OperationSteps } from "@alloco/contract";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expectTypeOf } from "vitest";

import type { OperationRunner } from "./OperationRunner.ts";
import * as Steps from "./StepDefinitions.ts";

it("requires the declared input on every operation submission", () => {
  expectTypeOf<Steps.AllSpecs["tag"]>().toEqualTypeOf<OperationSteps.Tag>();
  type Runner = OperationRunner["Service"];
  type Submitted = Parameters<Runner["submit"]>[3]["steps"][number];
  expectTypeOf<Submitted>().toEqualTypeOf<Steps.StepDefinition>();
  expectTypeOf<Parameters<Runner["submitSystem"]>[3]["steps"][number]>().toEqualTypeOf<Submitted>();
  type MissingMode = { tag: "lifecycle.unit.restart"; input: { unitId: Ids.UnitId } };
  // @ts-expect-error -- a restart requires its mode as well as a unit ID.
  expectTypeOf<MissingMode>().toExtend<Submitted>();
  // @ts-expect-error -- the journal may contain unknown tags but submissions cannot.
  expectTypeOf<{ tag: "unknown"; input: null }>().toExtend<Submitted>();
});

it("ties handlers and checkpoints to their registered tag", () => {
  const count = Steps.spec("count", Schema.Int, Schema.Int);
  const once = Steps.spec("once", Schema.String, Schema.Never);
  const counter = Steps.define(count, {
    run: (context, input, checkpoint) => {
      // @ts-expect-error -- raw input is private to the journal adapter.
      expectTypeOf(context.input).toBeUnknown();
      // @ts-expect-error -- the checkpoint stores integers.
      const wrong = checkpoint.write("done");
      assert.isTrue(Effect.isEffect(wrong));
      return checkpoint.write(input);
    },
  });
  const stateless = Steps.define(once, {
    // @ts-expect-error -- a stateless step cannot save a checkpoint.
    run: (_context, input, checkpoint) => checkpoint.write(input),
  });
  const first = { count: counter };
  const handlers = Steps.combine(first, { once: stateless });
  type Registry = Steps.HandlerMap<typeof count | typeof once>;
  expectTypeOf(handlers).toExtend<Registry>();
  // @ts-expect-error -- registration cannot omit a declared tag.
  expectTypeOf(first).toExtend<Registry>();
  // @ts-expect-error -- registering a handler under another tag loses its decoder.
  expectTypeOf({ count: stateless, once: stateless }).toExtend<Registry>();
  // @ts-expect-error -- a second registration would shadow the first.
  assert.isDefined(Steps.combine(first, first));
});
