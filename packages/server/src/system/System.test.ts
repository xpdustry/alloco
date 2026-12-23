import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { BackupStore } from "#backup-store/BackupStore.ts";
import { BackupStoreError } from "#backup-store/Errors.ts";
import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import { envLines } from "#engine/Policy.ts";
import { CaddyContainer, inspectedStateOf, specOf } from "#gateway/CaddyContainer.ts";
import { FakeCaddyControl } from "#gateway/FakeCaddy.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { Logger } from "#observability/Logger.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";

import { DEFAULTS, LoginThrottle } from "./LoginThrottle.ts";
import * as LoginThrottleLayer from "./LoginThrottle.ts";
import { SystemBackups } from "./SystemBackups.ts";
import * as SystemLayer from "./SystemLayer.ts";
import * as TestSystem from "./TestSystem.ts";

const IP = "198.51.100.7";
const OTHER_IP = "203.0.113.9";

/** The throttle's verdict now: `0` admitted, otherwise the seconds it asks to wait. */
const waitOf = (ip: string, username: string) =>
  Effect.flatMap(LoginThrottle, (throttle) => throttle.check(ip, username)).pipe(
    Effect.as(0),
    Effect.catchTags({
      LoginThrottled: (throttled) => Effect.succeed(throttled.retryAfterSeconds),
    }),
  );

/** The throttle asks `ip` signing in as `username` to wait exactly `seconds`; `0` admits it. */
const expectWait = (ip: string, username: string, seconds: number) =>
  Effect.map(waitOf(ip, username), (wait) => assert.strictEqual(wait, seconds));

const expectThrottled = (ip: string, username: string) =>
  Effect.map(waitOf(ip, username), (wait) => assert.isAbove(wait, 0));

const failTimes = (count: number, ip: string, username: (index: number) => string) =>
  Effect.flatMap(LoginThrottle, (throttle) =>
    Effect.forEach(Arr.range(1, count), (index) => throttle.failed(ip, username(index)), {
      concurrency: 1,
      discard: true,
    }),
  );

describe("login throttle", () => {
  const throttled = <A, E>(effect: Effect.Effect<A, E, LoginThrottle>, options = {}) =>
    Effect.provide(effect, LoginThrottleLayer.layer(options));

  it.effect("locks one address out of one account until its window ends", () =>
    throttled(
      Effect.gen(function* () {
        yield* failTimes(DEFAULTS.pair.attempts - 1, IP, () => "piper");
        yield* expectWait(IP, "piper", 0);
        // The window runs from the first failure, not the last.
        yield* TestClock.adjust("5 minutes");
        yield* failTimes(1, IP, () => "piper");
        yield* expectWait(IP, "Piper ", 10 * 60);
        // Nobody else is held back by it: not this address on another account, not another address.
        yield* expectWait(IP, "someone", 0);
        yield* expectWait(OTHER_IP, "piper", 0);
        yield* TestClock.adjust("9 minutes");
        yield* expectWait(IP, "piper", 60);
        yield* TestClock.adjust("1 minute");
        yield* expectWait(IP, "piper", 0);
      }),
    ),
  );

  it.effect("starts the pair over on success, but an address keeps its stuffing count", () =>
    throttled(
      Effect.gen(function* () {
        const throttle = yield* LoginThrottle;
        yield* failTimes(DEFAULTS.pair.attempts - 1, IP, () => "piper");
        yield* throttle.succeeded(IP, "piper");
        yield* failTimes(DEFAULTS.pair.attempts - 1, IP, () => "piper");
        yield* expectWait(IP, "piper", 0);
        yield* failTimes(DEFAULTS.ip.attempts, IP, (index) => `guess-${index}`);
        yield* expectThrottled(IP, "piper");
        yield* expectThrottled(IP, "never-tried");
        yield* expectWait(OTHER_IP, "never-tried", 0);
      }),
    ),
  );

  it.effect("holds an account only after far more failures from everywhere", () =>
    throttled(
      Effect.gen(function* () {
        const addresses = Arr.map(Arr.range(1, DEFAULTS.username.attempts), (n) => `10.0.0.${n}`);
        yield* Effect.forEach(
          Arr.take(addresses, DEFAULTS.username.attempts - 1),
          (address) => failTimes(1, address, () => "piper"),
          { concurrency: 1, discard: true },
        );
        yield* expectWait("10.9.9.9", "piper", 0);
        yield* failTimes(1, Arr.lastNonEmpty(Arr.prepend(addresses, "")), () => "piper");
        yield* expectThrottled("10.9.9.9", "piper");
        yield* expectWait("10.9.9.9", "someone", 0);
      }),
    ),
  );

  it.effect("forgets the least recently failed keys past its bound", () =>
    throttled(
      Effect.gen(function* () {
        const throttle = yield* LoginThrottle;
        yield* failTimes(5, IP, () => "first");
        yield* expectThrottled(IP, "first");
        yield* throttle.failed(OTHER_IP, "second");
        yield* throttle.failed("192.0.2.1", "third");
        yield* expectWait(IP, "first", 0);
      }),
      { maxEntries: 2, ip: { attempts: 100, windowMs: 60_000 } },
    ),
  );

  it.effect("reserves capacity atomically so concurrent attempts cannot bypass limits", () =>
    throttled(
      Effect.gen(function* () {
        const throttle = yield* LoginThrottle;
        const release = yield* Deferred.make<void>();
        let entered = 0;
        const attempt = Effect.suspend(() => {
          entered += 1;
          return Deferred.await(release).pipe(
            Effect.andThen(Effect.fail("bad_credentials" as const)),
          );
        });
        const run = () =>
          throttle
            .guard(IP, "piper", attempt, (error) => error === "bad_credentials")
            .pipe(Effect.flip);
        const fibers = yield* Effect.forEach(
          Arr.range(1, DEFAULTS.pair.attempts + 3),
          () => Effect.forkChild(run(), { startImmediately: true }),
          { concurrency: 1 },
        );
        // Only the window's capacity enters password verification; excess calls throttle immediately.
        assert.strictEqual(entered, DEFAULTS.pair.attempts);
        yield* Deferred.succeed(release, undefined);
        const outcomes = yield* Effect.forEach(fibers, Fiber.join, { concurrency: "unbounded" });
        const throttledCount = Arr.filter(
          outcomes,
          (outcome) => typeof outcome !== "string" && outcome._tag === "LoginThrottled",
        ).length;
        assert.strictEqual(throttledCount, 3);
        yield* expectWait(IP, "piper", 15 * 60);
      }),
    ),
  );
});

