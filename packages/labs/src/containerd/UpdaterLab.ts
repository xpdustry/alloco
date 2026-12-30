/** Nodes of this checkout for the labs that update them. */
import { FileMode } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as EngineLive from "@alloco/runtime/engine/LiveEngine.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as InstallSettings from "@alloco/server/system/InstallSettings.ts";
import { probeReady } from "@alloco/server/system/UpdateParts.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as CheckoutImages from "./CheckoutImages.ts";
import * as Lab from "./Lab.ts";

const RWX = { r: true, w: true, x: true };
const RX = { r: true, x: true };
const READABLE_DIRECTORY = FileMode.of({ owner: RWX, group: RX, other: RX });
const PRIVATE_DIRECTORY = FileMode.of({ owner: RWX });
const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

const decodeImageId = Schema.decodeUnknownEffect(ImageId);

export const platform = Layer.mergeAll(
  Host.layer(),
  SelfContainers.layer({ socketPath: EngineLive.DEFAULT_SOCKET }),
  Lab.logged,
  BunServices.layer,
  Client.layer,
);

/** v3's migration: a table a rollback must take away with the store it restores. v3 then exits. */
const MIGRATION = `import { Database } from "bun:sqlite";
const db = new Database(process.env.ALLOCO_DATA_DIR + "/alloco.db");
db.exec("CREATE TABLE IF NOT EXISTS lab_v3_marker (note TEXT)");
db.close();`;

/** Only 0.0.0 and YYYY.M.BUILD can be stamped into a binary. */
export const versionOf = (minor: number) => `2026.1.${minor}`;

/** Shorter than the 15 s production default; these tests verify settle watching, not its duration. */
export const SETTLE_SECONDS = 2;

/**
 * This checkout's image stamped as `versionOf(minor)`, run as it ships; v3 migrates, then exits without
 * serving, and v4 serves with an engine socket that is not there: alive, never ready. v5 is v4, but
 * has the store locked for longer than any boot before it boots. v6 is as it ships.
 */
export const buildNode = Effect.fn("buildNode")(function* (minor: number) {
  const { nodeImage } = yield* Lab.settings;
  const tag = `alloco-lab/v${minor}:checkout`;
  yield* CheckoutImages.buildCheckoutImage(CheckoutImages.CHECKOUT_IMAGES.worker, {
    tag,
    version: versionOf(minor),
  });
  const shipped = yield* Lab.imageId(tag);
  if (minor < 3 || minor > 5) return yield* decodeImageId(shipped);
  const serve = "ALLOCO_CONTAINERD_SOCKET=/nowhere/containerd.sock exec alloco serve";
  const entry =
    minor === 3
      ? "bun /lab/migrate.mjs && exit 1"
      : minor === 4
        ? serve
        : `flock --timeout 1 "$ALLOCO_DATA_DIR/store.lock" sleep 4; ${serve}`;
  const dockerfile = [
    `FROM ${tag}`,
    // `Lab.build` reuses an image by its Dockerfile, which must change with the checkout's.
    `LABEL alloco-lab.shipped=${shipped}`,
    `COPY --from=${nodeImage} /usr/local/bin/bun /usr/local/bin/bun`,
    `COPY <<'MIGRATION' /lab/migrate.mjs\n${MIGRATION}\nMIGRATION`,
    `ENTRYPOINT ${entry}`,
  ].join("\n");
  return yield* Effect.flatMap(Lab.build(`alloco-lab/broken-v${minor}`, dockerfile), decodeImageId);
});

export const named = (name: string) =>
  Effect.flatMap(SelfContainers.SelfContainers, (containers) => containers.inspect(name));
export const nodeNamed = (name: string) => Effect.flatMap(named(name), Effect.fromOption);

/** The node on `port` once it answers ready as `version`: what it reports. */
export const readyAt = (port: number, name: string, version: string) =>
  Lab.until(
    probeReady(`http://127.0.0.1:${port}`),
    Option.exists((report) => report.ready && report.version === version),
  ).pipe(
    Effect.flatMap(Effect.fromOption),
    Effect.tapError((error) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const node = yield* Effect.flatMap(named(name), Effect.fromOption);
        const log = yield* fs.readFileString(node.logPath);
        yield* Effect.logError(`${name}: ${error.message}`, log.slice(-8000));
      }).pipe(Effect.ignore),
    ),
  );

/** Every container this lab makes, whatever the updater renames it to. */
export const mine = (label: string) =>
  Effect.flatMap(SelfContainers.SelfContainers, (containers) =>
    Effect.map(
      containers.list,
      Arr.filter(({ labels }) => labels["alloco-lab"] === label),
    ),
  );
const removeMine = Effect.fn("removeMine")(
  function* (label: string) {
    const containers = yield* SelfContainers.SelfContainers;
    for (const { id } of yield* mine(label)) yield* containers.remove(id);
  },
  (removal) => Effect.ignore(removal),
);

/** What `alloco install` would write for a node of this lab. */
export const launchOf = Effect.fn("launchOf")(function* (
  name: string,
  port: number,
  label: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const containers = yield* SelfContainers.SelfContainers;
  const root = yield* Lab.scratch(`${label}-`);
  const layout = InstallSettings.layoutOf(root);
  for (const { path: directory, readable } of InstallSettings.ownDirectories(layout)) {
    yield* fs.makeDirectory(directory, {
      recursive: true,
      mode: readable ? READABLE_DIRECTORY : PRIVATE_DIRECTORY,
    });
  }
  const storageDir = yield* containers.storageDir;
  const installed = InstallSettings.launchSettingsOf({
    layout,
    name,
    port,
    containerdSocket: EngineLive.DEFAULT_SOCKET,
    storageDir,
    // A gateway would bind 80 and 443.
    gatewayImage: undefined,
    builderImage: undefined,
    nodeAddresses: "127.0.0.1",
    origins: "",
    s3LoopbackOrigins: "",
    addressPool: "",
  });
  const launch = {
    ...installed,
    labels: { "alloco-lab": label },
  };
  const launchJson = yield* Lab.encodeJson(launch);
  yield* fs.writeFileString(layout.launchFile, launchJson, { mode: PRIVATE_FILE });
  yield* Effect.addFinalizer(() => removeMine(label));
  yield* Effect.addFinalizer(() =>
    Effect.ignore(fs.remove(layout.stateDir, { recursive: true, force: true })),
  );
  return { launch, data: layout.dataDir, settingsFile: layout.launchFile, layout };
});

/** The host's own `alloco`, run as an operator does. */
export const hostRuns = Effect.fn("hostRuns")(function* (binary: string, version: string) {
  const ran = yield* Lab.hostRun(binary, ["--version"]);
  assert.strictEqual(ran.output.trim(), `alloco v${version}`);
  const fs = yield* FileSystem.FileSystem;
  const beside = yield* fs.readDirectory(binary.slice(0, binary.lastIndexOf("/")));
  assert.deepStrictEqual(beside, ["alloco"]);
});

/** The output of every node that writes under `logDir`, kept after its container is removed. */
export const collected = Effect.fn("collected")(function* (logDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const texts = new Map<string, string>();
  const read = Effect.gen(function* () {
    for (const file of yield* fs.readDirectory(logDir)) {
      const text = yield* fs.readFileString(`${logDir}/${file}`);
      if (text.length > (texts.get(file)?.length ?? 0)) texts.set(file, text);
    }
  }).pipe(Effect.ignore);
  yield* Effect.forkScoped(Lab.watch(read, "50 millis"));
  return { texts: Effect.as(read, texts) };
});
