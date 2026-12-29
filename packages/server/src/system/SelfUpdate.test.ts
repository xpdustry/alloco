import { VERSION } from "@alloco/contract";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";

import { Authenticator } from "#access/Authenticator.ts";
import { People } from "#access/People.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { NodeIdentity } from "#domains/NodeIdentity.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as Launch from "./Launch.ts";
import * as Releases from "./Releases.ts";
import { MANIFEST_FILE, SelfUpdate, UPDATER_LABEL, UPDATER_NAME } from "./SelfUpdate.ts";
import * as TestSystem from "./TestSystem.ts";
import * as TestUpdateRecord from "./TestUpdateRecord.ts";
import { VERSION_LABEL } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const { RELEASE } = TestSystem;
const RELEASE_ID = ImageId.make(`sha256:${"d".repeat(64)}`);
const NODE_ID = "node-1";
const OLD_IMAGE = "ghcr.io/xpdustry/alloco:old";
const OLD_ID = ImageId.make(`sha256:${"c".repeat(64)}`);
const DATA = "/srv/alloco/data";

/** `launch.json` as `install.sh` writes it for `--root /srv/alloco`. */
const LAUNCH: Launch.Settings = {
  name: "alloco",
  env: {
    ALLOCO_DATA_DIR: DATA,
    ALLOCO_PORT: "4180",
    ALLOCO_CONTAINERD_SOCKET: "/run/containerd/containerd.sock",
  },
  mounts: [
    { source: DATA, target: DATA, readOnly: false },
    { source: "/run", target: "/run", readOnly: false },
    { source: "/etc/hosts", target: "/etc/hosts", readOnly: true },
  ],
  logDir: "/srv/alloco/logs/node",
};
/** The updater also replaces the host's `alloco`. */
const UPDATER_MOUNTS = [
  ...LAUNCH.mounts,
  { source: "/srv/alloco/bin", target: "/srv/alloco/bin", readOnly: false },
];

interface Setup {
  /** `launch.json`'s text; `null` leaves it out, as on a node `install.sh` did not make. */
  readonly launch?: string | null;
  readonly releases?: Layer.Layer<HttpClient.HttpClient>;
  readonly manifestUrl?: string;
}

/** A bootstrapped node whose data directory, own containers and release feed `setup` describes. */
const updating = <A, E, R>(
  test: (world: TestLifecycle.World) => Effect.Effect<A, E, R>,
  setup: Setup = {},
) =>
  TestLifecycle.world((world) =>
    Effect.gen(function* () {
      const host = yield* FakeHostControl;
      yield* host.addDirectory(DATA);
      const launch = setup.launch === undefined ? yield* Launch.encode(LAUNCH) : setup.launch;
      if (launch !== null) {
        yield* host.addFile(`${DATA}/launch.json`, new TextEncoder().encode(launch));
      }
      return yield* Effect.gen(function* () {
        const containers = yield* FakeSelfContainersControl;
        containers.seed({
          id: NODE_ID,
          name: "alloco",
          image: OLD_IMAGE,
          imageId: OLD_ID,
          running: true,
          restartPolicy: "always",
          labels: {},
          env: {},
        });
        containers.addImage(OLD_IMAGE, { id: OLD_ID, repoDigests: [] });
        containers.addRemote(RELEASE.images.alloco, {
          id: RELEASE_ID,
          repoDigests: [RELEASE.images.alloco],
          labels: { [VERSION_LABEL]: RELEASE.version },
        });
        return yield* test(world);
      }).pipe(
        Effect.provide(
          TestSystem.layer({
            update: {
              dataDir: DATA,
              ...(setup.manifestUrl === undefined ? {} : { manifestUrl: setup.manifestUrl }),
            },
            ...(setup.releases === undefined ? {} : { releases: setup.releases }),
          }),
        ),
      );
    }),
  );

/** `call` fails with a conflict coded `code`, or with the error tagged `code`. */
const refusedAs = <A, E extends { readonly _tag: string }, R>(
  call: Effect.Effect<A, E, R>,
  code: string,
) =>
  Effect.map(Effect.flip(call), (error) =>
    assert.strictEqual(
      "code" in error && typeof error.code === "string" ? error.code : error._tag,
      code,
    ),
  );