/** What `system.backup` lines the zone logged, in order. */
const recordingLogger = Effect.gen(function* () {
  const backups = yield* Queue.unbounded<string>();
  const logger = Logger.of({
    emit: (event, fields) =>
      event === "system.backup"
        ? Queue.offer(backups, typeof fields["kind"] === "string" ? fields["kind"] : "")
        : Effect.void,
  });
  return { backups, logger: Layer.succeed(Logger, logger) };
});

const sha256Of = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

layer(TestStore.platform, { buildPerTest: true })("system backups", (it) => {
  /** The zone over a bootstrapped node, its backups in their own temp directory. */
  const backedUp = <A, E, R>(
    test: (context: {
      readonly world: TestLifecycle.World;
      readonly dir: string;
      readonly logged: Queue.Queue<string>;
    }) => Effect.Effect<A, E, R>,
    keepScheduled = 3,
    held?: Effect.Effect<boolean>,
  ) =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const dir = yield* TestStore.dataDir;
        const { backups, logger } = yield* recordingLogger;
        return yield* test({ world, dir, logged: backups }).pipe(
          Effect.provide(
            TestSystem.layer({ backups: { dir: `${dir}/system`, keepScheduled, held } }).pipe(
              Layer.provide(logger),
            ),
          ),
        );
      }),
    );

  it.effect("copies alloco.db whole, checksummed, private, with the key ring left out", () =>
    backedUp(({ world, dir }) =>
      Effect.gen(function* () {
        const backups = yield* SystemBackups;
        const fs = yield* FileSystem.FileSystem;
        const marker = "alloco-system-backup-secret";
        const secrets = yield* Secrets;
        const commits = yield* CommitCoordinator;
        const version = yield* commits.commit(
          secrets
            .createVersion({
              scope: `org:${world.org}`,
              keyName: "AUDIT_MARKER",
              plaintext: Redacted.make(marker),
            })
            .pipe(Effect.map((result) => ({ result }))),
        );
        const backup = yield* backups.create(world.admin);
        assert.strictEqual(backup.kind, "manual");

        const files = yield* fs.readDirectory(`${dir}/system`);
        assert.sameMembers([...files], [`${backup.id}.db`, `${backup.id}.json`]);
        const copy = `${dir}/system/${backup.id}.db`;
        const bytes = yield* fs.readFile(copy);
        assert.notInclude(new TextDecoder().decode(bytes), marker);
        const manifest = yield* fs.readFileString(`${dir}/system/${backup.id}.json`);
        assert.notInclude(manifest, marker);
        assert.strictEqual(backup.sizeBytes, bytes.length);
        assert.strictEqual(backup.sha256, sha256Of(bytes));
        const info = yield* fs.stat(copy);
        assert.strictEqual(info.mode & 0o777, 0o600);

        // The copy is a database of its own: the admin bootstrap made is in it, and no key.
        const restored = new NodeSqlite.DatabaseSync(copy, { readOnly: true });
        const persons = restored.prepare("SELECT username FROM person").all();
        const sealed = restored
          .prepare("SELECT id, length(envelope) AS bytes FROM secret_version WHERE id = ?")
          .get(version);
        restored.close();
        assert.strictEqual(sealed?.["id"], version);
        assert.strictEqual(sealed?.["bytes"], 1 + 12 + marker.length + 16);
        assert.deepStrictEqual(
          Arr.map(persons, (row) => row["username"]),
          [TestAccess.ADMIN.username],
        );
        const writeDb = yield* WriteDb;
        assert.notInclude(files.join(" "), "master.key");
        const scratchLeft = yield* fs.readDirectory(writeDb.filename.replace(/\/[^/]+$/u, ""));
        assert.isFalse(Arr.some(scratchLeft, (name) => name.startsWith(".system-backup-")));

        const history =
          yield* TestAccess.select`SELECT verb, organisation_id FROM history_entry WHERE verb LIKE 'system.%'`;
        assert.deepStrictEqual(history, [["system.backup.created", null]]);
        const listed = yield* backups.list(world.admin);
        assert.deepStrictEqual(
          Arr.map(listed, (one) => one.id),
          [backup.id],
        );
      }),
    ),
  );

  it.effect("deletes a backup once", () =>
    backedUp(({ world, dir }) =>
      Effect.gen(function* () {
        const backups = yield* SystemBackups;
        const fs = yield* FileSystem.FileSystem;
        yield* backups.create(world.admin);
        const kept = yield* fs.readDirectory(`${dir}/system`);
        assert.lengthOf(kept, 2);

        const backup = yield* backups
          .list(world.admin)
          .pipe(Effect.flatMap((all) => Effect.fromOption(Arr.head(all))));
        yield* backups.remove(world.admin, backup.id);
        const left = yield* fs.readDirectory(`${dir}/system`);
        assert.lengthOf(left, 0);
        const gone = yield* Effect.exit(backups.remove(world.admin, backup.id));
        assert.isTrue(Exit.isFailure(gone));
        const missing = yield* Effect.flip(backups.get(backup.id));
        assert.strictEqual(missing._tag, "NotFound");
      }),
    ),
  );

  it.effect("prunes only scheduled backups past the newest it keeps", () =>
    backedUp(
      ({ world }) =>
        Effect.gen(function* () {
          const backups = yield* SystemBackups;
          yield* backups.create(world.admin);
          const scheduled: Array<string> = [];
          // A second apart orders them; a day would replay a day of the node's periodic passes.
          for (let day = 0; day < 4; day++) {
            yield* TestClock.adjust("1 second");
            const taken = yield* backups.runScheduled;
            scheduled.push(taken.id);
          }
          const kept = yield* backups.list(world.admin);
          assert.deepStrictEqual(
            Arr.map(
              Arr.filter(kept, (one) => one.kind === "scheduled"),
              (one) => one.id,
            ),
            [scheduled[3], scheduled[2]],
          );
          assert.lengthOf(
            Arr.filter(kept, (one) => one.kind === "manual"),
            1,
          );
          const latest = yield* backups.latest;
          assert.strictEqual(Option.getOrThrow(latest).id, scheduled[3]);
        }),
      2,
    ),
  );

  it.effect("schedules one at boot, then one a day on the test's clock", () =>
    backedUp(({ world, logged }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const backups = yield* SystemBackups;
          yield* backups.schedule;
          const atBoot = yield* Queue.take(logged);
          assert.strictEqual(atBoot, "scheduled");
          yield* TestClock.adjust("23 hours");
          const early = yield* Queue.size(logged);
          assert.strictEqual(early, 0);
          yield* TestClock.adjust("1 hour");
          const aDayLater = yield* Queue.take(logged);
          assert.strictEqual(aDayLater, "scheduled");
          const listed = yield* backups.list(world.admin);
          assert.deepStrictEqual(
            Arr.map(listed, (one) => one.kind),
            ["scheduled", "scheduled"],
          );
        }),
      ),
    ),
  );

  it.effect("takes and prunes no scheduled backup while an update settles, then catches up", () =>
    Effect.gen(function* () {
      const settling = yield* Ref.make(true);
      const asked = yield* Queue.unbounded<boolean>();
      /** What the scheduler is told, each time it asks. */
      const held = Effect.tap(Ref.get(settling), (answer) => Queue.offer(asked, answer));
      return yield* backedUp(
        ({ world, logged }) =>
          Effect.scoped(
            Effect.gen(function* () {
              const backups = yield* SystemBackups;
              // An update settles; the backup from before it is the only one.
              const before = yield* backups.runScheduled;
              const took = yield* Queue.take(logged);
              assert.strictEqual(took, "scheduled");
              yield* backups.schedule;
              /** Lets `wait` go by, then says whether the scheduler held or took a backup first. */
              const after = (wait: Duration.Input) =>
                TestClock.adjust(wait).pipe(
                  Effect.andThen(
                    Effect.raceFirst(
                      Effect.as(Queue.take(asked), "held"),
                      Effect.as(Queue.take(logged), "taken"),
                    ),
                  ),
                );
              // Due a day on, and asked again every minute it is held.
              const aDayOn = yield* after("1 day");
              assert.strictEqual(aDayOn, "held");
              const anHourOn = yield* after("1 hour");
              assert.strictEqual(anHourOn, "held");
              const kept = yield* backups.list(world.admin);
              assert.deepStrictEqual(
                Arr.map(kept, (one) => one.id),
                [before.id],
              );

              yield* Ref.set(settling, false);
              yield* TestClock.adjust("1 minute");
              const settled = yield* Queue.take(logged);
              assert.strictEqual(settled, "scheduled");
              // Logged once taken; the same pass prunes after.
              const pruned = yield* backups.list(world.admin).pipe(
                Effect.tap(() => TestClock.withLive(Effect.sleep("5 millis"))),
                Effect.repeat({ times: 200, until: (all) => all.length === 1 }),
              );
              assert.lengthOf(pruned, 1);
              assert.notStrictEqual(pruned[0]?.id, before.id);
            }),
          ),
        1,
        held,
      );
    }),
  );

  it.effect("lists and takes nothing for anyone but the node admin", () =>
    backedUp(({ world }) =>
      Effect.gen(function* () {
        const backups = yield* SystemBackups;
        const token = yield* TestAccess.agent(world.admin, []);
        const listed = yield* Effect.flip(backups.list(token));
        assert.strictEqual(listed._tag, "Forbidden");
        const made = yield* Effect.flip(backups.create(token));
        assert.strictEqual(made._tag, "Forbidden");
      }),
    ),
  );

  it.effect("does not create the backup directory on read-only queries", () =>
    backedUp(({ world, dir }) =>
      Effect.gen(function* () {
        const backups = yield* SystemBackups;
        const fs = yield* FileSystem.FileSystem;
        const existedBefore = yield* fs.exists(`${dir}/system`);
        assert.isFalse(existedBefore);
        const listed = yield* backups.list(world.admin);
        assert.deepStrictEqual(listed, []);
        const latest = yield* backups.latest;
        assert.isTrue(Option.isNone(latest));
        const existedAfter = yield* fs.exists(`${dir}/system`);
        assert.isFalse(existedAfter);
      }),
    ),
  );

  it.effect(
    "keeps manifest visible if payload deletion fails and cleans up on manifest write failure",
    () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const dir = yield* TestStore.dataDir;
          const real = yield* BackupStore;
          const fs = yield* FileSystem.FileSystem;
          let failPutManifest = false;
          let failRemoveDb = false;
          const faultyStore = Layer.succeed(
            BackupStore,
            BackupStore.of({
              ...real,
              put: (destination, key, body, expected) =>
                failPutManifest && key.endsWith(".json")
                  ? Effect.fail(
                      BackupStoreError.make({
                        operation: "put",
                        key,
                        detail: "injected manifest failure",
                      }),
                    )
                  : real.put(destination, key, body, expected),
              remove: (destination, key) =>
                failRemoveDb && key.endsWith(".db")
                  ? Effect.fail(
                      BackupStoreError.make({
                        operation: "remove",
                        key,
                        detail: "injected payload removal failure",
                      }),
                    )
                  : real.remove(destination, key),
            }),
          );
          const { logger } = yield* recordingLogger;
          const system = SystemLayer.layer({ backups: { dir: `${dir}/system` } }).pipe(
            Layer.provide(faultyStore),
            Layer.provide(logger),
          );
          yield* Effect.gen(function* () {
            const backups = yield* SystemBackups;
            failPutManifest = true;
            const failedCreate = yield* Effect.flip(backups.create(world.admin));
            assert.strictEqual(failedCreate._tag, "SystemBackupFailed");
            // Orphan .db was cleaned up when manifest write failed.
            const afterFailedCreate = yield* fs.readDirectory(`${dir}/system`);
            assert.deepStrictEqual(afterFailedCreate, []);

            failPutManifest = false;
            const made = yield* backups.create(world.admin);

            failRemoveDb = true;
            const failedRemove = yield* Effect.flip(backups.remove(world.admin, made.id));
            assert.strictEqual(failedRemove._tag, "SystemBackupFailed");
            // Manifest stayed visible so retry can complete deletion.
            const remaining = yield* backups.list(world.admin);
            assert.lengthOf(remaining, 1);

            failRemoveDb = false;
            yield* backups.remove(world.admin, made.id);
            const afterRemove = yield* fs.readDirectory(`${dir}/system`);
            assert.deepStrictEqual(afterRemove, []);
          }).pipe(Effect.provide(system));
        }),
      ),
  );

  it.effect("lists the backups left when one is pruned between listing and reading it", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const dir = yield* TestStore.dataDir;
        const real = yield* BackupStore;
        // The manifest a prune takes away after the listing named it, before it is read.
        let pruning: string | undefined;
        const racingStore = Layer.succeed(
          BackupStore,
          BackupStore.of({
            ...real,
            get: (destination, key) =>
              key === pruning
                ? Stream.unwrap(
                    Effect.as(real.remove(destination, key), real.get(destination, key)),
                  )
                : real.get(destination, key),
          }),
        );
        const { logger } = yield* recordingLogger;
        const system = SystemLayer.layer({ backups: { dir: `${dir}/system` } }).pipe(
          Layer.provide(racingStore),
          Layer.provide(logger),
        );
        yield* Effect.gen(function* () {
          const backups = yield* SystemBackups;
          const pruned = yield* backups.create(world.admin);
          const kept = yield* backups.create(world.admin);
          pruning = `${pruned.id}.json`;
          const listed = yield* backups.list(world.admin);
          assert.deepStrictEqual(
            Arr.map(listed, (backup) => backup.id),
            [kept.id],
          );
          // Only an external deletion can race a prune. Report it instead of silently skipping it.
          pruning = `${kept.id}.json`;
          const failure = yield* Effect.flip(backups.runScheduled);
          assert.strictEqual(failure._tag, "SystemBackupFailed");
        }).pipe(Effect.provide(system));
      }),
    ),
  );
});

