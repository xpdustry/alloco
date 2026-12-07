/**
 * Whether a volume is quiet, over what the engine says runs now: what counts as mounting it, what
 * counts as only reading it, and an allowed writer that is not paused.
 */
import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Label, objectName } from "#engine/Labels.ts";
import { ContainerId, type LiveMounter } from "#engine/Objects.ts";

import * as QuietVolume from "./QuietVolume.ts";

const INSTALLATION = "test";
const VOLUME = Ids.VolumeId.make("vol_0000000000aaaaaaaaaaaaaaaa");
const UNIT = Ids.UnitId.make("unt_0000000000aaaaaaaaaaaaaaaa");
const OPERATION = Ids.OperationId.make("op_0000000000aaaaaaaaaaaaaaaa");
const TARGET: QuietVolume.Target = {
  volumeId: VOLUME,
  engineVolume: objectName(INSTALLATION, VOLUME),
  directory: `/srv/alloco/volumes/${VOLUME}/a1`,
};

type Mount = LiveMounter["mounts"][number];
const bind = (source: string, readOnly = false): Mount => ({
  type: "bind",
  name: null,
  source,
  readOnly,
});
const volume = (name: string, readOnly = false): Mount => ({
  type: "volume",
  name,
  source: `/var/lib/docker/volumes/${name}/_data`,
  readOnly,
});

const container = (
  id: string,
  mounts: ReadonlyArray<Mount>,
  state: LiveMounter["state"] = "running",
): LiveMounter => ({
  id: ContainerId.make(id.padEnd(12, "0")),
  name: id,
  state,
  labels: {},
  mounts,
});

/** The unit's own server container, as alloco names and labels it. */
const server = (state: LiveMounter["state"]): LiveMounter => ({
  id: ContainerId.make("server000000"),
  name: objectName(INSTALLATION, UNIT),
  state,
  labels: { [Label.installation]: INSTALLATION, [Label.kind]: "server", [Label.unit]: UNIT },
  mounts: [volume(TARGET.engineVolume)],
});

/** Labelled as the unit's server, under another name: not alloco's, so never quiesced. */
const lookAlike = (state: LiveMounter["state"]): LiveMounter => ({
  ...server(state),
  id: ContainerId.make("impostor0000"),
  name: "impostor",
});

const engine = (live: ReadonlyArray<LiveMounter>) => ({
  installation: INSTALLATION,
  listLiveMounters: Effect.succeed(live),
});

const policy = (allowed: ReadonlyArray<Ids.UnitId>): QuietVolume.Policy => ({
  operationId: OPERATION,
  stepIdx: 0,
  allowed: new Set(allowed),
});

describe("QuietVolume", () => {
  it.effect.each([
    { name: "its engine volume", mounts: [volume(TARGET.engineVolume)], readOnly: false },
    { name: "a bind of its directory", mounts: [bind(TARGET.directory)], readOnly: false },
    { name: "a bind of a folder above it", mounts: [bind("/srv/alloco")], readOnly: false },
    {
      name: "a bind of a folder inside it",
      mounts: [bind(`${TARGET.directory}/w`)],
      readOnly: false,
    },
    { name: "only a read-only bind of /", mounts: [bind("/", true)], readOnly: true },
    {
      name: "a read-only bind of / and its volume writable",
      mounts: [bind("/", true), volume(TARGET.engineVolume)],
      readOnly: false,
    },
  ])("counts a container mounting $name, writer or reader", (row) =>
    Effect.gen(function* () {
      const found = yield* QuietVolume.liveMounters(
        engine([container("other", row.mounts), container("away", [bind("/srv/other")])]),
        [TARGET],
      );
      assert.deepStrictEqual(
        found.map((mounter) => ({ name: mounter.name, readOnly: mounter.readOnly })),
        [{ name: "other", readOnly: row.readOnly }],
      );
      const { blockers } = QuietVolume.judge(found, policy([]));
      assert.lengthOf(blockers, row.readOnly ? 0 : 1);
    }),
  );

  it.effect.each([
    { state: "paused", quiet: true },
    { state: "running", quiet: false },
    { state: "restarting", quiet: false },
  ] as const)("calls a volume an allowed $state server mounts quiet: $quiet", (row) =>
    Effect.gen(function* () {
      const checked = yield* Effect.result(
        QuietVolume.requireQuiet(engine([server(row.state)]), [TARGET], policy([UNIT])),
      );
      assert.strictEqual(checked._tag === "Success", row.quiet);
    }),
  );

  it.effect("never takes a look-alike of an allowed server for it, paused or not", () =>
    Effect.gen(function* () {
      const found = yield* QuietVolume.liveMounters(engine([lookAlike("paused")]), [TARGET]);
      const { quiesce, blockers } = QuietVolume.judge(found, policy([UNIT]));
      assert.deepStrictEqual(
        [quiesce.length, blockers.map((mounter) => mounter.name)],
        [0, ["impostor"]],
      );
    }),
  );
});