/** `call` fails and says `said`. */
const refusedSaying = <A, E extends { readonly message: string }, R>(
  call: Effect.Effect<A, E, R>,
  said: string,
) => Effect.map(Effect.flip(call), ({ message }) => assert.include(message, said));

const OWN = { [UPDATER_LABEL]: "u0" };

/** The updater as a container, that is alloco's own unless `labels` say otherwise. */
const sibling = (running: boolean, labels: Readonly<Record<string, string>> = OWN) => ({
  id: "sibling",
  name: UPDATER_NAME,
  image: OLD_IMAGE,
  running,
  restartPolicy: "no" as const,
  labels,
  env: {},
});

const record = (stage: UpdateRecord.Stage, updateId = "u0") =>
  TestUpdateRecord.put(DATA, stage, {
    updateId,
    version: RELEASE.version,
    failure: stage === "rolled_back" ? "9999.1.0 failed to start: it never answered" : null,
    updatedAt: 2,
  });

describe("Releases", () => {
  it("offers newer releases and rebuilds of the running one, never an older one", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const isUpToDate = (version: string, running: string, built: string | undefined = digest) =>
      Releases.isUpToDate(
        { manifest: { version, images: { alloco: `x@${digest}` } }, digest },
        { version: running, digest: built },
      );
    for (const [offered, running] of [
      ["2026.1.10", "2026.1.9"],
      ["2026.10.0", "2026.9.9"],
      ["2027.1.0", "2026.12.8"],
      ["2026.1.0", "2026.1.0-dev"],
    ] as const) {
      assert.isFalse(isUpToDate(offered, running), offered);
      assert.isTrue(isUpToDate(running, offered), running);
    }
    assert.isTrue(isUpToDate("2026.1.0", "2026.1.0"));
    assert.isFalse(isUpToDate("2026.1.0", "2026.1.0", "sha256:rebuilt"));
  });
});

