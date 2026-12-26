/** Writes an update record as the release before the machine did. */
import { FileMode } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as UpdateRecord from "./UpdateRecord.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(UpdateRecord.UpdateRecord));

export const write = Effect.fn("TestUpdateRecord.write")(function* (
  dataDir: string,
  record: UpdateRecord.UpdateRecord,
) {
  const host = yield* Host;
  const text = yield* Effect.orDie(encode(record));
  yield* host.writeFileAt(dataDir, "update.json", new TextEncoder().encode(`${text}\n`), {
    mode: FileMode.of({ owner: { r: true, w: true } }),
  });
});
