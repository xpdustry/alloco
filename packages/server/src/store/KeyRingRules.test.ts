/**
 * The key ring's own rules beside the preflight's: it reads only the key beside the database the
 * preflight vetted, and a read-only ring never puts a staged key in place.
 */
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as KeyRing from "./KeyRing.ts";
import * as TestStore from "./TestStore.ts";

const ringOn = (directory: string, options: { path?: string; readOnly?: boolean } = {}) =>
  KeyRing.layer({
    path: options.path ?? TestStore.keyFile(directory),
    ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
  }).pipe(Layer.provideMerge(TestStore.database(directory)));

layer(TestStore.platform, { buildPerTest: true })("store/KeyRing rules", (it) => {
  it.effect("reads no key but the one beside the database the preflight vetted", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const elsewhere = yield* TestStore.dataDir;
      const ring = ringOn(directory, { path: TestStore.keyFile(elsewhere) });
      const built = yield* Effect.exit(Effect.void.pipe(TestStore.boot(ring)));
      assert.isTrue(Exit.hasDies(built));
    }),
  );

  it.effect("leaves a staged key where it is when read-only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      yield* Effect.void.pipe(TestStore.boot(TestStore.layer(directory)));
      const staged = `${TestStore.keyFile(directory)}.0123456789ab.tmp`;
      yield* fs.rename(TestStore.keyFile(directory), staged);
      const refused = yield* Effect.flip(
        Effect.void.pipe(TestStore.boot(ringOn(directory, { readOnly: true }))),
      );
      const installed = yield* fs.exists(TestStore.keyFile(directory));
      const kept = yield* fs.exists(staged);
      assert.strictEqual(refused._tag, "KeyRingCorrupt");
      assert.deepStrictEqual([installed, kept], [false, true]);
    }),
  );
});
