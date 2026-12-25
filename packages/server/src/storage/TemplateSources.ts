import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import type { Builtins } from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import type { TemplateContext, TemplateValue } from "./Templates.ts";

export interface TemplateInputs {
  readonly builtins: Builtins;
  /** Pre-read container environment; loaded from the database when omitted. */
  readonly environment?: Environment.Environment | undefined;
  /** Variables the recipe means to be left unset (`RecipeRevisions.optionalVariables`): unset, they fill in empty. */
  readonly optional?: ReadonlySet<string> | undefined;
}

const secretNames = (environment: Environment.Environment) =>
  new Set(Arr.map(Environment.secretsOf(Environment.effective(environment)), ({ key }) => key));

/**
 * Builds the template context for a unit. Decrypts secrets only when `reveal` is set (for host
 * rendering); previews never receive secret values.
 */
export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;

  const valueOf = Effect.fn("TemplateSources.valueOf")(function* (
    value: Environment.Value,
    reveal: boolean,
  ) {
    if (value.kind === "value") {
      const plain: TemplateValue = { kind: "value", value: value.value };
      return plain;
    }
    const secret: TemplateValue = {
      kind: "secret",
      value: reveal ? yield* secrets.decryptVersion(value.version) : Redacted.make(""),
    };
    return secret;
  });

  const valuesOf = (entries: ReadonlyArray<Environment.Entry>, reveal: boolean) =>
    Effect.map(
      Effect.forEach(
        entries,
        ({ key, value }) => Effect.map(valueOf(value, reveal), (one) => [key, one] as const),
        { concurrency: 1 },
      ),
      (pairs) => new Map(pairs),
    );

  const load = Effect.fn("TemplateSources.load")(function* (
    unit: Ids.UnitId,
    inputs: TemplateInputs,
    reveal: boolean,
  ) {
    const environment = inputs.environment ?? (yield* readDb.read(Environment.read(unit)));
    const context: TemplateContext = {
      server: yield* valuesOf(environment.own, reveal),
      project: yield* valuesOf(environment.project, reveal),
      builtins: inputs.builtins,
      optional: inputs.optional,
    };
    return context;
  });

  const secretsOf = (unit: Ids.UnitId) => Effect.map(Environment.read(unit), secretNames);

  return { load, secretsOf };
});
