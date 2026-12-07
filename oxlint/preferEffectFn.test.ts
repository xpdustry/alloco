import { describe } from "vitest";

import { preferEffectFn } from "./preferEffectFn.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(preferEffectFn);

describe("alloco/prefer-effect-fn", () => {
  rule.valid(
    "allows inline programs and layer construction",
    `
    import * as Effect from "effect/Effect";
    import * as Layer from "effect/Layer";
    export const program = Effect.gen(function* () { yield* Effect.void; });
    export const layer = Layer.effectDiscard(Effect.gen(function* () { yield* Effect.void; }));
  `,
  );

  rule.valid(
    "allows named functions and deliberate untraced functions",
    `
    import * as Effect from "effect/Effect";
    export const read = Effect.fn("Files.read")(function* () { yield* Effect.void; });
    export const chunk = Effect.fnUntraced(function* () { yield* Effect.void; });
  `,
  );

  rule.valid(
    "allows inline option and error callbacks",
    `
    import * as Effect from "effect/Effect";
    import * as Option from "effect/Option";
    export const program = Option.match(Option.none(), {
      onNone: () => Effect.gen(function* () { yield* Effect.void; }),
      onSome: () => Effect.void,
    });
    export const recovered = Effect.fail({ _tag: "Failed" }).pipe(Effect.catchTags({
      Failed: () => Effect.gen(function* () { yield* Effect.void; }),
    }));
  `,
  );

  rule.valid(
    "allows reference default-value callbacks",
    `
    import * as Context from "effect/Context";
    import * as Effect from "effect/Effect";
    export const Default = Context.Reference("Default", {
      defaultValue: () => Effect.gen(function* () { yield* Effect.void; }),
    });
  `,
  );

  rule.invalid(
    "reports service members named like match or reference callbacks",
    `
    import * as Effect from "effect/Effect";
    export const service = Service.of({
      onSome: () => Effect.gen(function* () { yield* Effect.void; }),
      defaultValue: () => Effect.gen(function* () { yield* Effect.void; }),
    });
  `,
    2,
  );

  rule.valid(
    "does not mistake other namespaces or shadowed locals for Effect",
    `
    import * as Effect from "effect/Effect";
    const Other = { gen: (body: () => unknown) => body() };
    export const other = () => Other.gen(function* () {});
    export function scoped(Effect: typeof Other) {
      return Effect.gen(function* () {});
    }
    export const effect = Effect.void;
  `,
  );

  rule.valid(
    "leaves functions with synchronous setup for manual review",
    `
    import * as Effect from "effect/Effect";
    export const read = () => {
      const state = new Map();
      return Effect.gen(function* () { yield* Effect.void; return state; });
    };
  `,
  );

  rule.invalid(
    "reports a named arrow wrapper",
    `
    import * as Effect from "effect/Effect";
    export const read = (path: string) => Effect.gen(function* () {
      yield* Effect.void;
      return path;
    });
  `,
  );

  rule.invalid(
    "reports a declaration with pipe transforms",
    `
    import * as Effect from "effect/Effect";
    export function read() {
      return Effect.gen(function* () { yield* Effect.void; }).pipe(Effect.asVoid);
    }
  `,
  );

  rule.invalid(
    "reports a function expression",
    `
    import * as Effect from "effect/Effect";
    export const read = function() { return Effect.gen(function* () { yield* Effect.void; }); };
  `,
  );

  rule.invalid(
    "reports service members",
    `
    import * as Effect from "effect/Effect";
    export const service = {
      read: () => Effect.gen(function* () { yield* Effect.void; }),
    };
  `,
  );

  rule.invalid(
    "recognizes bare-package and direct gen imports",
    `
    import { Effect } from "effect";
    import { gen, void as noop } from "effect/Effect";
    export const read = () => Effect.gen(function* () { yield* Effect.void; });
    export const write = () => gen(function* () { yield* noop; });
  `,
    2,
  );
  rule.invalid(
    "reports class fields and methods",
    `
    import * as Effect from "effect/Effect";
    export class Service {
      read = () => Effect.gen(function* () { yield* Effect.void; });
      write() { return Effect.gen(function* () { yield* Effect.void; }); }
    }
  `,
    2,
  );

  rule.valid(
    "allows getters that expose an effect value",
    `
    import * as Effect from "effect/Effect";
    export class Service {
      get read() { return Effect.gen(function* () { yield* Effect.void; }); }
    }
  `,
  );
});
