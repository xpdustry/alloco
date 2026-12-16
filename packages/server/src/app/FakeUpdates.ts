/**
 * One-click updates on the fake node (`pnpm serve:fake`): a release feed answering a release one
 * patch ahead, the node's own Docker holding the running node container, and an updater container
 * that records `running`, then `done` (or a restart `rolled_back`) a few seconds later, so the panel's Updates card can be
 * driven end to end without Docker or the network.
 */
import { VERSION } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as FakeSelfContainers from "#engine/FakeSelfContainers.ts";
import { ContainerId } from "#engine/Objects.ts";
import { ImageId, SelfContainers } from "#engine/SelfContainers.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import type * as Manifest from "#system/Manifest.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import { UPDATER_LABEL, UPDATER_NAME } from "#system/SelfUpdate.ts";
import * as TestSystem from "#system/TestSystem.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

const NODE_NAME = "alloco";
const NODE_ID = "fake-node";
const RUNNING_IMAGE = ImageId.make(`sha256:${"1".repeat(64)}`);
const RELEASE_IMAGE = ImageId.make(`sha256:${"2".repeat(64)}`);
const RELEASE_DIGEST = `sha256:${"3".repeat(64)}`;

/** A restart onto a gateway with less memory than this rolls back, as Caddy would not start. */
const FAILING_BELOW_MIB = 256;

/** The running version's next patch, so the fake release is always newer. */
const nextPatch = (version: string) => {
  const [major = "0", minor = "0", patch = "0"] = version.split(/[.+-]/u);
  return `${major}.${minor}.${Number(patch) + 1}`;
};

const RELEASE: Manifest.Manifest = {
  version: nextPatch(VERSION),
  images: {
    alloco: `ghcr.io/xpdustry/alloco@${RELEASE_DIGEST}`,
    gateway: null,
    builder: null,
  },
};

/** `launch.json` as `install.sh` writes it, for the fake node's data directory. */
const LAUNCH: UpdateRecord.LaunchSettings = {
  name: NODE_NAME,
  env: { ALLOCO_DATA_DIR: "/data", ALLOCO_DOCKER_SOCKET: "/host/docker-sock/docker.sock" },
  binds: ["/srv/alloco/data:/data", "/var/run:/host/docker-sock:ro"],
  networkMode: "host",
  usernsMode: "host",
};

const encodeLaunch = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);

/** The release feed: every request answers `RELEASE`. */
export const releases = TestSystem.releaseFeed(RELEASE);

const recordOf = (
  updateId: string,
  stage: UpdateRecord.Stage,
  at: number,
  restart: boolean,
): UpdateRecord.UpdateRecord => ({
  updateId,
  ...(restart ? { kind: "restart" as const } : {}),
  stage,
  from: {
    containerId: ContainerId.make(NODE_ID),
    name: NODE_NAME,
    image: "ghcr.io/xpdustry/alloco:fake",
    imageId: RUNNING_IMAGE,
    digest: null,
  },
  to: { image: RELEASE.images.alloco, version: RELEASE.version, digest: RELEASE_DIGEST },
  imageId: RELEASE_IMAGE,
  settingsFile: "/data/launch.json",
  backup: null,
  failure: null,
  startedAt: at,
  updatedAt: at,
});

/**
 * The node's own Docker, with the node container running and the release's image in the registry.
 * Starting the updater records the update or restart `running`, then `done` once `settle` passes.
 * The node itself never restarts: it keeps reporting `VERSION`, and a restart takes on the saved
 * settings in place, or rolls back when the gateway's memory is under `FAILING_BELOW_MIB`.
 */
export const selfContainers = (dataDir: string, settle: Duration.Duration) =>
  Layer.effect(
    SelfContainers,
    Effect.gen(function* () {
      const control = yield* FakeSelfContainers.FakeSelfContainersControl;
      const containers = yield* SelfContainers;
      const host = yield* Host;
      const hostControl = yield* FakeHost.FakeHostControl;
      const scope = yield* Scope.Scope;
      const settings = yield* NodeSettings.NodeSettings;
      const launch = yield* Effect.orDie(encodeLaunch(LAUNCH));
      yield* hostControl.addDirectory(dataDir);
      yield* hostControl.addFile(`${dataDir}/launch.json`, new TextEncoder().encode(launch));
      control.seed({
        id: NODE_ID,
        name: NODE_NAME,
        image: "ghcr.io/xpdustry/alloco:fake",
        imageId: RUNNING_IMAGE,
        running: true,
        restartPolicy: "always",
        labels: {},
        env: {},
      });
      // The image the node runs, which a restart recreates it with.
      control.addImage("ghcr.io/xpdustry/alloco:fake", { id: RUNNING_IMAGE, repoDigests: [] });
      control.addRemote(RELEASE.images.alloco, {
        id: RELEASE_IMAGE,
        repoDigests: [RELEASE.images.alloco],
        labels: { "org.opencontainers.image.version": RELEASE.version },
      });
      const write = (record: UpdateRecord.UpdateRecord) =>
        UpdateRecord.write(dataDir, record).pipe(Effect.provideService(Host, host), Effect.orDie);
      control.onStart((container) => {
        const updateId = container.labels[UPDATER_LABEL];
        if (container.name !== UPDATER_NAME || updateId === undefined) return Effect.void;
        const restart = container.cmd?.includes("--restart") === true;
        return Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;
          yield* write(recordOf(updateId, "running", at, restart));
          yield* Effect.gen(function* () {
            yield* Effect.sleep(settle);
            const done = yield* Clock.currentTimeMillis;
            const saved = yield* settings.current;
            // A gateway under Caddy's own needs never comes up: the restart rolls back.
            const fails = restart && saved.gatewayMemoryMib < FAILING_BELOW_MIB;
            if (fails) {
              yield* write({
                ...recordOf(updateId, "rolled_back", at, restart),
                failure: `check: The restarted node failed to start: its gateway never ran with ${saved.gatewayMemoryMib} MiB. Read its log: docker logs alloco-failed`,
                updatedAt: done,
              });
            } else {
              if (restart) yield* settings.restartInPlace;
              yield* write({ ...recordOf(updateId, "done", at, restart), updatedAt: done });
            }
            yield* containers.stop(container.id, { timeoutSeconds: 0 }).pipe(Effect.ignore);
          }).pipe(Effect.forkIn(scope));
        });
      });
      return containers;
    }),
  ).pipe(Layer.provide(FakeSelfContainers.layer));
