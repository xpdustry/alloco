import { Catalog, FileMode, type Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { as, jsonText } from "#api/TestHttp.ts";
import { Builds } from "#builds/Builds.ts";
import { Engine } from "#engine/Engine.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import type { Resolved } from "#engine/Policy.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  booted,
  created,
  decodeAccepted,
  edited,
  type Node,
  setUp,
  unitNamed,
} from "./TestNode.ts";

/** An image like a real non-root one: `USER appuser`, its account in its own user database. */
const NAMED = "ghcr.io/acme/named:1";
const PASSWD = "root:x:0:0:root:/root:/bin/sh\nappuser:x:1001:1001::/app:/sbin/nologin\n";
const GROUP = "root:x:0:\nappgroup:x:1001:\nstaff:x:2000:appuser\n";

/** Uid 1001's first account is in group 2000: Docker runs a bare `USER 1001` there. */
const PASSWD_SVC = [
  "root:x:0:0:root:/root:/bin/sh",
  "svc:x:1001:2000::/srv:/sbin/nologin",
  "alias:x:1001:3000::/srv:/sbin/nologin",
  "",
].join("\n");
/** An account whose primary group is root's. */
const PASSWD_WHEEL = "root:x:0:0:root:/root:/bin/sh\nwheelie:x:1002:0::/:/bin/sh\n";

const withImage = Effect.fn("withImage")(function* (ref: string, user: string, passwd = PASSWD) {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(ref, { user });
  yield* control.setImageFile(ref, "/etc/passwd", passwd);
  yield* control.setImageFile(ref, "/etc/group", GROUP);
});

const MOVED = `sha256:${"f".repeat(64)}`;

/** The digest the engine pins `ref` by now. */
const pinnedDigest = (ref: string) =>
  Effect.flatMap(Engine, (engine) =>
    Effect.map(Effect.orDie(engine.inspectImage(ref)), (found) => found.repoDigests[0]),
  );

/** The image each seed worker so far copied from, in order. */
const seedSources = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(control.created, (created) =>
    Arr.flatMap(created, ({ resolved }) =>
      resolved.process.cmd?.[0] === "seed"
        ? Arr.filterMap(resolved.mounts, (mount) =>
            mount.kind === "image" ? Result.succeed(mount.source) : Result.failVoid,
          )
        : [],
    ),
  ),
);

/** What a volume's preparation recorded so far. */
const preparationOf = (volume: Ids.VolumeId) =>
  Effect.flatMap(ReadDb, (readDb) =>
    Effect.map(readDb.read(fetchVolume(volume)), (found) => found.allocation?.preparation),
  );

/** Fails the first `job` worker. */
const failingOnce = (job: string) => {
  let failed = false;
  return (resolved: Resolved) =>
    Effect.sync(() => {
      if (failed || resolved.process.cmd?.[0] !== job) return Option.none();
      failed = true;
      return Option.some({ exitCode: 1, logs: "" });
    });
};

/** The image digest an app's recorded process runs. */
const digestOf = (node: Node, name: string) =>
  Effect.map(unitNamed(node, name), (unit) =>
    Option.getOrUndefined(Option.map(unit, (found) => found.config?.process?.imageDigest)),
  );

/** A volume made over `/v1` without an owner: the first server to mount it makes it its own. */
const unownedVolume = (node: Node, name: string) =>
  node
    .send(`/v1/projects/${node.project.id}/volumes`, {
      method: "POST",
      cookie: node.cookie,
      json: { name, capBytes: 64 * 1024 * 1024 },
    })
    .pipe(Effect.flatMap((sent) => as(Runtime.Volume)(sent.json)));

const volumeOf = (node: Node, id: Ids.VolumeId) =>
  node.send(`/v1/volumes/${id}`, { cookie: node.cookie }).pipe(
    Effect.flatMap((sent) => as(Runtime.VolumeSnapshot)(sent.json)),
    Effect.map((snapshot) => snapshot.volume),
  );

const app = (
  name: string,
  image: string,
  mounts: ReadonlyArray<{ readonly volumeId: Ids.VolumeId; readonly target: string }> = [],
  user?: { readonly uid: number; readonly gid: number },
) => ({
  name,
  kind: "app",
  process: { image, ...(user === undefined ? {} : { user }) },
  mounts,
});

