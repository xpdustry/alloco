import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command } from "effect/ui";

/** Hands `text` to the browser as a download. */
export const SaveTextFile = Command.make(
  "SaveTextFile",
  { args: { name: Schema.String, text: Schema.Redacted(Schema.String) } },
  ({ name, text }) =>
    Effect.sync(() => {
      const url = URL.createObjectURL(new Blob([Redacted.value(text)], { type: "text/plain" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
    }),
);
