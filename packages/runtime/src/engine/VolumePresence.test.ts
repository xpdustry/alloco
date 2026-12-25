import { Ids, Ownership } from "@alloco/contract";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Engine } from "./Engine.ts";
import * as FakeEngine from "./FakeEngine.ts";
import { Label } from "./Labels.ts";
import {
  backendSpec,
  gatewayMounts,
  ownedVolume,
  preparedMount,
  recipeMounts,
} from "./VolumePresence.ts";

const volumeId = Ids.VolumeId.make("vol_01jz0000000000000000000000");
const operation = Ids.OperationId.make("op_01jz0000000000000000000000");
const name = "alloco.test.data";
const plan = { type: "volume", name, target: "/data" } as const;
const spec = {
  kind: "server",
  name: "alloco.test.unit",
  image: "test",
  network: { mode: "none" },
  resources: { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024 },
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
} as const;

it.effect("only a prepared volume can back a server mount", () =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    yield* engine.createVolume({ name, kind: "volume", labels: { [Label.volume]: volumeId } });
    const volume = yield* ownedVolume(engine, name, volumeId);
    // @ts-expect-error -- a planned name does not prove presence.
    const raw = engine.createContainer({ ...spec, mounts: [plan] });
    // @ts-expect-error -- a provisioning worker can mount before the server can.
    const unprepared = engine.createContainer({ ...spec, mounts: [{ ...plan, volume }] });
    assert.isTrue([raw, unprepared].every(Effect.isEffect));
    const mount = {
      volumeId,
      target: plan.target,
      readOnly: true,
      preparation: { engineVolume: name, handOver: true, permissions: "done" as const },
    };
    const pending = yield* Effect.flip(
      preparedMount(engine, { ...mount, preparation: { ...mount.preparation, seed: "started" } }),
    );
    assert.strictEqual(pending._tag, "VolumeUnprepared");
    const checked = yield* preparedMount(engine, mount);
    const copied = engine.createContainer({
      ...spec,
      mounts: [
        // @ts-expect-error -- public fields cannot forge a replacement volume.
        { ...checked, volume: { volumeId, installation: engine.installation, name: "other" } },
      ],
    });
    assert.isTrue(Effect.isEffect(copied));
    const control = yield* FakeEngine.FakeEngineControl;
    yield* control.addImage(spec.image);
    const ready = { ...spec, mounts: [checked] };
    const foreign = yield* Effect.flip(backendSpec("other", ready));
    assert.strictEqual(foreign._tag, "EngineBadRequest");
    const id = yield* engine.createContainer(ready);
    const found = yield* engine.inspectContainer(id);
    assert.strictEqual(found.mounts[0]?.name, name);
    assert.isTrue(found.mounts[0]?.readOnly);
  }).pipe(Effect.provide(FakeEngine.layer({ installation: "test" }))),
);

it.effect("rejects a name reused by another volume, gateway or recipe run", () =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    yield* engine.createVolume({ name, kind: "volume", labels: { [Label.volume]: "different" } });
    const wrong = yield* Effect.flip(ownedVolume(engine, name, volumeId));
    assert.strictEqual(wrong._tag, "VolumeLost");
    const gateway = yield* Effect.flip(gatewayMounts(engine, [plan]));
    assert.strictEqual(gateway._tag, "VolumeLost");
    yield* engine.removeVolume(name);
    yield* engine.createVolume({
      name,
      kind: "recipe-volume",
      labels: { [Label.operation]: "another-run" },
    });
    const recipe = yield* Effect.flip(recipeMounts(engine, [plan], operation));
    assert.strictEqual(recipe._tag, "VolumeLost");
  }).pipe(Effect.provide(FakeEngine.layer({ installation: "test" }))),
);
