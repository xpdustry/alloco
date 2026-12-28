import type { Events, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import type { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import type { Host } from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import type { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
// A fake node's passwords guard nothing, and its tests sign in often.
import { CHEAP_PASSWORD_HASH } from "@alloco/server/access/TestAccess.ts";
import * as Assembly from "@alloco/server/app/Assembly.ts";
import * as FakeBuildKit from "@alloco/server/builds/FakeBuildKit.ts";
import * as FakeCloudflareDns from "@alloco/server/domains/FakeCloudflareDns.ts";
import { fetchVolume } from "@alloco/server/storage/VolumeRows.ts";
import * as KeyRing from "@alloco/server/store/KeyRing.ts";
import * as ReadDb from "@alloco/server/store/ReadDb.ts";
import * as Secrets from "@alloco/server/store/Secrets.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import type { Discord } from "@alloco/server/system/discord/DiscordWebhook.ts";
import * as FakeDiscord from "@alloco/server/system/discord/FakeDiscord.ts";
import * as UnitProbes from "@alloco/server/units/UnitProbes.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export const MiB = 1024 * 1024;
export const MINUTE = 60;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const fakeWorldArchive = (content: string) =>
  archive(entry({ name: "./", type: "directory" }), entry({ name: "./level.dat", content }));

export interface SeedFile {
  readonly path: string;
  readonly ago: number;
  readonly content?: string;
  readonly size?: number;
}

/** Populates a fake-host volume directory with files/directories backdated by `ago` seconds. */
export const seedVolumeFiles = Effect.fn("FakeNodeCore.seedVolumeFiles")(function* (
  volume: Ids.VolumeId,
  files: ReadonlyArray<SeedFile>,
) {
  const host = yield* FakeHost.FakeHostControl;
  const record = yield* (yield* ReadDb.ReadDb).read(fetchVolume(volume));
  if (record.allocation === null) return;
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const owner = { uid: hostUid(1000), gid: hostGid(1000) };
  for (const file of files) {
    const path = `${record.allocation.directory}/${file.path}`;
    if (file.content === undefined && file.size === undefined) {
      yield* host.addDirectory(path);
    } else {
      const bytes =
        file.content === undefined
          ? new Uint8Array(file.size ?? 0)
          : new TextEncoder().encode(file.content);
      yield* host.addFile(path, bytes, owner);
    }
    yield* host.setModifiedAt(path, now - file.ago);
  }
});

/** Writes a fake backup archive to `/out/archive.tar.zst` when a backup worker runs. */
export const writeBackupArchive = Effect.fn("FakeNodeCore.writeBackupArchive")(function* (
  fs: FileSystem.FileSystem,
  resolved: Resolved,
  bytes: Uint8Array,
  padToBytes?: number,
) {
  if (resolved.process.cmd?.[0] !== "backup") return false;
  const out = Arr.findFirst(resolved.mounts, (mount) => mount.target === "/out");
  if (Option.isNone(out)) return false;
  yield* fs.makeDirectory(out.value.source, { recursive: true });
  const target = `${out.value.source}/archive.tar.zst`;
  yield* fs.writeFile(target, bytes);
  if (padToBytes !== undefined) yield* fs.truncate(target, padToBytes);
  return true;
});

/** SQLite + KeyRing + Secrets + EventBus layer for both FakeNode and TestNode. */
export const storeOf = (
  directory: string,
  onEvents?: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>,
) => {
  const ring = EventBus.layer();
  const busLayer =
    onEvents === undefined
      ? ring
      : Layer.effect(
          EventBus.EventBus,
          Effect.map(EventBus.EventBus, (bus) =>
            EventBus.EventBus.of({
              ...bus,
              publish: (events) => bus.publish(events).pipe(Effect.andThen(onEvents(events))),
            }),
          ),
        ).pipe(Layer.provide(ring));
  return Secrets.layer.pipe(
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory, busLayer)),
    Layer.provideMerge(ring),
  );
};

export const defaultDiscord = FakeDiscord.client.pipe(Layer.provide(FakeDiscord.layer));

/** Builds the Alloco domain layer with standard fake dependencies filled in. */
export const domainOf = <EA, EE, ER, HA, HE, HR, GA, GE, GR, SE, SR, RE, RR, WE, WR>(
  config: Omit<Assembly.NodeOptions, "passwordHash">,
  deps: {
    readonly engine: Layer.Layer<EA | Engine | WorkerRunner, EE, ER>;
    readonly host: Layer.Layer<HA | Host, HE, HR>;
    readonly gateway: Layer.Layer<GA, GE, GR>;
    readonly selfContainers: Layer.Layer<SelfContainers, SE, SR>;
    readonly releases: Layer.Layer<HttpClient.HttpClient, RE, RR>;
    readonly discord: Layer.Layer<Discord, WE, WR>;
  },
) =>
  Assembly.buildDomain(
    { ...config, passwordHash: CHEAP_PASSWORD_HASH },
    {
      host: deps.host,
      engine: deps.engine,
      gateway: deps.gateway,
      httpClient: Client.layer,
      cloudflareDns: FakeCloudflareDns.layer(),
      buildKit: FakeBuildKit.layer,
      selfContainers: deps.selfContainers,
      releases: deps.releases,
      discord: deps.discord,
      probe: UnitProbes.accepting,
    },
  );
