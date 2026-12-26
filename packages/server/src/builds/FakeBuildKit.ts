/** Fake `BuildKit` backed by `FakeEngine` for tests and `serve:fake`: a build that succeeds streams its archive into its pipe, as BuildKit does. */
import { Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { envLines, type Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { BuildKit, imageTag, type Probe, type ResultReader, runOn } from "./BuildKit.ts";
import { COMMIT_PREFIX } from "./FetchScript.ts";

export const FAKE_BUILDER_IMAGE = "moby/buildkit:fake-rootless";

/** The fake builder prints the metadata a real one writes to its scratch. */
const RESULT_PREFIX = "fake-result ";

const printedResult: ResultReader = (_job, logs) =>
  Effect.succeed(
    Option.map(Arr.findLast(Str.split(logs, "\n"), Str.startsWith(RESULT_PREFIX)), (line) =>
      line.slice(RESULT_PREFIX.length),
    ),
  );

const sha = (text: string | Uint8Array) => `sha256:${Crypto.sha256Hex(text)}`;
const blob = (digest: string) => `blobs/sha256/${digest.slice("sha256:".length)}`;

export const fakeImage = (build: Ids.BuildId) => {
  const layer = archive(entry({ name: "srv/hello.txt", content: `built by ${build}\n` }));
  const config = canonicalJson({
    architecture: "amd64",
    os: "linux",
    config: { User: "1000", Cmd: ["serve"] },
    rootfs: { type: "layers", diff_ids: [sha(layer)] },
  });
  const manifest = canonicalJson({
    schemaVersion: 2,
    config: { digest: sha(config), size: config.length },
    layers: [{ digest: sha(layer), size: layer.length }],
  });
  const index = canonicalJson({
    schemaVersion: 2,
    manifests: [
      {
        digest: sha(manifest),
        size: manifest.length,
        annotations: { "io.containerd.image.name": imageTag(build) },
      },
    ],
  });
  const bytes = archive(
    entry({ name: blob(sha(config)), content: config }),
    entry({ name: blob(sha(layer)), content: new TextDecoder("latin1").decode(layer) }),
    entry({ name: blob(sha(manifest)), content: manifest }),
    entry({ name: "index.json", content: index }),
  );
  return { bytes, digest: sha(manifest) };
};

const isBuildId = Schema.is(Ids.BuildId);

const envOf = (resolved: Resolved, name: string) =>
  Option.map(Arr.findFirst(envLines(resolved.process), Str.startsWith(`${name}=`)), (pair) =>
    pair.slice(name.length + 1),
  );

export const buildOf = (resolved: Resolved) =>
  Option.filter(envOf(resolved, "ALLOCO_BUILD"), isBuildId);

const runsBuildKit = (resolved: Resolved) => resolved.process.cmd?.[1] === "buildkit";

export const fakeCommit = (build: Ids.BuildId) => Crypto.sha256Hex(build).slice(0, 40);

export const succeeded = (
  resolved: Resolved,
): Option.Option<{ readonly exitCode: number; readonly logs: string }> =>
  Option.map(buildOf(resolved), (build) => {
    if (!runsBuildKit(resolved)) {
      return { exitCode: 0, logs: `fetching the source\n${COMMIT_PREFIX}${fakeCommit(build)}\n` };
    }
    const image = fakeImage(build);
    const result = canonicalJson({ "containerimage.digest": image.digest });
    return {
      exitCode: 0,
      logs: `#1 [internal] load build definition from Dockerfile\n#2 exporting to oci image format\n${RESULT_PREFIX}${result}\n`,
    };
  });

export const isBuildKit = (resolved: Resolved) =>
  Option.isSome(buildOf(resolved)) && runsBuildKit(resolved);

export const dockerfileOf = (resolved: Resolved) =>
  isBuildKit(resolved) ? envOf(resolved, "ALLOCO_DOCKERFILE") : Option.none();

interface Shape {
  readonly setProbe: (probe: Probe) => Effect.Effect<void>;
  readonly probes: Effect.Effect<number>;
}

export class FakeBuildKitControl extends Context.Service<FakeBuildKitControl, Shape>()(
  "alloco/builds/FakeBuildKitControl",
) {}

const USABLE: Probe = { usable: true, detail: "BuildKit starts (fake)" };

const make = Effect.gen(function* () {
  const engine = yield* Engine;
  const host = yield* FakeHostControl;
  const engineControl = yield* FakeEngineControl;
  yield* engineControl.addImage(FAKE_BUILDER_IMAGE);
  const answer = yield* Ref.make(USABLE);
  const latest = yield* Ref.make(Option.none<Probe>());
  const probes = yield* Ref.make(0);
  const probe = Effect.tap(Ref.get(answer), (found) =>
    Effect.andThen(
      Ref.update(probes, (n) => n + 1),
      Ref.set(latest, Option.some(found)),
    ),
  );
  const buildKit = BuildKit.of({
    probe,
    usable: Effect.flatMap(Ref.get(latest), (known) =>
      Option.isSome(known) ? Effect.succeed(known.value) : probe,
    ),
    latest: Ref.get(latest),
    run: (context, job, onLine) =>
      Effect.tap(
        runOn(engine, FAKE_BUILDER_IMAGE, printedResult)(context, job, onLine),
        (outcome) =>
          outcome.status === "ok"
            ? host.feedPipe(`${job.pipe}/image`, fakeImage(job.buildId).bytes)
            : Effect.void,
      ),
  });
  const control = FakeBuildKitControl.of({
    setProbe: (next) => Ref.set(answer, next),
    probes: Ref.get(probes),
  });
  return Context.make(BuildKit, buildKit).pipe(Context.add(FakeBuildKitControl, control));
});

export const layer = Layer.effectContext(make);