const GATEWAY_IMAGE = "alloco/gateway@sha256:1111";
const NEXT_IMAGE = "alloco/gateway@sha256:2222";

layer(TestStore.platform, { buildPerTest: true })("gateway runtime", (it) => {
  /** Runs `test` on a node managing its gateway from `image`; one directory per test. */
  const managedIn = (dir: string) =>
    Effect.fn("managed")(function* <A, E, R>(test: Effect.Effect<A, E, R>, image = GATEWAY_IMAGE) {
      const control = yield* FakeEngineControl;
      yield* control.addImage(GATEWAY_IMAGE);
      yield* control.addImage(NEXT_IMAGE);
      return yield* test.pipe(
        Effect.provide(
          TestSystem.layer({
            gateway: {
              image,
              adminSocket: `${dir}/gateway/admin.sock`,
              logDir: `${dir}/gateway-logs`,
            },
          }),
        ),
      );
    });
  const managed = <A, E, R>(test: Effect.Effect<A, E, R>, image?: string) =>
    Effect.flatMap(TestStore.dataDir, (dir) => managedIn(dir)(test, image));

  const appliedCount = Effect.flatMap(FakeCaddyControl, (caddy) =>
    Effect.map(caddy.applied, (applied) => applied.length),
  );

  /** Caddy has taken a config again since `before` loads had taken one. */
  const reloadedSince = Effect.fn("reloadedSince")(function* (before: number) {
    const caddy = yield* FakeCaddyControl;
    for (;;) {
      yield* caddy.nextAttempt;
      const applied = yield* appliedCount;
      if (applied > before) return;
    }
  });

  const gatewayBodies = Effect.map(
    Effect.flatMap(FakeEngineControl, (control) => control.created),
    Arr.filter((created) => created.resolved.labels[Label.kind] === "gateway"),
  );

  it.effect("creates one hardened gateway on the host's network, then leaves it be", () =>
    TestLifecycle.world(() =>
      Effect.flatMap(TestStore.dataDir, (dir) =>
        managedIn(dir)(
          Effect.gen(function* () {
            const caddyContainer = yield* CaddyContainer;
            const caddy = yield* FakeCaddyControl;
            // The new container's Caddy starts with no config of its own.
            yield* caddy.restart;
            // Left over with the wrong modes: the socket stays private, the logs readable.
            const fs = yield* FileSystem.FileSystem;
            yield* fs.makeDirectory(`${dir}/gateway`, { mode: 0o755 });
            yield* fs.makeDirectory(`${dir}/gateway-logs`, { mode: 0o700 });
            const before = yield* appliedCount;
            const running = yield* caddyContainer.ensureRunning;
            assert.strictEqual(running.state, "running");
            assert.strictEqual(running.image, GATEWAY_IMAGE);
            assert.strictEqual((yield* fs.stat(`${dir}/gateway`)).mode & 0o777, 0o700);
            assert.strictEqual((yield* fs.stat(`${dir}/gateway-logs`)).mode & 0o777, 0o755);
            const [created] = yield* gatewayBodies;
            assert.isDefined(created);
            if (created === undefined) return;
            const { resolved } = created;
            // Every capability dropped first, on a read-only root: engine/Hardening.test.ts.
            assert.deepStrictEqual(resolved.network, { mode: "host" });
            assert.strictEqual(resolved.restart, "always");
            assert.deepStrictEqual(resolved.sysctls, {});
            assert.deepStrictEqual(resolved.capabilities, ["NET_BIND_SERVICE"]);
            assert.isTrue(resolved.noNewPrivileges);
            assert.include(envLines(resolved.process).join("\n"), "CADDY_ADMIN=unix/");
            assert.deepStrictEqual(resolved.process.cmd, ["caddy", "run", "--resume"]);
            assert.sameMembers(
              Arr.map(resolved.mounts, (mount) => mount.target),
              ["/data", "/config", ...Arr.map(resolved.mounts.slice(2), (mount) => mount.source)],
            );
            const pushed = yield* appliedCount;
            assert.isAbove(pushed, before);

            const again = yield* caddyContainer.ensureRunning;
            assert.strictEqual(again.state, "running");
            const bodies = yield* gatewayBodies;
            assert.lengthOf(bodies, 1);
          }),
        ),
      ),
    ),
  );

  it.effect("starts a stopped gateway again, and replaces one built from another spec", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const dir = yield* TestStore.dataDir;
        const managed = managedIn(dir);
        yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
        );
        const stopped = yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.stop),
        );
        assert.strictEqual(stopped.state, "stopped");
        const restarted = yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
        );
        assert.strictEqual(restarted.state, "running");
        const once = yield* gatewayBodies;
        assert.lengthOf(once, 1);

        const upgraded = yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
          NEXT_IMAGE,
        );
        assert.strictEqual(upgraded.image, NEXT_IMAGE);
        const containers = yield* engine.listContainers({ [Label.kind]: "gateway" });
        assert.lengthOf(containers, 1);
        const twice = yield* gatewayBodies;
        assert.lengthOf(twice, 2);
        const volumes = yield* engine.listVolumes({ [Label.kind]: "gateway-volume" });
        assert.lengthOf(volumes, 2);
      }),
    ),
  );

  it.effect("starts a stopped gateway again after a reboot emptied its socket directory", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* TestStore.dataDir;
        const managed = managedIn(dir);
        const socketDir = `${dir}/gateway`;
        yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
        );
        yield* managed(Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.stop));
        // `/run` is a tmpfs: the directory the engine binds is gone after a reboot.
        yield* fs.remove(socketDir, { recursive: true });
        const restarted = yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
        );
        assert.strictEqual(restarted.state, "running");
        const remade = yield* fs.stat(socketDir);
        assert.strictEqual(remade.mode & 0o777, 0o700);

        // One made by someone else, readable by all, is made private again.
        yield* managed(Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.stop));
        yield* fs.chmod(socketDir, 0o755);
        yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
        );
        const narrowed = yield* fs.stat(socketDir);
        assert.strictEqual(narrowed.mode & 0o777, 0o700);
        const bodies = yield* gatewayBodies;
        assert.lengthOf(bodies, 1, "the stopped gateway is started, not recreated");
      }),
    ),
  );

  it.effect("keeps one gateway when the engine holds several, the running one on this spec", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        const dir = yield* TestStore.dataDir;
        const managed = managedIn(dir);
        yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
        );
        const [kept] = yield* engine.listContainers({ [Label.kind]: "gateway" });
        assert.isDefined(kept);
        const options = {
          image: GATEWAY_IMAGE,
          adminSocket: `${dir}/gateway/admin.sock`,
          logDir: `${dir}/gateway-logs`,
        };
        const spec = specOf(engine.installation, options);
        // A copy on this spec left stopped, and one from another spec, beside the running one.
        yield* engine.createContainer({ ...spec, name: `${spec.name}.copy` });
        yield* engine.createContainer({ ...spec, name: `${spec.name}.old`, cmd: ["caddy"] });
        const before = yield* engine.listContainers({ [Label.kind]: "gateway" });
        assert.lengthOf(before, 3);

        const running = yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.ensureRunning),
        );
        assert.strictEqual(running.state, "running");
        const after = yield* engine.listContainers({ [Label.kind]: "gateway" });
        assert.deepStrictEqual(
          Arr.map(after, (container) => container.id),
          [kept?.id],
        );
      }),
    ),
  );

  /** The one gateway container the engine holds. */
  const gatewayContainer = Effect.gen(function* () {
    const engine = yield* Engine;
    const [container, ...others] = yield* engine.listContainers({ [Label.kind]: "gateway" });
    assert.lengthOf(others, 0);
    assert.isDefined(container);
    if (container === undefined) return yield* Effect.die("no gateway container");
    return container;
  });

  /**
   * Caddy comes back empty, `act` takes the gateway down by hand, and the runtime brings it back
   * on its own: the engine starts it again, and Caddy takes the config.
   */
  const comesBackAfter = Effect.fn("comesBackAfter")(function* <E, R>(
    act: Effect.Effect<void, E, R>,
  ) {
    const caddy = yield* FakeCaddyControl;
    const engine = yield* Engine;
    yield* caddy.restart;
    const before = yield* appliedCount;
    const starts = yield* engine.events({
      type: ["container"],
      event: ["start"],
      labels: { [Label.kind]: "gateway" },
    });
    yield* act;
    // The Caddy sync's own check may reload Caddy before the heal starts the container: wait for both.
    yield* Stream.runHead(starts);
    yield* reloadedSince(before);
    const caddyContainer = yield* CaddyContainer;
    const back = yield* caddyContainer.status;
    assert.strictEqual(back.state, "running");
  });

  it.effect("starts the gateway at boot, and again after it is stopped or killed by hand", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const caddyContainer = yield* CaddyContainer;
        const engine = yield* Engine;
        yield* comesBackAfter(caddyContainer.keepRunning);
        const { id } = yield* gatewayContainer;

        // A `docker stop` and a `docker kill`: the engine's own policy leaves either down.
        yield* comesBackAfter(engine.stopContainer(id));
        yield* comesBackAfter(engine.killContainer(id));
        const crashed = yield* FakeEngineControl;
        yield* comesBackAfter(crashed.exit(id, { exitCode: 1 }));
        const same = yield* gatewayContainer;
        assert.strictEqual(same.id, id, "a stopped gateway is started, not recreated");
        const bodies = yield* gatewayBodies;
        assert.lengthOf(bodies, 1);
      }).pipe(Effect.scoped, managed),
    ),
  );

  it.effect("recreates a gateway removed by hand, its volumes kept", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const caddyContainer = yield* CaddyContainer;
        const engine = yield* Engine;
        yield* comesBackAfter(caddyContainer.keepRunning);
        const removed = yield* gatewayContainer;
        // A `docker rm -f`.
        yield* comesBackAfter(engine.removeContainer(removed.id, { force: true }));
        const recreated = yield* gatewayContainer;
        assert.notStrictEqual(recreated.id, removed.id);
        const bodies = yield* gatewayBodies;
        assert.lengthOf(bodies, 2);
        const volumes = yield* engine.listVolumes({ [Label.kind]: "gateway-volume" });
        assert.lengthOf(volumes, 2);
      }).pipe(Effect.scoped, managed),
    ),
  );

  it.effect("leaves a gateway alloco stopped alone until asked to run it", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const caddyContainer = yield* CaddyContainer;
        yield* comesBackAfter(caddyContainer.keepRunning);
        const stopped = yield* caddyContainer.stop;
        assert.strictEqual(stopped.state, "stopped");
        yield* TestClock.adjust("1 minute");
        const still = yield* caddyContainer.status;
        assert.strictEqual(still.state, "stopped");
        yield* comesBackAfter(caddyContainer.ensureRunning.pipe(Effect.asVoid));
      }).pipe(Effect.scoped, managed),
    ),
  );

  it.effect("watches the gateway before its first heal", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const caddyContainer = yield* CaddyContainer;
        const control = yield* FakeEngineControl;
        // The node subscribed at boot already: only what the runtime does from here counts.
        const booted = (yield* control.calls).length;
        yield* comesBackAfter(caddyContainer.keepRunning);
        const calls = (yield* control.calls).slice(booted);
        // `comesBackAfter` opens the first subscription; the runtime's is the next one.
        const watched = calls.indexOf("events", calls.indexOf("events") + 1);
        assert.isAtLeast(watched, 0);
        assert.isBelow(watched, calls.indexOf("create container"));
      }).pipe(Effect.scoped, managed),
    ),
  );

  it.effect("heals a gateway that ends without a death the watch hears, unless stopped", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const caddyContainer = yield* CaddyContainer;
        const control = yield* FakeEngineControl;
        yield* comesBackAfter(caddyContainer.keepRunning);
        const { id } = yield* gatewayContainer;
        yield* comesBackAfter(
          control.exitUnseen(id).pipe(Effect.andThen(TestClock.adjust("30 seconds"))),
        );
        const same = yield* gatewayContainer;
        assert.strictEqual(same.id, id);

        yield* caddyContainer.stop;
        yield* caddyContainer.ensureRunning.pipe(Effect.andThen(caddyContainer.stop));
        yield* control.exitUnseen(id).pipe(Effect.ignore);
        yield* TestClock.adjust("2 minutes");
        const still = yield* caddyContainer.status;
        assert.strictEqual(still.state, "stopped");
      }).pipe(Effect.scoped, managed),
    ),
  );

  it.effect("stops bringing the gateway back once its scope closes", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const caddyContainer = yield* CaddyContainer;
        const engine = yield* Engine;
        yield* comesBackAfter(caddyContainer.keepRunning).pipe(Effect.scoped);
        const { id } = yield* gatewayContainer;
        yield* engine.stopContainer(id);
        yield* TestClock.adjust("1 minute");
        const down = yield* caddyContainer.status;
        assert.strictEqual(down.state, "stopped");
      }).pipe(managed),
    ),
  );

  it.effect("pushes the whole config again whenever the engine restarts the gateway", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const caddyContainer = yield* CaddyContainer;
        const engine = yield* Engine;
        const caddy = yield* FakeCaddyControl;
        yield* comesBackAfter(caddyContainer.keepRunning);
        const { id } = yield* gatewayContainer;

        // After a daemon reconnect, a start arriving during the reconnect resync is still caught.
        const engineControl = yield* FakeEngineControl;
        // Caddy lost its config too, so the reconnect resync has a load to make, held here.
        yield* caddy.restart;
        yield* caddy.hold;
        yield* engineControl.restartDaemon();
        yield* TestClock.adjust("5 seconds");
        yield* caddy.nextStart;
        yield* engine.stopContainer(id);
        yield* caddy.restart;
        const beforeGapStart = yield* appliedCount;
        yield* engine.startContainer(id);
        yield* caddy.release;
        yield* reloadedSince(beforeGapStart);
      }).pipe(Effect.scoped, managed),
    ),
  );

  it("reports a gateway the engine is waiting to restart as restarting", () => {
    const state = (status: string, running: boolean) =>
      inspectedStateOf({
        status,
        running,
        paused: false,
        oomKilled: false,
        exitCode: 1,
        startedAt: null,
        finishedAt: null,
        pid: 0,
        health: null,
      });
    assert.strictEqual(state("restarting", true), "restarting");
    assert.strictEqual(state("running", true), "running");
    assert.strictEqual(state("exited", false), "stopped");
  });

  it.effect("reports an engine that does not answer, and an unmanaged node", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const control = yield* FakeEngineControl;
        yield* control.disconnect;
        const offline = yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.status),
        );
        assert.strictEqual(offline.state, "engine_offline");
        yield* control.reconnect;
        const missing = yield* managed(
          Effect.flatMap(CaddyContainer, (caddyContainer) => caddyContainer.status),
        );
        assert.strictEqual(missing.state, "missing");
        const unmanaged = yield* Effect.flatMap(
          CaddyContainer,
          (caddyContainer) => caddyContainer.ensureRunning,
        ).pipe(Effect.provide(TestSystem.layer()));
        assert.strictEqual(unmanaged.state, "unmanaged");
      }),
    ),
  );

  it("binds the admin socket's directory and the log directory at the node's paths", () => {
    const options = {
      image: GATEWAY_IMAGE,
      adminSocket: "/run/alloco/gateway/admin.sock",
      logDir: "/var/log/alloco/gateway",
    };
    const spec = specOf("ins1", options);
    assert.strictEqual(spec.name, "alloco.ins1.gateway");
    assert.deepStrictEqual(
      Arr.filter(spec.mounts ?? [], (mount) => mount.type === "folder"),
      [
        { type: "folder", source: "/run/alloco/gateway", target: "/run/alloco/gateway" },
        { type: "folder", source: "/var/log/alloco/gateway", target: "/var/log/alloco/gateway" },
      ],
    );
    // The installed node sees them through its own binds: the engine needs where they are on the host.
    const installed = specOf("ins1", {
      ...options,
      sources: { socketDir: "/srv/alloco/run/gateway", logDir: "/srv/alloco/logs/gateway" },
    });
    assert.deepStrictEqual(
      Arr.filter(installed.mounts ?? [], (mount) => mount.type === "folder"),
      [
        { type: "folder", source: "/srv/alloco/run/gateway", target: "/run/alloco/gateway" },
        { type: "folder", source: "/srv/alloco/logs/gateway", target: "/var/log/alloco/gateway" },
      ],
    );
  });
});