layer(TestStore.platform, { buildPerTest: true })("SelfUpdate", (it) => {
  it.effect("says why a node install.sh did not make can neither update nor restart itself", () =>
    updating(
      ({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const status = yield* updates.status(admin);
          assert.deepInclude(status, { version: VERSION, supported: false, record: null });
          assert.include(status.unsupportedReason, "launch.json");
          const support = yield* updates.restartable;
          assert.strictEqual(support.unsupportedReason, status.unsupportedReason);
          // Checking still says what is out there.
          const checked = yield* updates.check(admin);
          assert.strictEqual(checked.available?.version, RELEASE.version);
          const offered = yield* updates.availableVersion;
          assert.isNull(offered);
          yield* refusedAs(updates.start(admin), "update_unsupported");
          yield* refusedAs(updates.restart(admin), "update_unsupported");
          const containers = yield* FakeSelfContainersControl;
          assert.isEmpty(containers.calls());
        }),
      { launch: null },
    ),
  );

  it.effect("offers a newer release, remembers it, and says how the last update ended", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        yield* record("rolled_back");
        yield* updates.check(admin);
        const status = yield* updates.status(admin);
        assert.deepInclude(status, { supported: true, inProgress: false, needsRecovery: false });
        assert.deepInclude(status.available, {
          version: RELEASE.version,
          allocoImage: RELEASE.images.alloco,
          gatewayImage: RELEASE.images.gateway,
          builderImage: RELEASE.images.builder,
          upToDate: false,
        });
        assert.deepInclude(status.record, {
          stage: "rolled_back",
          failure: "9999.1.0 failed to start: it never answered",
        });
        const offered = yield* updates.availableVersion;
        assert.strictEqual(offered, RELEASE.version);
      }),
    ),
  );

  it.effect("does not start the release that the node already runs", () =>
    updating(
      ({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const { available } = yield* updates.check(admin);
          assert.isTrue(available?.upToDate);
          yield* refusedAs(updates.start(admin), "update_unavailable");
        }),
      { releases: TestSystem.releaseFeed({ ...RELEASE, version: VERSION }) },
    ),
  );

  const { alloco } = RELEASE.images;
  const release = (images: object | undefined, version = "2026.1.0") => ({
    releases: TestSystem.releaseFeed({ version, images }),
  });
  const redirected = (to: string) => ({
    releases: Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.includes("/latest/")
              ? new Response(null, { status: 302, headers: { location: to } })
              : Response.json(RELEASE),
          ),
        ),
      ),
    ),
  });
  it.effect.each<readonly [string, Setup, string]>([
    ["an unpinned image", release({ alloco: "ghcr.io/xpdustry/alloco:1" }), "alloco image"],
    ["a digest too short", release({ alloco: "x@sha256:abc" }), "not pinned"],
    ["an unpinned gateway", release({ alloco, gateway: "caddy:2" }), "gateway image"],
    ["an odd version", release({ alloco }, "9.0.0; rm -rf /"), "not a CalVer release"],
    ["a development build", release({ alloco }, "2026.1.0-dev"), "not a CalVer release"],
    ["no images", release(undefined), "manifest"],
    ["an error status", { releases: TestSystem.feed("{}", { status: 404 }) }, "404"],
    ["too long an answer", { releases: TestSystem.feed(" ".repeat(65 * 1024)) }, "64 KiB"],
    ["a feed over plain HTTP", { manifestUrl: "http://169.254.169.254/m.json" }, "HTTPS"],
    ["a feed at a file URL", { manifestUrl: "file:///etc/passwd" }, "HTTPS"],
    ["a URL with a password", { manifestUrl: "https://a:b@example.com/m.json" }, "credentials"],
    ["a redirect down to HTTP", redirected("http://objects.example.com/m.json"), "HTTPS"],
  ])("refuses a release feed with %s", ([, setup, said]) =>
    updating(
      ({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          yield* refusedSaying(updates.check(admin), said);
          const status = yield* updates.status(admin);
          assert.isNull(status.available);
        }),
      setup,
    ),
  );

  it.effect("follows the feed's HTTPS redirects", () =>
    updating(
      ({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const { available } = yield* updates.check(admin);
          assert.strictEqual(available?.version, RELEASE.version);
        }),
      redirected("https://objects.example.com/m.json"),
    ),
  );

  it.effect.each(["update", "restart"] as const)(
    "starts the updater of an %s beside the node, from the node's own image",
    (kind) =>
      updating(({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const containers = yield* FakeSelfContainersControl;
          const host = yield* FakeHostControl;
          // One that an earlier update left, which goes.
          containers.seed(sibling(false));
          yield* updates.check(admin);
          const isUpdate = kind === "update";
          const id = isUpdate
            ? (yield* updates.start(admin)).updateId
            : (yield* updates.restart(admin)).restartId;
          const manifest = `${DATA}/${MANIFEST_FILE}`;
          const { name } = LAUNCH;
          assert.deepInclude(containers.byName(UPDATER_NAME), {
            image: OLD_ID,
            running: true,
            restartPolicy: "no",
            env: { ALLOCO_CONTAINERD_SOCKET: "/run/containerd/containerd.sock" },
            mounts: UPDATER_MOUNTS,
            labels: { [UPDATER_LABEL]: id },
            cmd: [
              "alloco",
              ...(isUpdate
                ? ["update", "node", "--manifest", manifest, "--container"]
                : ["node", "restart"]),
              name,
              "--data-dir",
              DATA,
              "--update-id",
              id,
            ],
          });
          // The release is here before the node stops. The node itself is left to the updater.
          const pulled = containers.calls().includes(`pull:${RELEASE.images.alloco}`);
          assert.strictEqual(pulled, isUpdate);
          assert.isTrue(containers.byName(name)?.running);
          const written = yield* host.entry(manifest);
          assert.strictEqual(
            written?.type === "file" && Number(written.mode) & 0o777,
            isUpdate && 0o600,
          );
          const history =
            yield* TestAccess.select`SELECT verb FROM history_entry WHERE verb LIKE 'system.%'`;
          assert.deepStrictEqual(history, [[`system.${kind}.started`]]);
          const status = yield* updates.status(admin);
          assert.isTrue(status.inProgress);
          // What the updater records as it goes is not an update that broke off.
          yield* record("running");
          const during = yield* updates.status(admin);
          assert.deepInclude(during, { inProgress: true, needsRecovery: false });
          yield* refusedAs(updates.start(admin), "update_in_progress");
          yield* refusedAs(updates.restart(admin), "update_in_progress");
        }),
      ),
  );

  it.effect(
    "starts no updater beside a stopped or busy node, nor one that History does not tell of",
    () =>
      updating(({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const containers = yield* FakeSelfContainersControl;
          yield* (yield* FailpointsControl).arm("beforeCommit");
          const failed = yield* Effect.exit(updates.restart(admin));
          assert.isTrue(Exit.isFailure(failed));
          assert.isUndefined(containers.byName(UPDATER_NAME));
          const operation = yield* TestLifecycle.stuckOnNode(admin);
          const busy = yield* Effect.flip(updates.restart(admin));
          assert.deepInclude(busy, { _tag: "OperationBusy", operations: [operation] });
          yield* (yield* OperationRunner).recover(admin, operation, "abandon");
          const node = containers.byName("alloco");
          if (node === undefined) return assert.fail("the node is there");
          containers.seed({ ...node, running: false });
          yield* refusedAs(updates.restart(admin), "update_unsupported");
          assert.isUndefined(containers.byName(UPDATER_NAME));
        }),
      ),
  );

  it.effect("says where to look when containerd's answer to starting the updater is lost", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        containers.onStart(() => EngineOffline.make({ operation: "start", cause: "lost" }));
        yield* refusedSaying(updates.restart(admin), "Run `alloco update status` on the host");
        // It runs all the same: nothing else starts, and nothing is removed.
        yield* refusedAs(updates.restart(admin), "update_in_progress");
        assert.isTrue(containers.byName(UPDATER_NAME)?.running);
      }),
    ),
  );

  it.effect("starts nothing before a check, for another image, or while an update settles", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        yield* refusedAs(updates.start(admin), "update_unavailable");
        yield* updates.check(admin);
        const allocoImage = `ghcr.io/xpdustry/alloco@sha256:${"9".repeat(64)}`;
        yield* refusedAs(updates.start(admin, { allocoImage }), "update_unavailable");
        for (const stage of ["running", "rolling_back"] as const) {
          yield* record(stage);
          const status = yield* updates.status(admin);
          assert.isTrue(status.needsRecovery);
          assert.strictEqual(status.hostCommands?.resume, "/srv/alloco/bin/alloco update resume");
          yield* refusedAs(updates.start(admin), "update_in_progress");
          yield* refusedAs(updates.restart(admin), "update_in_progress");
        }
        yield* record("rolled_back");
        containers.seed(sibling(false, {}));
        yield* refusedAs(updates.start(admin), "name_taken");
        assert.strictEqual(containers.byName(UPDATER_NAME)?.id, "sibling");
      }),
    ),
  );

  it.effect.each([
    ["another version", { labels: { [VERSION_LABEL]: "998.0.0" } }, "is alloco 998.0.0"],
    ["another digest", { repoDigests: ["x@sha256:else"], id: OLD_ID }, "is not sha256:"],
  ] as const)("refuses a release whose image is %s", ([, image, said]) =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        containers.addRemote(RELEASE.images.alloco, {
          id: RELEASE_ID,
          repoDigests: [RELEASE.images.alloco],
          labels: { [VERSION_LABEL]: RELEASE.version },
          ...image,
        });
        yield* updates.check(admin);
        yield* refusedSaying(updates.start(admin), said);
        assert.isUndefined(containers.byName(UPDATER_NAME));
      }),
    ),
  );

  it.effect("refuses a person or token without node rights", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const users = yield* People;
        const authenticator = yield* Authenticator;
        yield* updates.check(admin);
        yield* users.create(admin, { username: "eve", password: TestAccess.PASSWORD });
        const { principal: eve } = yield* authenticator.login("eve", TestAccess.PASSWORD);
        const token = yield* TestAccess.agent(admin, []);
        const identity = yield* NodeIdentity;
        for (const caller of [eve, token]) {
          const visible = yield* identity.read(caller, updates.availableVersion);
          assert.isNull(visible.value.availableVersion);
          yield* refusedAs(updates.status(caller), "Forbidden");
          yield* refusedAs(updates.check(caller), "Forbidden");
          yield* refusedAs(updates.start(caller), "Forbidden");
          yield* refusedAs(updates.restart(caller), "Forbidden");
        }
        const containers = yield* FakeSelfContainersControl;
        assert.isUndefined(containers.byName(UPDATER_NAME));
      }),
    ),
  );
});
