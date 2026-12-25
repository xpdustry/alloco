import { CliError } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class OfflineFailed extends Schema.TaggedError<OfflineFailed>()("OfflineFailed", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export const usage = (message: string) =>
  Console.error(`error: ${message}`).pipe(
    Effect.andThen(Effect.fail(CliError.ValidationError.make({ message }))),
  );
