/**
 * The live host's bounds and its atomic write, at their edges: a temporary that never reuses an
 * entry already there, an owner's group applied on its own, a read that stops at its cap however
 * the file grows, and a listing truncated exactly past its limit.
 */
import * as NodeFS from "node:fs";
import * as NodeProcess from "node:process";

import { FileMode } from "@alloco/contract";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";

import * as Host from "./Host.ts";
import { hostGid } from "./Ownership.ts";

const liveHost = Effect.map(Layer.build(Host.layer({})), Context.get(Host.Host));

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-host-rules-" }),
);

const FILE = FileMode.fromStat(0o644);
const SEED = "host-rules";
const encoder = new TextEncoder();

layer(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer), { buildPerTest: true })(
  "host/LiveHost rules",
  (it) => {
    it.effect("never writes through an entry already at its temporary's name", () =>
      Effect.gen(function* () {
        const host = yield* liveHost;
        const dir = yield* tempDir;
        // The temporary's name, as the write draws it under the same seed.
        const suffix = yield* Random.nextIntBetween(0, 2 ** 31).pipe(Random.withSeed(SEED));
        const temporary = `.alloco-${suffix.toString(36).padStart(6, "0")}.tmp`;
        NodeFS.writeFileSync(`${dir}/sentinel`, "sentinel");
        NodeFS.linkSync(`${dir}/sentinel`, `${dir}/${temporary}`);
        const written = yield* Effect.result(
          host
            .writeFileAt(dir, "target", encoder.encode("written"), { mode: FILE })
            .pipe(Random.withSeed(SEED)),
        );
        assert.strictEqual(written._tag, "Failure");
        assert.strictEqual(NodeFS.readFileSync(`${dir}/sentinel`, "utf8"), "sentinel");
        assert.isFalse(NodeFS.existsSync(`${dir}/target`));
      }),
    );

    it.effect(
      "gives a written file the group it was asked for, with no uid given",
      () =>
        Effect.gen(function* () {
          const host = yield* liveHost;
          const dir = yield* tempDir;
          const group = hostGid(4242);
          yield* host.writeFileAt(dir, "f", encoder.encode("f"), { mode: FILE, gid: group });
          assert.strictEqual(NodeFS.statSync(`${dir}/f`).gid, group);
        }),
      { tags: ["root"] },
    );

    it.effect("stops a read at its cap when the file holds more than it said", () =>
      Effect.gen(function* () {
        const host = yield* liveHost;
        // procfs files say they are empty and then read as long as they are.
        const read = yield* Effect.flip(
          host.readFile(`/proc/${NodeProcess.pid}`, "status", { maxBytes: 8 }),
        );
        assert.strictEqual(read._tag, "HostFsError");
        const whole = yield* host.readFile(`/proc/${NodeProcess.pid}`, "status", {
          maxBytes: 1 << 20,
        });
        assert.isTrue(Option.isSome(whole));
      }),
    );

    it.effect("calls a listing truncated only past its limit", () =>
      Effect.gen(function* () {
        const host = yield* liveHost;
        const dir = yield* tempDir;
        for (const name of ["a", "b", "c"]) NodeFS.writeFileSync(`${dir}/${name}`, name);
        const listings = yield* Effect.forEach(
          [2, 3, 4],
          (limit) => host.listDir(dir, "", { limit }),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          listings.map((listing) =>
            listing._tag === "listed" ? [listing.entries.length, listing.truncated] : listing._tag,
          ),
          [
            [2, true],
            [3, false],
            [3, false],
          ],
        );
      }),
    );
  },
);
