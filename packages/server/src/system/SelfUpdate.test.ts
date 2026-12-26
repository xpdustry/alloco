import { VERSION } from "@alloco/contract";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { Authenticator } from "#access/Authenticator.ts";
import { Users } from "#access/PeopleService.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as Releases from "./Releases.ts";
import { compareVersions } from "./ReleaseVersion.ts";
import { MANIFEST_FILE, SelfUpdate, UPDATER_LABEL, UPDATER_NAME } from "./SelfUpdate.ts";
import * as TestSystem from "./TestSystem.ts";
import * as TestUpdateRecord from "./TestUpdateRecord.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const { RELEASE } = TestSystem;
const RELEASE_ID = ImageId.make(`sha256:${"d".repeat(64)}`);
const NODE_ID = "node-1";
const OLD_IMAGE = "ghcr.io/xpdustry/alloco:old";
const OLD_ID = ImageId.make(`sha256:${"c".repeat(64)}`);
const OWN_LABELS = { "org.opencontainers.image.version": VERSION };
const DATA = "/srv/alloco/data";

/** `launch.json` as `install.sh` writes it for `--root /srv/alloco`. */
const LAUNCH: UpdateRecord.LaunchSettings = {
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

const encodeLaunch = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);
const decodeManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

interface Setup {
  /** `launch.json`'s text; `null` leaves it out, as on a node `install.sh` did not make. */
  readonly launch?: string | null;
  readonly releases?: Layer.Layer<HttpClient.HttpClient>;
  readonly manifestUrl?: string;
  readonly imageDigest?: string;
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
      const launch = setup.launch === undefined ? yield* encodeLaunch(LAUNCH) : setup.launch;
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
        containers.addImage(OLD_IMAGE, { id: OLD_ID, repoDigests: [], labels: OWN_LABELS });
        containers.addRemote(RELEASE.images.alloco, {
          id: RELEASE_ID,
          repoDigests: [RELEASE.images.alloco],
          labels: { "org.opencontainers.image.version": RELEASE.version },
        });
        return yield* test(world);
      }).pipe(
        Effect.provide(
          TestSystem.layer({
            update: {
              dataDir: DATA,
              ...(setup.manifestUrl === undefined ? {} : { manifestUrl: setup.manifestUrl }),
              ...(setup.imageDigest === undefined ? {} : { imageDigest: setup.imageDigest }),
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

const detailOf = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(call), (error) =>
    "detail" in error && typeof error.detail === "string" ? error.detail : error._tag,
  );

const release = TestSystem.releaseFeed;

const RECORD = (stage: UpdateRecord.Stage): UpdateRecord.UpdateRecord => ({
  updateId: "u0",
  stage,
  from: {
    containerId: ContainerId.make(NODE_ID),
    name: "alloco",
    image: "ghcr.io/xpdustry/alloco:old",
    imageId: ImageId.make(`sha256:${"0".repeat(64)}`),
    digest: null,
  },
  to: {
    image: RELEASE.images.alloco,
    version: RELEASE.version,
    digest: `sha256:${"a".repeat(64)}`,
  },
  imageId: RELEASE_ID,
  settingsFile: "/data/launch.json",
  backup: null,
  failure: stage === "rolled_back" ? "9999.1.0 failed to start: it never answered" : null,
  startedAt: 1,
  updatedAt: 2,
});

describe("Releases", () => {
  it("orders CalVer builds numerically and promotes a development build to its release", () => {
    const cases: ReadonlyArray<readonly [string, string, number | undefined]> = [
      ["2026.1.0", "2026.1.0", 0],
      ["2026.1.10", "2026.1.9", 1],
      ["2026.10.0", "2026.9.9", 1],
      ["2026.12.8", "2027.1.0", -1],
      ["2026.1.0-dev", "2026.1.0", -1],
      ["2026.1.1-dev", "2026.1.0", 1],
      ["1.2.3", "2026.1.0", undefined],
    ];
    for (const [left, right, sign] of cases) {
      const order = compareVersions(left, right);
      assert.strictEqual(
        order === undefined ? undefined : Math.sign(order),
        sign,
        `${left} ? ${right}`,
      );
    }
  });

  it("offers newer releases and rebuilds of the running one, never an older one", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const of = (version: string) => ({
      manifest: { version, images: { alloco: `x@${digest}` } },
      digest,
    });
    assert.isFalse(Releases.isUpToDate(of("2026.1.1"), { version: "2026.1.0", digest }));
    assert.isTrue(Releases.isUpToDate(of("2025.12.0"), { version: "2026.1.0", digest }));
    assert.isTrue(Releases.isUpToDate(of("2026.1.0"), { version: "2026.1.0", digest }));
    assert.isTrue(Releases.isUpToDate(of("2026.1.0"), { version: "2026.1.0", digest: undefined }));
    assert.isFalse(
      Releases.isUpToDate(of("2026.1.0"), {
        version: "2026.1.0",
        digest: `sha256:${"b".repeat(64)}`,
      }),
    );
    assert.isFalse(Releases.isUpToDate(of("nightly-2"), { version: "nightly-1", digest }));
  });

  it("reaches only HTTPS, or plain HTTP on loopback, without credentials", () => {
    const problem = (url: string) => Releases.urlProblem(new URL(url));
    assert.isUndefined(
      problem("https://github.com/xpdustry/alloco/releases/latest/download/m.json"),
    );
    assert.isUndefined(problem("http://127.0.0.1:8080/manifest.json"));
    assert.isUndefined(problem("http://localhost/manifest.json"));
    assert.isDefined(problem("http://github.com/manifest.json"));
    assert.isDefined(problem("http://169.254.169.254/latest/meta-data"));
    assert.isDefined(problem("file:///etc/passwd"));
    assert.isDefined(problem("https://user:secret@example.com/manifest.json"));
  });
});

layer(TestStore.platform, { buildPerTest: true })("SelfUpdate", (it) => {
  it.effect("says why a node install.sh did not make cannot update itself", () =>
    updating(
      ({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const status = yield* updates.status(admin);
          assert.strictEqual(status.version, VERSION);
          assert.isFalse(status.supported);
          assert.include(status.unsupportedReason ?? "", "launch.json");
          assert.isNull(status.record);
          assert.isNull(status.available);
          assert.isFalse(status.inProgress);
          // Checking still says what is out there; starting refuses before touching the engine.
          const checked = yield* updates.check(admin);
          assert.strictEqual(checked.available?.version, RELEASE.version);
          yield* refusedAs(updates.start(admin), "update_unsupported");
          const containers = yield* FakeSelfContainersControl;
          assert.deepStrictEqual(containers.calls(), []);
        }),
      { launch: null },
    ),
  );

  it.effect(
    "reports the last update, flagging an unsettled one without a live updater for recovery",
    () =>
      updating(({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          yield* TestUpdateRecord.write(DATA, RECORD("rolled_back"));
          const rolledBack = yield* updates.status(admin);
          assert.isTrue(rolledBack.supported);
          assert.deepStrictEqual(
            rolledBack.record && {
              ...rolledBack.record,
              updatedAt: rolledBack.record.updatedAt.epochMilliseconds,
            },
            {
              updateId: "u0",
              kind: "update",
              stage: "rolled_back",
              targetVersion: RELEASE.version,
              failure: "9999.1.0 failed to start: it never answered",
              updatedAt: 2,
            },
          );
          assert.isFalse(rolledBack.inProgress);
          assert.isFalse(rolledBack.needsRecovery);
          yield* TestUpdateRecord.write(DATA, RECORD("running"));
          const interrupted = yield* updates.status(admin);
          assert.isFalse(interrupted.inProgress);
          assert.isTrue(interrupted.needsRecovery);
          assert.deepStrictEqual(interrupted.hostCommands, {
            resume: "/srv/alloco/bin/alloco update resume",
            updaterLog: "/srv/alloco/bin/alloco node logs alloco-updater",
          });
        }),
      ),
  );

  it.effect("checks the release feed and offers a newer release", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const status = yield* updates.check(admin);
        assert.isTrue(status.supported, status.unsupportedReason ?? "");
        assert.isNull(status.unsupportedReason);
        assert.deepInclude(status.available, {
          version: RELEASE.version,
          allocoImage: RELEASE.images.alloco,
          gatewayImage: RELEASE.images.gateway,
          builderImage: RELEASE.images.builder,
          upToDate: false,
        });
        // The node remembers it until it restarts.
        const remembered = yield* updates.status(admin);
        assert.strictEqual(remembered.available?.version, RELEASE.version);
      }),
    ),
  );

  it.effect("calls the running release up to date, and refuses to start it", () =>
    updating(
      ({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const status = yield* updates.check(admin);
          assert.isTrue(status.available?.upToDate);
          yield* refusedAs(updates.start(admin), "update_unavailable");
        }),
      { releases: release({ ...RELEASE, version: VERSION }) },
    ),
  );

  describe("refuses a release feed answer that is not a pinned release", () => {
    const pinned = `ghcr.io/xpdustry/alloco@sha256:${"a".repeat(64)}`;
    const refusals: ReadonlyArray<readonly [string, Setup, string]> = [
      [
        "an unpinned alloco image",
        {
          releases: release({
            version: "2026.1.0",
            images: { alloco: "ghcr.io/xpdustry/alloco:2026.1.0" },
          }),
        },
        "alloco image",
      ],
      [
        "a digest too short",
        {
          releases: release({
            version: "2026.1.0",
            images: { alloco: "ghcr.io/xpdustry/alloco@sha256:abc" },
          }),
        },
        "not pinned",
      ],
      [
        "an unpinned gateway image",
        {
          releases: release({
            version: "2026.1.0",
            images: { alloco: pinned, gateway: "caddy:2" },
          }),
        },
        "gateway image",
      ],
      [
        "an unpinned builder image",
        {
          releases: release({
            version: "2026.1.0",
            images: { alloco: pinned, builder: "moby/buildkit:latest" },
          }),
        },
        "builder image",
      ],
      [
        "an odd version",
        { releases: release({ version: "9.0.0; rm -rf /", images: { alloco: pinned } }) },
        "not a CalVer release",
      ],
      [
        "a development build",
        { releases: release({ version: "2026.1.0-dev", images: { alloco: pinned } }) },
        "not a CalVer release",
      ],
      ["no images", { releases: release({ version: "2026.1.0" }) }, "manifest"],
      ["not JSON", { releases: TestSystem.feed("<html>rate limited</html>") }, "manifest"],
      ["an error status", { releases: TestSystem.feed("{}", { status: 404 }) }, "404"],
      [
        "an answer over 64 KiB",
        { releases: TestSystem.feed(`${" ".repeat(65 * 1024)}{}`) },
        "64 KiB",
      ],
      [
        "a feed over plain HTTP",
        { manifestUrl: "http://releases.example.com/manifest.json" },
        "HTTPS",
      ],
      ["a feed at a file URL", { manifestUrl: "file:///etc/passwd" }, "HTTPS"],
    ];
    it.effect.each(refusals)("%s", ([, setup, said]) =>
      updating(
        ({ admin }) =>
          Effect.gen(function* () {
            const updates = yield* SelfUpdate;
            const error = yield* Effect.flip(updates.check(admin));
            assert.strictEqual(error._tag, "UpdaterUnavailable");
            assert.include("detail" in error ? error.detail : "", said);
            const status = yield* updates.status(admin);
            assert.isNull(status.available);
          }),
        setup,
      ),
    );
  });

  it.effect("follows the feed's HTTPS redirects, and never one down to plain HTTP", () => {
    const hops = (to: string) =>
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.includes("/latest/")
              ? new Response(null, { status: 302, headers: { location: to } })
              : new Response(
                  `{"version": "${RELEASE.version}", "images": {"alloco": "${RELEASE.images.alloco}"}}`,
                ),
          ),
        ),
      );
    const followed = updating(
      ({ admin }) =>
        Effect.map(
          Effect.flatMap(SelfUpdate, (updates) => updates.check(admin)),
          (status) => assert.strictEqual(status.available?.version, RELEASE.version),
        ),
      {
        releases: Layer.succeed(
          HttpClient.HttpClient,
          hops("https://objects.example.com/manifest.json"),
        ),
      },
    );
    const downgraded = updating(
      ({ admin }) =>
        Effect.map(
          detailOf(Effect.flatMap(SelfUpdate, (updates) => updates.check(admin))),
          (detail) => assert.include(detail, "HTTPS"),
        ),
      {
        releases: Layer.succeed(
          HttpClient.HttpClient,
          hops("http://objects.example.com/manifest.json"),
        ),
      },
    );
    return Effect.andThen(followed, downgraded);
  });

  it.effect("starts the updater beside the node, built from launch.json alone", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        const host = yield* FakeHostControl;
        yield* updates.check(admin);
        const started = yield* updates.start(admin);
        assert.strictEqual(started.targetVersion, RELEASE.version);
        const updater = containers.byName(UPDATER_NAME);
        assert.isDefined(updater);
        assert.strictEqual(started.containerId, updater?.id);
        assert.deepInclude(updater, {
          // The updater is the one of the release that the node runs.
          image: OLD_ID,
          running: true,
          restartPolicy: "no",
          env: { ALLOCO_CONTAINERD_SOCKET: "/run/containerd/containerd.sock" },
          mounts: UPDATER_MOUNTS,
          labels: {
            ...OWN_LABELS,
            [UPDATER_LABEL]: started.updateId,
          },
          cmd: [
            "alloco",
            "update",
            "run",
            "--manifest",
            `${DATA}/${MANIFEST_FILE}`,
            "--data-dir",
            DATA,
            "--container",
            "alloco",
            "--update-id",
            started.updateId,
          ],
        });
        assert.deepStrictEqual(containers.calls(), [
          `pull:${RELEASE.images.alloco}`,
          `create:${UPDATER_NAME}`,
          `start:${UPDATER_NAME}`,
        ]);
        // The node itself is left to the updater.
        assert.isTrue(containers.byName("alloco")?.running);
        const written = yield* host.entry(`${DATA}/${MANIFEST_FILE}`);
        assert.strictEqual(written?.type, "file");
        if (written?.type === "file") {
          assert.strictEqual(Number(written.mode) & 0o777, 0o600);
          const manifest = yield* decodeManifest(new TextDecoder().decode(written.content));
          assert.strictEqual(manifest.version, RELEASE.version);
        }
        const history =
          yield* TestAccess.select`SELECT verb, organisation_id FROM history_entry WHERE verb LIKE 'system.update%'`;
        assert.deepStrictEqual(history, [["system.update.started", null]]);
        const running = yield* updates.status(admin);
        assert.isTrue(running.inProgress);
        // A second click while it runs starts nothing.
        yield* refusedAs(updates.start(admin), "update_in_progress");
      }),
    ),
  );

  describe("when containerd's answer to starting the updater is lost", () => {
    const lost = EngineOffline.make({ operation: "start", cause: "lost" });

    it.effect("takes an updater that runs as started, and leaves it alone", () =>
      updating(({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const containers = yield* FakeSelfContainersControl;
          containers.onStart(() => Effect.fail(lost));
          yield* updates.check(admin);
          const started = yield* updates.start(admin);
          const updater = containers.byName(UPDATER_NAME);
          assert.strictEqual(updater?.id, started.containerId);
          assert.isTrue(updater?.running);
          assert.notInclude(containers.calls(), `remove:${UPDATER_NAME}`);
        }),
      ),
    );

    it.effect.each(["update", "restart"] as const)(
      "keeps the container and log of an updater that stopped: %s",
      (kind) =>
        updating(({ admin }) =>
          Effect.gen(function* () {
            const updates = yield* SelfUpdate;
            const containers = yield* FakeSelfContainersControl;
            const host = yield* Host;
            containers.seed({
              id: NODE_ID,
              name: "alloco",
              image: "ghcr.io/xpdustry/alloco:old",
              imageId: RELEASE_ID,
              running: true,
              restartPolicy: "always",
              labels: {},
              env: {},
            });
            containers.addImage("ghcr.io/xpdustry/alloco:old", {
              id: RELEASE_ID,
              repoDigests: [],
              labels: { "org.opencontainers.image.version": RELEASE.version },
            });
            yield* updates.check(admin);
            let begins = false;
            containers.onStart((updater) =>
              Effect.gen(function* () {
                containers.seed({ ...updater, running: false });
                const updateId = updater.labels[UPDATER_LABEL] ?? "";
                if (begins) yield* TestUpdateRecord.write(DATA, { ...RECORD("running"), updateId });
              }).pipe(
                Effect.provideService(Host, host),
                Effect.orDie,
                Effect.andThen(Effect.fail(lost)),
              ),
            );
            const refusal = detailOf(
              kind === "update"
                ? Effect.asVoid(updates.start(admin))
                : Effect.asVoid(updates.restart(admin)),
            );
            const refused = yield* refusal;
            assert.include(refused, "The updater does not run: engine offline");
            assert.isDefined(containers.byName(UPDATER_NAME));
            begins = true;
            const begun = yield* refusal;
            assert.include(begun, "may have begun and stopped");
            assert.isDefined(containers.byName(UPDATER_NAME));
            yield* refusedAs(updates.start(admin), "update_in_progress");
          }),
        ),
    );
  });

  it.effect("shows the command for the host for a release that does not trust its updater", () =>
    updating(
      ({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const containers = yield* FakeSelfContainersControl;
          const host = yield* FakeHostControl;
          const { available } = yield* updates.check(admin);
          const command = `/srv/alloco/bin/alloco update run --container alloco --manifest ${DATA}/${MANIFEST_FILE}`;
          assert.strictEqual(available?.hostCommand, command);
          const written = yield* host.entry(`${DATA}/${MANIFEST_FILE}`);
          assert.strictEqual(written?.type, "file");
          const detail = yield* detailOf(updates.start(admin));
          assert.include(detail, command);
          assert.isUndefined(containers.byName(UPDATER_NAME));
        }),
      { releases: release({ ...RELEASE, updater: { oldest: RELEASE.version, format: 1 } }) },
    ),
  );

  it.effect("refuses to start when the confirmed image no longer matches the checked release", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        yield* updates.check(admin);
        yield* refusedAs(
          updates.start(admin, {
            allocoImage: `ghcr.io/xpdustry/alloco@sha256:${"9".repeat(64)}`,
          }),
          "update_unavailable",
        );
        assert.isUndefined(containers.byName(UPDATER_NAME));
        assert.deepStrictEqual(containers.calls(), []);
      }),
    ),
  );

  it.effect("refuses to start before a check, or while an update is unsettled", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        yield* refusedAs(updates.start(admin), "update_unavailable");
        yield* updates.check(admin);
        for (const stage of ["running", "rolling_back", "awaiting_previous"] as const) {
          yield* TestUpdateRecord.write(DATA, RECORD(stage));
          yield* refusedAs(updates.start(admin), "update_in_progress");
        }
        yield* TestUpdateRecord.write(DATA, {
          ...RECORD("done"),
          backup: { database: "0", settings: "0" },
        });
        const host = yield* FakeHostControl;
        yield* host.addFile(`${DATA}/${UpdateRecord.DATABASE_COPY}`, new Uint8Array());
        yield* refusedAs(updates.start(admin), "update_in_progress");
        yield* refusedAs(updates.restart(admin), "update_in_progress");
        // A rolled-back update keeps its copy, and nothing restores it again.
        yield* TestUpdateRecord.write(DATA, RECORD("rolled_back"));
        yield* updates.start(admin);
        assert.isDefined(containers.byName(UPDATER_NAME));
      }),
    ),
  );

  it.effect(
    "removes the exited updater an earlier update left, never one alloco did not start",
    () =>
      updating(({ admin }) =>
        Effect.gen(function* () {
          const updates = yield* SelfUpdate;
          const containers = yield* FakeSelfContainersControl;
          yield* updates.check(admin);
          const leftover = {
            name: UPDATER_NAME,
            image: RELEASE.images.alloco,
            running: false,
            restartPolicy: "no" as const,
            env: {},
          };
          containers.seed({ ...leftover, id: "stranger", labels: {} });
          yield* refusedAs(updates.start(admin), "name_taken");
          assert.strictEqual(containers.byName(UPDATER_NAME)?.id, "stranger");
          containers.seed({ ...leftover, id: "stranger", labels: { [UPDATER_LABEL]: "u0" } });
          const started = yield* updates.start(admin);
          assert.include(containers.calls(), "remove:alloco-updater");
          assert.strictEqual(
            containers.byName(UPDATER_NAME)?.labels[UPDATER_LABEL],
            started.updateId,
          );
        }),
      ),
  );

  it.effect("leaves a running updater and the manifest it reads alone", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        const host = yield* FakeHostControl;
        yield* updates.check(admin);
        containers.seed({
          id: "busy",
          name: UPDATER_NAME,
          image: RELEASE.images.alloco,
          running: true,
          restartPolicy: "no",
          labels: { [UPDATER_LABEL]: "u0" },
          env: {},
        });
        const status = yield* updates.status(admin);
        assert.isTrue(status.inProgress);
        yield* refusedAs(updates.start(admin), "update_in_progress");
        const manifest = yield* host.entry(`${DATA}/${MANIFEST_FILE}`);
        assert.isUndefined(manifest);
        assert.deepStrictEqual(containers.calls(), []);
      }),
    ),
  );

  it.effect("refuses a release whose image says it is another version", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        containers.addRemote(RELEASE.images.alloco, {
          id: RELEASE_ID,
          repoDigests: [RELEASE.images.alloco],
          labels: { "org.opencontainers.image.version": "998.0.0" },
        });
        yield* updates.check(admin);
        const detail = yield* detailOf(updates.start(admin));
        assert.include(detail, "labels itself 998.0.0");
        assert.isUndefined(containers.byName(UPDATER_NAME));
      }),
    ),
  );

  it.effect("refuses a release whose image is not the digest the manifest pins", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const containers = yield* FakeSelfContainersControl;
        containers.addImage(RELEASE.images.alloco, {
          id: RELEASE_ID,
          repoDigests: [`ghcr.io/xpdustry/alloco@sha256:${"e".repeat(64)}`],
          labels: { "org.opencontainers.image.version": RELEASE.version },
        });
        yield* updates.check(admin);
        yield* refusedAs(updates.start(admin), "update_unavailable");
        assert.isUndefined(containers.byName(UPDATER_NAME));
      }),
    ),
  );

  it.effect("refuses a person or token without node rights", () =>
    updating(({ admin }) =>
      Effect.gen(function* () {
        const updates = yield* SelfUpdate;
        const users = yield* Users;
        const authenticator = yield* Authenticator;
        yield* updates.check(admin);
        yield* users.create(admin, { username: "eve", password: TestAccess.PASSWORD });
        const { principal: eve } = yield* authenticator.login("eve", TestAccess.PASSWORD);
        const token = yield* TestAccess.agent(admin, []);
        for (const caller of [eve, token]) {
          yield* refusedAs(updates.status(caller), "Forbidden");
          yield* refusedAs(updates.check(caller), "Forbidden");
          yield* refusedAs(updates.start(caller), "Forbidden");
        }
        const containers = yield* FakeSelfContainersControl;
        assert.isUndefined(containers.byName(UPDATER_NAME));
      }),
    ),
  );

  describe("restart", () => {
    const RUNNING_ID = OLD_ID;
    const RUNNING_DIGEST = `sha256:${"6".repeat(64)}`;

    /** The image the node container runs, as an install pulled it: by its digest. */
    const runningImage = FakeSelfContainersControl.use((containers) =>
      Effect.sync(() =>
        containers.addImage("ghcr.io/xpdustry/alloco:old", {
          id: RUNNING_ID,
          repoDigests: [`ghcr.io/xpdustry/alloco@${RUNNING_DIGEST}`],
        }),
      ),
    );

    it.effect("refuses on a node install.sh did not make, before touching the engine", () =>
      updating(
        ({ admin }) =>
          Effect.gen(function* () {
            const updates = yield* SelfUpdate;
            const support = yield* updates.restartable;
            assert.isFalse(support.supported);
            assert.strictEqual(
              support.unsupportedReason,
              "This node was not installed with install.sh (no launch.json), so it cannot restart itself.",
            );
            const detail = yield* detailOf(updates.restart(admin));
            assert.strictEqual(detail, support.unsupportedReason);
            yield* refusedAs(updates.restart(admin), "update_unsupported");
            const containers = yield* FakeSelfContainersControl;
            assert.deepStrictEqual(containers.calls(), []);
          }),
        { launch: null },
      ),
    );

    it.effect("recreates the node through the updater, with the image it runs", () =>
      updating(
        ({ admin }) =>
          Effect.gen(function* () {
            yield* runningImage;
            const updates = yield* SelfUpdate;
            const containers = yield* FakeSelfContainersControl;
            const host = yield* FakeHostControl;
            const support = yield* updates.restartable;
            assert.deepStrictEqual(support, {
              supported: true,
              unsupportedReason: null,
            });
            const started = yield* updates.restart(admin);
            const updater = containers.byName(UPDATER_NAME);
            assert.strictEqual(started.containerId, updater?.id);
            assert.deepInclude(updater, {
              // The updater runs the node's own release: no release feed, no version change.
              image: RUNNING_ID,
              running: true,
              restartPolicy: "no",
              mounts: UPDATER_MOUNTS,
              labels: { [UPDATER_LABEL]: started.restartId },
              cmd: [
                "alloco",
                "update",
                "run",
                "--restart",
                "--target-image",
                RUNNING_ID,
                "--target-version",
                VERSION,
                "--target-digest",
                RUNNING_DIGEST,
                "--data-dir",
                DATA,
                "--container",
                "alloco",
                "--update-id",
                started.restartId,
              ],
            });
            assert.deepStrictEqual(containers.calls(), [
              `create:${UPDATER_NAME}`,
              `start:${UPDATER_NAME}`,
            ]);
            const manifest = yield* host.entry(`${DATA}/${MANIFEST_FILE}`);
            assert.isUndefined(manifest);
            const history =
              yield* TestAccess.select`SELECT verb FROM history_entry WHERE verb LIKE 'system.%'`;
            assert.deepStrictEqual(history, [["system.restart.started"]]);
            // Serialized with updates: neither starts while the updater runs.
            yield* refusedAs(updates.restart(admin), "update_in_progress");
            yield* updates.check(admin);
            yield* refusedAs(updates.start(admin), "update_in_progress");
          }),
        { imageDigest: RUNNING_DIGEST },
      ),
    );

    it.effect("pins an image it cannot match to its digest by its ID", () =>
      updating(({ admin }) =>
        Effect.gen(function* () {
          const containers = yield* FakeSelfContainersControl;
          containers.addImage("ghcr.io/xpdustry/alloco:old", { id: RUNNING_ID, repoDigests: [] });
          const updates = yield* SelfUpdate;
          yield* updates.restart(admin);
          const cmd = containers.byName(UPDATER_NAME)?.cmd ?? [];
          assert.strictEqual(cmd[cmd.indexOf("--target-digest") + 1], RUNNING_ID);
        }),
      ),
    );

    it.effect("waits for an interrupted update, and refuses a caller without node.settings", () =>
      updating(({ admin }) =>
        Effect.gen(function* () {
          yield* runningImage;
          const updates = yield* SelfUpdate;
          const users = yield* Users;
          const authenticator = yield* Authenticator;
          yield* TestUpdateRecord.write(DATA, RECORD("running"));
          yield* refusedAs(updates.restart(admin), "update_in_progress");
          yield* TestUpdateRecord.write(DATA, RECORD("done"));
          yield* users.create(admin, { username: "eve", password: TestAccess.PASSWORD });
          const { principal: eve } = yield* authenticator.login("eve", TestAccess.PASSWORD);
          yield* refusedAs(updates.restart(eve), "Forbidden");
          const containers = yield* FakeSelfContainersControl;
          assert.isUndefined(containers.byName(UPDATER_NAME));
        }),
      ),
    );
  });
});
