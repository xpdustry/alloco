/**
 * Whether a volume is quiet, over what the engine says runs now: what counts as mounting it, what
 * counts as only reading it, and an allowed writer that is not paused.
 */
import { Ids } from "@alloco/contract";
import { ContainerId, type LiveMounter } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { unitContainerName } from "@alloco/runtime/engine/UnitContainer.ts";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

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

/** The store records the server's container as the unit's. */
const RECORDED = new Map([[UNIT, "server000000"]]);

/** Labelled as the unit's server, under another name: not alloco's, so never quiesced. */
const lookAlike = (state: LiveMounter["state"]): LiveMounter => ({
  ...server(state),
  id: ContainerId.make("impostor0000"),
  name: "impostor",
});

/** Named exactly as alloco names the unit's server now, which the engine no longer refuses beside a legacy name. */
const copy = (state: LiveMounter["state"]): LiveMounter => ({
  ...server(state),
  id: ContainerId.make("copy00000000"),
  name: unitContainerName(INSTALLATION, UNIT, {
    organisation: "Acme",
    project: "Games",
    unit: "Paper",
  }),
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
        RECORDED,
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
    { state: "unknown", quiet: false },
  ] as const)("calls a volume an allowed $state server mounts quiet: $quiet", (row) =>
    Effect.gen(function* () {
      const node = engine([server(row.state)]);
      const found = yield* QuietVolume.liveMounters(node, [TARGET], RECORDED);
      assert.isEmpty(QuietVolume.judge(found, policy([UNIT])).blockers);
      const checked = yield* Effect.result(
        QuietVolume.requireQuiet(node, [TARGET], policy([UNIT]), RECORDED),
      );
      assert.strictEqual(checked._tag === "Success", row.quiet);
    }),
  );

  it.effect("never takes a look-alike of an allowed server for it, paused or not", () =>
    Effect.gen(function* () {
      const found = yield* QuietVolume.liveMounters(
        engine([lookAlike("paused")]),
        [TARGET],
        RECORDED,
      );
      const { quiesce, blockers } = QuietVolume.judge(found, policy([UNIT]));
      assert.deepStrictEqual(
        [quiesce.length, blockers.map((mounter) => mounter.name)],
        [0, ["impostor"]],
      );
    }),
  );

  it.effect.each([
    { copy: "running", server: "running" },
    { copy: "running", server: "paused" },
    { copy: "paused", server: "running" },
    { copy: "unknown", server: "paused" },
    { copy: "running", server: "stopped" },
  ] as const)(
    "blocks on a $copy copy named like the $server server, and quiesces only the recorded one",
    (row) =>
      Effect.gen(function* () {
        const live =
          row.server === "stopped" ? [copy(row.copy)] : [server(row.server), copy(row.copy)];
        const found = yield* QuietVolume.liveMounters(engine(live), [TARGET], RECORDED);
        const { quiesce, blockers } = QuietVolume.judge(found, policy([UNIT]));
        assert.deepStrictEqual(
          [quiesce.map((mounter) => mounter.name), blockers.map((mounter) => mounter.name)],
          [row.server === "stopped" ? [] : [objectName(INSTALLATION, UNIT)], [copy(row.copy).name]],
        );
        const checked = yield* Effect.result(
          QuietVolume.requireQuiet(engine(live), [TARGET], policy([UNIT]), RECORDED),
        );
        assert.strictEqual(checked._tag, "Failure", "a backup never runs beside the copy");
      }),
  );

  it.effect("blocks on a server named for its unit until the store records it", () =>
    Effect.gen(function* () {
      const found = yield* QuietVolume.liveMounters(
        engine([server("paused")]),
        [TARGET],
        new Map(),
      );
      assert.deepStrictEqual(
        QuietVolume.judge(found, policy([UNIT])).blockers.map((mounter) => mounter.name),
        [objectName(INSTALLATION, UNIT)],
      );
    }),
  );

  it.effect("leaves the node's own container out, and nobody else's", () =>
    Effect.gen(function* () {
      const found = yield* QuietVolume.liveMounters(
        engine([container("alloco", [bind("/srv/alloco")]), container("other", [bind("/srv")])]),
        [TARGET],
        RECORDED,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ALLOCO_NODE_CONTAINER: "alloco" })),
        ),
      );
      assert.deepStrictEqual(
        found.map(({ name }) => name),
        ["other"],
      );
    }),
  );

  it.effect("lets a step's own worker write, not the one of another step", () =>
    Effect.gen(function* () {
      const worker = (step: string): LiveMounter => ({
        ...container(step, [volume(TARGET.engineVolume)]),
        name: objectName(INSTALLATION, OPERATION, step),
        labels: { [Label.installation]: INSTALLATION, [Label.kind]: "helper" },
      });
      const found = yield* QuietVolume.liveMounters(
        engine([worker("0"), worker("1")]),
        [TARGET],
        RECORDED,
        { operationId: OPERATION, stepIdx: 0 },
      );
      assert.deepStrictEqual(
        QuietVolume.judge(found, policy([])).blockers.map(({ name }) => name),
        [objectName(INSTALLATION, OPERATION, "1")],
      );
    }),
  );
});