/** The user an app's recorded process runs as. */
const userOf = (node: Node, name: string) =>
  Effect.map(unitNamed(node, name), (unit) =>
    Option.getOrUndefined(Option.map(unit, (found) => found.config?.process?.runsAs)),
  );

/** Answers why `operationId`, read back over HTTP, failed. */
const failure = Effect.fn("failure")(function* (node: Node, operationId: Ids.OperationId) {
  const read = yield* node.send(`/v1/operations/${operationId}`, { cookie: node.cookie });
  const { operation } = yield* as(Runtime.OperationSnapshot)(read.json);
  assert.strictEqual(operation.state, "failed");
  return operation.error ?? "";
});

/** Creates a server directly whose operation must fail, and answers why. */
const failedCreate = Effect.fn("failedCreate")(function* (node: Node, json: unknown) {
  const ended = yield* createdDirectly(node, json);
  return yield* failure(node, ended.id);
});

/** Creates a server directly and answers its operation once it ended. */
const createdDirectly = Effect.fn("createdDirectly")(function* (node: Node, json: unknown) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/units`, {
    method: "POST",
    cookie: node.cookie,
    json,
  });
  const said = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 201, said);
  const { operationId } = yield* as(Catalog.UnitChange)(sent.json);
  const started = yield* Effect.fromNullishOr(operationId);
  return yield* (yield* OperationRunner).awaitOperation(started);
});

/** Edits `unit` from the revision it was read at, and answers the operation that follows, if any. */
const edit = Effect.fn("edit")(function* (
  node: Node,
  unit: Catalog.Unit,
  json: Readonly<Record<string, unknown>>,
) {
  const sent = yield* node.send(`/v1/units/${unit.id}`, {
    method: "PATCH",
    cookie: node.cookie,
    json: { revision: unit.revision, ...json },
  });
  const sentBody = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, sentBody);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  return change.operationId;
});

/** Every helper or worker command run so far, in order. */
const helperCommands = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(control.created, (created) =>
    Arr.map(
      Arr.filter(created, ({ resolved }) => resolved.labels[Label.kind] === "helper"),
      ({ resolved }) => resolved.process.cmd ?? [],
    ),
  ),
);

const resolveJobs = Effect.map(
  helperCommands,
  Arr.filter((cmd) => cmd[0] === "resolve-user"),
);

layer(TestStore.platform, { buildPerTest: true })("image users and first-mount owners", (it) => {
  it.effect("resolves a built image's user from the build's own image, not its tag", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        const started = yield* node.send(`/v1/projects/${node.project.id}/builds`, {
          method: "POST",
          cookie: node.cookie,
          json: { repository: "https://github.com/acme/app", ref: "main" },
        });
        const accepted = yield* decodeAccepted(started.json);
        const built = yield* (yield* OperationRunner).awaitOperation(accepted.operationId);
        assert.strictEqual(built.state, "done", built.error ?? "");
        const { builds: value } = (yield* (yield* Builds).list(node.admin, node.project.id, {
          limit: 50,
        })).value;
        const build = value[0];
        if (build?.imageId == null) return yield* Effect.die("no built image");
        // The build's image runs as 1234; whatever its tag names now runs as 4000.
        const image = yield* Effect.orDie((yield* Engine).inspectImage(build.imageId));
        yield* control.addImage(build.imageId, { ...image, user: "1234:1234" });
        yield* control.addImage(`alloco.local/build:${build.id}`, {
          user: "4000:4000",
          id: MOVED,
          repoDigests: [],
        });
        yield* created(node, { name: "built", kind: "app", process: { buildId: build.id } });
        const runsAs = yield* userOf(node, "built");
        assert.deepStrictEqual(runsAs, { uid: 1234, gid: 1234 });
        const digest = yield* digestOf(node, "built");
        assert.strictEqual(digest, build.imageId);
      }),
    ),
  );

  it.effect("seeds again a volume whose seed a failed mount change left halfway", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withImage(NAMED, "appuser");
        const control = yield* FakeEngine.FakeEngineControl;
        const pinned = yield* pinnedDigest(NAMED);
        if (pinned === undefined) return yield* Effect.die("no digest");
        yield* control.setArchive(pinned, "/app/data", {
          stat: {
            name: "data",
            size: 4096,
            kind: "directory",
            mode: FileMode.fromStat(0o750),
            mtime: "",
            linkTarget: "",
          },
          chunks: [new TextEncoder().encode("tar")],
        });
        const web = yield* created(node, app("web", NAMED));
        yield* control.declareVolumes(pinned, ["/app/data"]);
        const data = yield* unownedVolume(node, "data");
        const mounts = [{ volumeId: data.id, target: "/app/data" }];
        const attach = yield* edit(node, web, { mounts });
        // The seed stops before anything destructive: the edit's operation fails by itself.
        const operationRunner = yield* OperationRunner;
        const attached = yield* Effect.flatMap(
          Effect.fromNullishOr(attach),
          operationRunner.awaitOperation,
        );
        assert.strictEqual(attached.state, "failed");
        const left = yield* preparationOf(data.id);
        assert.strictEqual(left?.seed, "started");
        assert.notStrictEqual(left?.handOver, true);

        // What a person sends next, the same mounts, seeds it again before handing it over.
        yield* edited(node, web.id, { mounts });
        const prepared = yield* preparationOf(data.id);
        assert.strictEqual(prepared?.seed, "done");
        assert.strictEqual(prepared?.handOver, true);
        const sources = yield* seedSources;
        assert.deepStrictEqual(sources, [pinned, pinned]);
      }),
      { onHelper: failingOnce("seed") },
    ),
  );

  it.effect("re-resolves a server switched from a named user to its image's", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withImage(NAMED, "appuser");
        const pinned = yield* created(node, app("pinned", NAMED, [], { uid: 3000, gid: 3000 }));
        const auto = yield* edited(node, pinned.id, { process: { user: null } });
        const runsAs = yield* userOf(node, "pinned");
        assert.deepStrictEqual(runsAs, { uid: 1001, gid: 1001 });

        // Its image's user now: naming none again runs nothing.
        const again = yield* edit(node, auto, { process: { image: NAMED, user: null } });
        assert.isNull(again, "an unchanged process starts no operation");
        const resolved = yield* resolveJobs;
        assert.lengthOf(resolved, 1);
      }),
    ),
  );

  it.effect("refuses a named user change over a volume the server keeps that is not theirs", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withImage(NAMED, "appuser");
        const data = yield* unownedVolume(node, "data");
        const keeper = yield* created(
          node,
          app("keeper", NAMED, [{ volumeId: data.id, target: "/app/data" }], {
            uid: 3000,
            gid: 3000,
          }),
        );
        const sent = yield* node.send(`/v1/units/${keeper.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: {
            revision: keeper.revision,
            process: { image: NAMED, user: { uid: 4000, gid: 4000 } },
          },
        });
        const said = yield* jsonText(sent.json);
        assert.strictEqual(sent.status, 422, said);
        assert.include(said, "belongs to 3000:3000");
        const runsAs = yield* userOf(node, "keeper");
        assert.deepStrictEqual(runsAs, { uid: 3000, gid: 3000 });
      }),
    ),
  );

  it.effect("refuses an image's user over a volume another user already owns", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withImage(NAMED, "appuser");
        const owned = yield* node
          .send(`/v1/projects/${node.project.id}/volumes`, {
            method: "POST",
            cookie: node.cookie,
            json: { name: "owned", capBytes: 64 * 1024 * 1024, ownerUid: 2000, ownerGid: 2000 },
          })
          .pipe(Effect.flatMap((sent) => as(Runtime.Volume)(sent.json)));
        // The image's user is not known yet when asked: pinning the image checks it.
        const error = yield* failedCreate(
          node,
          app("nohorny", NAMED, [{ volumeId: owned.id, target: "/app/data" }]),
        );
        assert.include(error, "belongs to 2000:2000");
        assert.include(error, "runs as 1001:1001");
        const unit = yield* unitNamed(node, "nohorny");
        assert.isTrue(Option.isNone(unit), "the create is undone whole");
        const after = yield* volumeOf(node, owned.id);
        assert.deepStrictEqual([after.ownerUid, after.ownerGid], [2000, 2000]);
      }),
    ),
  );

  it.effect("resolves numeric and root users without a worker, and refuses unknown names", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const cases = [
          ["ids", "1001:2000", { uid: 1001, gid: 2000 }],
          ["root", "root", { uid: 10_000, gid: 10_000 }],
          ["zero", "0:0", { uid: 10_000, gid: 10_000 }],
          ["none", "", { uid: 10_000, gid: 10_000 }],
          ["rootgroup", "0:1000", { uid: 10_000, gid: 10_000 }],
          ["rootnamed", "root:appgroup", { uid: 10_000, gid: 10_000 }],
          // Root's group is never anyone's: the uid keeps what the image gave it.
          ["wheel", "1001:0", { uid: 1001, gid: 10_000 }],
        ] as const;
        for (const [name, user, expected] of cases) {
          yield* withImage(`ghcr.io/acme/${name}:1`, user);
          yield* created(node, app(name, `ghcr.io/acme/${name}:1`));
          const runsAs = yield* userOf(node, name);
          assert.deepStrictEqual(runsAs, expected, user);
        }
        const resolved = yield* resolveJobs;
        assert.lengthOf(resolved, 0);

        // A bare uid runs in its account's primary group, or its own number's without one.
        const bare = [
          ["svc", "1001", PASSWD_SVC, { uid: 1001, gid: 2000 }],
          ["svccolon", "1001:", PASSWD_SVC, { uid: 1001, gid: 2000 }],
          ["lone", "1001", "root:x:0:0:root:/root:/bin/sh\n", { uid: 1001, gid: 1001 }],
          ["lonecolon", "1001:", "", { uid: 1001, gid: 1001 }],
          ["wheelie", "wheelie", PASSWD_WHEEL, { uid: 1002, gid: 10_000 }],
          ["wheelid", "1002", PASSWD_WHEEL, { uid: 1002, gid: 10_000 }],
        ] as const;
        for (const [name, user, passwd, expected] of bare) {
          yield* withImage(`ghcr.io/acme/${name}:1`, user, passwd);
          yield* created(node, app(name, `ghcr.io/acme/${name}:1`));
          const runsAs = yield* userOf(node, name);
          assert.deepStrictEqual(runsAs, expected, `${name}: ${user}`);
        }
        const resolvedJobs = yield* resolveJobs;
        assert.lengthOf(resolvedJobs, bare.length);

        yield* withImage("ghcr.io/acme/group:1", "1001:staff");
        yield* created(node, app("group", "ghcr.io/acme/group:1"));
        const grouping = yield* userOf(node, "group");
        assert.deepStrictEqual(grouping, { uid: 1001, gid: 2000 });

        yield* withImage("ghcr.io/acme/ghost:1", "ghost");
        const error = yield* failedCreate(node, app("ghost", "ghcr.io/acme/ghost:1"));
        assert.include(error, "names no user ghost");
        assert.include(error, "explicit numeric uid and gid");
        const unit = yield* unitNamed(node, "ghost");
        assert.isTrue(Option.isNone(unit), "the create is undone whole");
      }),
    ),
  );

  it.effect("keeps an explicit user, and an unchanged image's resolved one on an edit", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withImage(NAMED, "appuser");
        yield* created(node, app("pinned", NAMED, [], { uid: 3000, gid: 3000 }));
        const auto = yield* created(node, app("auto", NAMED));
        const pinned = yield* userOf(node, "pinned");
        assert.deepStrictEqual(pinned, { uid: 3000, gid: 3000 });
        const resolved = yield* userOf(node, "auto");
        assert.deepStrictEqual(resolved, { uid: 1001, gid: 1001 });

        const unchanged = yield* edit(node, auto, { process: { image: NAMED } });
        assert.isNull(unchanged, "an unchanged process starts no operation");
        const kept = yield* userOf(node, "auto");
        assert.deepStrictEqual(kept, { uid: 1001, gid: 1001 });
        const jobs = yield* resolveJobs;
        assert.lengthOf(jobs, 1, "the image's user is not resolved again");
      }),
    ),
  );

  it.effect("refuses a volume naming only half of its owner", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const sent = yield* node.send(`/v1/projects/${node.project.id}/volumes`, {
          method: "POST",
          cookie: node.cookie,
          json: { name: "half", capBytes: 64 * 1024 * 1024, ownerUid: 1000 },
        });
        assert.strictEqual(sent.status, 400);
        const listed = yield* node
          .send(`/v1/projects/${node.project.id}/volumes`, { cookie: node.cookie })
          .pipe(Effect.flatMap((read) => as(Runtime.VolumeList)(read.json)));
        assert.isFalse(Arr.some(listed.volumes, (volume) => volume.name === "half"));
      }),
    ),
  );

  it.effect("runs a server created directly as its image's user, its volumes made theirs", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* withImage(NAMED, "appuser");
        const data = yield* unownedVolume(node, "data");
        const made = yield* createdDirectly(node, {
          name: "nohorny",
          kind: "app",
          process: { image: NAMED },
          mounts: [
            { volumeId: data.id, target: "/app/data" },
            { create: { name: "fresh", capBytes: 64 * 1024 * 1024 }, target: "/app/fresh" },
          ],
          start: true,
        });
        assert.strictEqual(made.state, "done", made.error ?? "");
        const runsAs = yield* userOf(node, "nohorny");
        assert.deepStrictEqual(runsAs, { uid: 1001, gid: 1001 });
        const unit = yield* Effect.flatMap(unitNamed(node, "nohorny"), Effect.fromOption);
        assert.strictEqual(unit.observedState, "running");
        const mounts = unit.config?.mounts ?? [];
        const owners = yield* Effect.forEach(
          mounts,
          (mount) =>
            Effect.map(
              volumeOf(node, mount.volumeId),
              (volume) => `${volume.name} ${volume.ownerUid}:${volume.ownerGid}`,
            ),
          { concurrency: 1 },
        );
        assert.sameMembers(owners, ["data 1001:1001", "fresh 1001:1001"]);
        const fresh = yield* Effect.fromOption(
          Arr.findFirst(mounts, (mount) => mount.target === "/app/fresh"),
        );
        const preparation = yield* preparationOf(fresh.volumeId);
        assert.isTrue(VolumeProvisioner.isPrepared(preparation ?? {}));
        const adopted = yield* volumeOf(node, data.id);
        assert.isAbove(adopted.revision, data.revision);
        const commands = yield* helperCommands;
        assert.deepInclude(commands, ["chown", "-R", "-h", "1001:1001", "/v"]);
        const resolved = yield* resolveJobs;
        assert.lengthOf(resolved, 1);

        // Owned now: someone else is refused, explicitly in the request...
        const explicit = yield* node.send(`/v1/projects/${node.project.id}/units`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            name: "other",
            kind: "app",
            process: { image: NAMED, user: { uid: 2000, gid: 2000 } },
            mounts: [{ volumeId: data.id, target: "/srv" }],
          },
        });
        assert.strictEqual(explicit.status, 422);
        const refusal = yield* jsonText(explicit.json);
        assert.include(refusal, "belongs to 1001:1001");
        const other = yield* unitNamed(node, "other");
        assert.isTrue(Option.isNone(other));

        // ...and from its image's user once the image is pinned, which refuses its process.
        yield* withImage("ghcr.io/acme/staff:1", "2000:2000");
        const staff = yield* createdDirectly(node, {
          name: "staff",
          kind: "app",
          process: { image: "ghcr.io/acme/staff:1" },
          mounts: [{ volumeId: data.id, target: "/srv" }],
        });
        assert.strictEqual(staff.state, "failed");
        assert.include(staff.error ?? "", "belongs to 1001:1001");
        assert.include(staff.error ?? "", "runs as 2000:2000");
        const still = yield* volumeOf(node, data.id);
        assert.deepStrictEqual([still.ownerUid, still.ownerGid], [1001, 1001]);
        const unpinned = yield* unitNamed(node, "staff");
        assert.isTrue(Option.isNone(unpinned), "the create is undone whole");
      }),
    ),
  );
});
