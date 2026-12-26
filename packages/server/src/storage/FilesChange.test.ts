import { Access } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import { versionOf } from "./files/PathAccess.ts";
import * as TestFiles from "./TestFiles.ts";
import type { Change } from "./UnitFilesService.ts";

const { MiB } = TestFiles;
const encoder = new TextEncoder();

const write = (path: string, content: Uint8Array, expect: Change["expect"]): Change => ({
  op: "write",
  path,
  expect,
  bytes: content.length,
  content: Stream.make(content),
});

const sha = (content: Uint8Array) => ({ sha256: Crypto.sha256Hex(content) });

const holds = (directory: string, name: string, expected: string | null) =>
  Effect.map(
    Effect.flatMap(FakeHostControl, (host) => host.entry(`${directory}/${name}`)),
    (entry) => {
      const found =
        entry !== undefined && entry.type === "file"
          ? new TextDecoder().decode(entry.content)
          : null;
      assert.strictEqual(found, expected, name);
    },
  );

layer(TestStore.platform, { buildPerTest: true })("Files.change", (it) => {
  it.effect("refuses a file replaced by other bytes of the same size, keeping it", () =>
    TestFiles.onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const ours = encoder.encode("mod-a v1");
        yield* files.change(admin, unit, write("/data/mod.jar", ours, "absent"));
        yield* files.writeFile(admin, unit, "/data/mod.jar", encoder.encode("mod-b v1"));
        const refused = yield* Effect.flip(
          files.change(admin, unit, { op: "delete", path: "/data/mod.jar", expect: sha(ours) }),
        );
        assert.deepInclude(refused, { _tag: "Conflict", code: "stale_revision" });
        const renamed = yield* Effect.flip(
          files.change(admin, unit, {
            op: "rename",
            path: "/data/mod.jar",
            expect: sha(ours),
            to: "/data/mod.jar.off",
          }),
        );
        assert.deepInclude(renamed, { _tag: "Conflict", code: "stale_revision" });
        yield* holds(directory, "mod.jar", "mod-b v1");
      }),
    ),
  );

  it.effect("checks the expected bytes of a file larger than 8 MiB", () =>
    TestFiles.onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const big = new Uint8Array(9 * MiB).fill(7);
        yield* files.change(admin, unit, write("/data/big.jar", big, "absent"));
        const next = new Uint8Array(9 * MiB).fill(8);
        yield* files.change(admin, unit, write("/data/big.jar", next, sha(big)));
        yield* files.writeFile(admin, unit, "/data/big.jar", encoder.encode("small"), {
          ifMatch: versionOf(next),
        });
        yield* holds(directory, "big.jar", "small");
      }),
    ),
  );

  it.effect("renames without replacing, and creates only where nothing is", () =>
    TestFiles.onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const mod = encoder.encode("mod");
        const off = {
          op: "rename",
          path: "/data/mod.jar",
          expect: sha(mod),
          to: "/data/mod.jar.off",
        } as const;
        yield* files.change(admin, unit, write("/data/mod.jar", mod, "absent"));
        yield* files.writeFile(admin, unit, "/data/mod.jar.off", encoder.encode("mine"));
        const clash = yield* Effect.flip(files.change(admin, unit, off));
        assert.deepInclude(clash, { _tag: "Conflict", code: "already_exists" });
        const created = yield* Effect.flip(
          files.change(admin, unit, write("/data/mod.jar.off", mod, "absent")),
        );
        assert.deepInclude(created, { _tag: "Conflict", code: "already_exists" });
        yield* holds(directory, "mod.jar.off", "mine");
      }),
    ),
  );

  it.effect("keeps a file that appears while a new one is written", () =>
    TestFiles.onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const theirs = encoder.encode("theirs");
        const ours = encoder.encode("ours");
        const racing = Stream.concat(
          Stream.fromEffect(Effect.as(host.addFile(`${directory}/mod.jar`, theirs), ours)),
          Stream.empty,
        );
        const refused = yield* Effect.flip(
          files.change(admin, unit, {
            op: "write",
            path: "/data/mod.jar",
            expect: "absent",
            bytes: ours.length,
            content: racing,
          }),
        );
        assert.deepInclude(refused, { _tag: "Conflict", code: "already_exists" });
        yield* holds(directory, "mod.jar", "theirs");
      }),
    ),
  );

  it.effect("refuses a symlink in place of the file, and refuses a reader before any change", () =>
    TestFiles.onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const old = encoder.encode("old");
        yield* files.change(admin, unit, write("/data/old.jar", old, "absent"));
        yield* host.addSymlink(`${directory}/link.jar`, "old.jar");
        for (const step of [
          { op: "delete", path: "/data/link.jar", expect: sha(old) },
          { op: "rename", path: "/data/link.jar", expect: sha(old), to: "/data/link.jar.off" },
        ] as const) {
          assert.include(
            ["Conflict", "FilesPathRefused"],
            (yield* Effect.flip(files.change(admin, unit, step)))._tag,
          );
        }
        const reader = yield* TestAccess.agent(admin, [
          { scope: Access.unitScope(unit), permission: "files.read" },
        ]);
        const refused = yield* TestAccess.refusal(
          files.change(reader, unit, { op: "delete", path: "/data/old.jar", expect: sha(old) }),
        );
        assert.strictEqual(refused, "Forbidden");
        yield* holds(directory, "old.jar", "old");
        assert.strictEqual((yield* host.entry(`${directory}/link.jar`))?.type, "symlink");
      }),
    ),
  );
});
