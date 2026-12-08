/**
 * A managed file rendered into a volume holds the server's secrets (a game's `rcon.password`),
 * and a plaintext secret goes only to a person who may edit the server's settings, never to a
 * token. One table, every Files route that hands over a volume's bytes or could hand them over
 * later (read, list, archive, extract, move, delete, save, upload), every kind of caller.
 */
import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Variables } from "#catalog/Variables.ts";
import * as CatalogVariables from "#catalog/Variables.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import * as EventBus from "#events/EventBus.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Files from "./Files.ts";
import { versionOf } from "./files/PathAccess.ts";
import * as FileSteps from "./files/WorkerSteps.ts";
import { ManagedFiles, managedPathsIn } from "./ManagedFiles.ts";
import * as StorageLayer from "./StorageLayer.ts";
import * as TestFiles from "./TestFiles.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as VolumeRows from "./VolumeRows.ts";
import * as Volumes from "./Volumes.ts";

const MiB = 1024 * 1024;
const VOLUMES = "/srv/alloco/volumes";
const WORKER = "alloco/alloco:1";
const BUILTINS = { server: "paper", project: "games", domain: null, url: null, ports: {} };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const zone = (directory: string) =>
  Files.layer({ volumesDir: VOLUMES, workerImage: WORKER }).pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.gen(function* () {
          const provisioner = yield* VolumeProvisioner.VolumeProvisioner;
          const helpers = yield* FileSteps.steps;
          return { steps: { ...provisioner.steps, ...helpers } };
        }),
      ),
    ),
    Layer.provideMerge(QuotaGuard.settled(true)),
    Layer.provideMerge(StorageLayer.layer({ volumesDir: VOLUMES, managedDir: "/srv/managed" })),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(CatalogVariables.layer),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory)),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(
      TestOps.scriptedWorkers(() =>
        Effect.succeed({ exitCode: 0, logs: 'alloco-result {"status":"ok"}\n' }),
      ),
    ),
    Layer.provideMerge(FakeHost.layer),
  );

const SECRET_FILE = "/data/cfg/server.properties";
const RENDERED = "rcon.password=hunter2\n";

/**
 * A node where `paper` mounts a volume at `/data` and manages `server.properties` there from a
 * template holding its RCON password, a secret, and a literal `motd.txt`, both rendered.
 */
const onNode = Effect.fn("onNode")(function* <A, E, R>(
  test: (scene: {
    readonly org: Ids.OrgId;
    readonly admin: Principal;
    readonly project: Ids.ProjectId;
    readonly unit: Ids.UnitId;
    readonly volume: VolumeRows.VolumeRecord;
    readonly callers: Readonly<Record<Caller, Principal>>;
  }) => Effect.Effect<A, E, R>,
) {
  const directory = yield* TestStore.dataDir;
  return yield* Effect.gen(function* () {
    const { admin, org } = yield* TestAccess.bootstrapped;
    const project = yield* TestAccess.project(org, "games");
    const unit = yield* TestAccess.unit(project, "paper");
    const commits = yield* CommitCoordinator;
    yield* commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(
          sql`UPDATE organisation SET budget_disk_bytes = ${1024 * MiB} WHERE id = ${org}`,
          {
            result: undefined,
          },
        ),
      ),
    );
    yield* Effect.flatMap(FakeEngineControl, (control) => control.addImage(WORKER));
    const volumes = yield* Volumes.Volumes;
    const created = yield* volumes.create(admin, project, {
      name: "world",
      capBytes: 64 * MiB,
      ownerUid: 1000,
      ownerGid: 1000,
    });
    const operationRunner = yield* OperationRunner;
    const preparing = yield* VolumeProvisioner.prepare(admin, created, { workerImage: WORKER });
    yield* operationRunner.awaitOperation(preparing);
    yield* commits.commit(
      Effect.map(
        VolumeMounts.attachMount({
          unitId: unit,
          volumeId: created.id,
          target: "/data",
          readOnly: false,
          user: { uid: 1000, gid: 1000 },
          shareGroupGid: null,
        }),
        (result) => ({ result }),
      ),
    );
    const variables = yield* Variables;
    yield* variables.edit(admin, { kind: "unit", id: unit }, [
      { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
    ]);
    const managed = yield* ManagedFiles;
    yield* managed.create(admin, unit, {
      target: SECRET_FILE,
      content: "rcon.password={{RCON_PASSWORD}}\n",
      templated: true,
    });
    yield* managed.create(admin, unit, { target: "/data/motd.txt", content: "hello\n" });
    yield* managed.writeIntoVolumes(unit, { builtins: BUILTINS });
    const scope = Access.orgScope(org);
    const person = (name: string, role: Ids.RoleId) =>
      Effect.map(TestAccess.join(admin, name, scope, role), (joined) => joined.principal);
    const token = (role: Ids.RoleId) => TestAccess.agent(admin, [{ scope, roleId: role }]);
    const callers: Record<Caller, Principal> = {
      "viewer token": yield* token(Access.VIEWER_ROLE_ID),
      "viewer person": yield* person("vera", Access.VIEWER_ROLE_ID),
      "operator token": yield* token(Access.OPERATOR_ROLE_ID),
      "operator person": yield* person("otto", Access.OPERATOR_ROLE_ID),
      "owner token": yield* token(Access.OWNER_ROLE_ID),
      "owner person": yield* person("olga", Access.OWNER_ROLE_ID),
    };
    const volume = yield* (yield* ReadDb).read(VolumeRows.fetchVolume(created.id));
    return yield* test({ org, admin, project, unit, volume, callers });
  }).pipe(TestStore.boot(zone(directory)));
});

const CALLERS = [
  "viewer token",
  "viewer person",
  "operator token",
  "operator person",
  "owner token",
  "owner person",
] as const;
type Caller = (typeof CALLERS)[number];

/** What a call ended as, in a word: refused calls by their refusal. */
const outcomeOf = <A, E extends { readonly _tag: string }, R>(
  call: Effect.Effect<A, E, R>,
  seen: (value: A) => string,
) =>
  call.pipe(
    Effect.map(seen),
    Effect.catch((error) => Effect.succeed(error._tag)),
  );

const jobArgs = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ exclude: Schema.Array(Schema.String) })),
);

/** What the last archive worker was told to leave out. */
const lastExclusions = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.map(control.created, (created) => {
    const last = Arr.findLast(
      created,
      ({ body }) => body.Cmd?.[0] === "compress" || body.Cmd?.[0] === "extract",
    );
    if (last._tag === "None") return "no job";
    const args = jobArgs(last.value.body.Cmd?.[1]);
    return args._tag === "Some" && args.value.exclude.includes("cfg/server.properties")
      ? "left out"
      : "packed";
  }),
);

layer(TestStore.platform, { buildPerTest: true })("managed secrets in volumes", (it) => {
  it.effect("reach no token and no one without the server's settings, through every route", () =>
    onNode(({ unit, volume, callers }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const managed = yield* ManagedFiles;
        const host = yield* FakeHostControl;
        const owner = callers["owner person"];
        let spare = 0;
        const directory = volume.allocation?.directory ?? "";
        const rendered = yield* host.entry(`${directory}/cfg/server.properties`);
        assert.strictEqual(
          rendered?.type === "file" ? decoder.decode(rendered.content) : undefined,
          RENDERED,
        );
        // The one source of truth: what backups leave out is what Files guards.
        const excluded = yield* (yield* ReadDb).read(managedPathsIn(volume.id));
        assert.deepStrictEqual(excluded, ["cfg/server.properties", "motd.txt"]);
        yield* files.writeFile(callers["owner person"], unit, "/data/in.tar", encoder.encode("t"));

        const routes: ReadonlyArray<
          readonly [string, (caller: Principal) => Effect.Effect<string, never, FakeEngineControl>]
        > = [
          [
            "read",
            (caller) =>
              outcomeOf(files.readFile(caller, unit, SECRET_FILE), (read) =>
                decoder.decode(read.content).includes("hunter2") ? "secret" : "other bytes",
              ),
          ],
          [
            "list",
            (caller) =>
              outcomeOf(files.listDir(caller, unit, "/data/cfg"), (listing) => {
                const entry = listing.entries.find((each) => each.name === "server.properties");
                return `${entry?.managed ?? "unmarked"} ${entry?.size ?? -1}`;
              }),
          ],
          [
            "read literal",
            (caller) =>
              outcomeOf(files.readFile(caller, unit, "/data/motd.txt"), (read) =>
                decoder.decode(read.content),
              ),
          ],
          [
            "compress",
            (caller) =>
              outcomeOf(
                files
                  .compressArchive(caller, unit, "/data/cfg", "/data/cfg.tgz", true)
                  .pipe(Effect.andThen(lastExclusions)),
                (left) => left,
              ),
          ],
          [
            "extract",
            (caller) =>
              outcomeOf(
                files
                  .extractArchive(caller, unit, "/data/in.tar", "/data", true)
                  .pipe(Effect.andThen(lastExclusions)),
                (left) => left,
              ),
          ],
          [
            "move folder",
            (caller) =>
              outcomeOf(files.rename(caller, unit, "/data/cfg", "/data/elsewhere"), () => "moved"),
          ],
          [
            "delete",
            (caller) => outcomeOf(files.remove(caller, unit, "/data/cfg"), () => "deleted"),
          ],
          [
            "save over",
            (caller) =>
              outcomeOf(
                files.writeFile(caller, unit, SECRET_FILE, encoder.encode("x"), undefined, {
                  // Whether this guess is right must not show: a stale version answers differently.
                  ifMatch: versionOf(encoder.encode(RENDERED)),
                }),
                () => "saved",
              ),
          ],
          [
            "upload over",
            (caller) =>
              outcomeOf(files.createUpload(caller, unit, SECRET_FILE, 1), () => "uploading"),
          ],
          [
            "move onto",
            (caller) =>
              Effect.gen(function* () {
                spare += 1;
                const from = `/data/spare-${spare}.txt`;
                yield* files.writeFile(owner, unit, from, encoder.encode("spare"));
                return yield* outcomeOf(
                  files.rename(caller, unit, from, SECRET_FILE),
                  () => "moved",
                );
              }).pipe(Effect.orDie),
          ],
          [
            // An upload begun before its path became managed lands only as a change there would.
            "complete upload",
            (caller) =>
              Effect.gen(function* () {
                spare += 1;
                const path = `/data/late-${spare}.txt`;
                const upload = yield* files.createUpload(owner, unit, path, 1);
                yield* files.appendChunk(owner, upload.id, 0, encoder.encode("u"));
                yield* managed.create(owner, unit, { target: path, content: "managed now\n" });
                yield* managed.writeIntoVolumes(unit, { builtins: BUILTINS });
                return yield* outcomeOf(files.completeUpload(caller, upload.id), () => "completed");
              }).pipe(Effect.orDie),
          ],
        ];
        const table: Record<string, Record<string, string>> = {};
        for (const [route, call] of routes) {
          table[route] = {};
          for (const caller of CALLERS) {
            // A change that went through is put back for the next caller.
            yield* managedBack(unit);
            table[route][caller] = yield* call(callers[caller]);
          }
        }
        const hidden = "hidden 0";
        const shown = `readable ${RENDERED.length}`;
        assert.deepStrictEqual(table, {
          read: row("Forbidden", "secret"),
          list: row(hidden, shown),
          // A literal file holds nothing the server's settings do not show its readers.
          "read literal": everyone("hello\n"),
          // Archives leave a managed file out for everyone: they are volume data. A token beyond
          // its grants asks its owner, and the job it asks for leaves the file out as well.
          compress: { ...readers, ...writers("left out") },
          extract: { ...readers, ...writers("left out") },
          "move folder": { ...row("Forbidden", "moved") },
          delete: { ...row("Forbidden", "deleted"), "owner token": "deleted" },
          "save over": { ...row("Forbidden", "saved"), "owner token": "saved" },
          "upload over": { ...row("Forbidden", "uploading"), "owner token": "uploading" },
          "move onto": { ...row("Forbidden", "moved"), "owner token": "moved" },
          // Checked before asking for approval, as every worker-backed change is: no approval
          // of a file write grants what the managed file needs.
          "complete upload": { ...row("Forbidden", "completed"), "owner token": "completed" },
        });
      }),
    ),
  );

  it.effect(
    "guard a template naming no secret, another server's mount, and a pending removal",
    () =>
      onNode(({ admin, project, unit, volume, callers }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const managed = yield* ManagedFiles;
          const host = yield* FakeHostControl;
          const commits = yield* CommitCoordinator;
          const owner = callers["owner person"];
          const directory = volume.allocation?.directory ?? "";
          const outcomes = (
            call: (caller: Principal) => Effect.Effect<string, never, FakeEngineControl>,
          ) =>
            Effect.map(
              Effect.forEach(CALLERS, (caller) => call(callers[caller]), { concurrency: 1 }),
              (seen) =>
                Object.fromEntries(Arr.map(CALLERS, (caller, index) => [caller, seen[index]])),
            );
          const table: Record<string, unknown> = {};
          let spare = 0;

          // 1. A template that names no secret: its rendering still takes the right that reveals one.
          yield* managed.create(owner, unit, {
            target: "/data/plain.tpl",
            content: "no variable at all\n",
            templated: true,
          });
          yield* managed.writeIntoVolumes(unit, { builtins: BUILTINS });
          table["read a template without a secret"] = yield* outcomes((caller) =>
            outcomeOf(files.readFile(caller, unit, "/data/plain.tpl"), () => "read"),
          );

          // 2. Another server mounting the same volume elsewhere: the same file under another path.
          const other = yield* TestAccess.unit(project, "proxy");
          yield* commits.commit(
            Effect.map(
              VolumeMounts.attachMount({
                unitId: other,
                volumeId: volume.id,
                target: "/srv",
                readOnly: false,
                user: { uid: 1000, gid: 1000 },
                shareGroupGid: null,
              }),
              (result) => ({ result }),
            ),
          );
          const ownerOfOther = (yield* TestAccess.join(
            admin,
            "pia",
            Access.unitScope(other),
            Access.OWNER_ROLE_ID,
          )).principal;
          const through = Effect.fn("through")(function* (caller: Principal, name: string) {
            const read = yield* outcomeOf(
              files.readFile(caller, other, "/srv/cfg/server.properties"),
              (found) => (decoder.decode(found.content).includes("hunter2") ? "secret" : "other"),
            );
            const listed = yield* outcomeOf(files.listDir(caller, other, "/srv/cfg"), (listing) => {
              const entry = listing.entries.find((each) => each.name === "server.properties");
              return `${entry?.managed ?? "unmarked"} ${entry?.size ?? -1}`;
            });
            const moved = yield* outcomeOf(
              files.rename(caller, other, "/srv/cfg", "/srv/elsewhere"),
              () => "moved",
            );
            const packed = yield* outcomeOf(
              files
                .compressArchive(caller, other, "/srv/cfg", "/srv/cfg.tgz", true)
                .pipe(Effect.andThen(lastExclusions)),
              (left) => left,
            );
            return [name, { read, listed, moved, packed }] as const;
          });
          table["through the other server's mount"] = Object.fromEntries([
            yield* through(ownerOfOther, "owner of the other server only"),
            yield* through(callers["operator person"], "operator person"),
            yield* through(owner, "owner person"),
          ]);
          yield* managedBack(unit);

          // 3. A secret path a change stopped managing and has not redacted yet: nobody's, on every
          // route.
          yield* files.writeFile(owner, unit, "/data/in.tar", encoder.encode("t"));
          yield* host.failWrites(directory, "EIO");
          const listed = yield* managed.list(owner, unit);
          const secret = listed.value.find((file) => file.target === SECRET_FILE);
          if (secret === undefined) return yield* Effect.die("the secret file is managed");
          yield* managed.delete(owner, unit, secret.id);
          yield* host.failWrites(directory, undefined);
          const pending = yield* TestAccess.select`SELECT rel_path FROM file_redaction ORDER BY 1`;
          const still = yield* host.entry(`${directory}/cfg/server.properties`);
          table["pending removal"] = {
            rows: pending,
            "on disk": still?.type === "file" ? decoder.decode(still.content) : null,
            read: yield* outcomes((caller) =>
              outcomeOf(files.readFile(caller, unit, SECRET_FILE), (read) =>
                decoder.decode(read.content).includes("hunter2") ? "secret" : "other bytes",
              ),
            ),
            list: yield* outcomes((caller) =>
              outcomeOf(files.listDir(caller, unit, "/data/cfg"), (listing) => {
                const entry = listing.entries.find((each) => each.name === "server.properties");
                return `${entry?.managed ?? "unmarked"} ${entry?.size ?? -1}`;
              }),
            ),
            "move folder": yield* outcomes((caller) =>
              outcomeOf(files.rename(caller, unit, "/data/cfg", "/data/elsewhere"), () => "moved"),
            ),
            compress: yield* outcomes((caller) =>
              outcomeOf(
                files
                  .compressArchive(caller, unit, "/data/cfg", "/data/cfg.tgz", true)
                  .pipe(Effect.andThen(lastExclusions)),
                (left) => left,
              ),
            ),
            extract: yield* outcomes((caller) =>
              outcomeOf(
                files
                  .extractArchive(caller, unit, "/data/in.tar", "/data", true)
                  .pipe(Effect.andThen(lastExclusions)),
                (left) => left,
              ),
            ),
            delete: yield* outcomes((caller) =>
              outcomeOf(files.remove(caller, unit, "/data/cfg"), () => "deleted"),
            ),
            "save over": yield* outcomes((caller) =>
              outcomeOf(
                files.writeFile(caller, unit, SECRET_FILE, encoder.encode("x")),
                () => "saved",
              ),
            ),
            "upload over": yield* outcomes((caller) =>
              outcomeOf(files.createUpload(caller, unit, SECRET_FILE, 1), () => "uploading"),
            ),
            "move onto": yield* outcomes((caller) =>
              Effect.gen(function* () {
                spare += 1;
                const from = `/data/spare-${spare}.txt`;
                yield* files.writeFile(owner, unit, from, encoder.encode("spare"));
                return yield* outcomeOf(
                  files.rename(caller, unit, from, SECRET_FILE),
                  () => "moved",
                );
              }).pipe(Effect.orDie),
            ),
          };

          const nobody = everyone("Forbidden");
          assert.deepStrictEqual(table, {
            "read a template without a secret": row("Forbidden", "read"),
            "through the other server's mount": {
              "owner of the other server only": {
                read: "Forbidden",
                listed: "hidden 0",
                moved: "Forbidden",
                packed: "left out",
              },
              "operator person": {
                read: "Forbidden",
                listed: "hidden 0",
                moved: "Forbidden",
                packed: "left out",
              },
              "owner person": {
                read: "secret",
                listed: `readable ${RENDERED.length}`,
                moved: "moved",
                packed: "left out",
              },
            },
            "pending removal": {
              rows: [["cfg/server.properties"]],
              "on disk": RENDERED,
              read: nobody,
              list: everyone("hidden 0"),
              "move folder": nobody,
              compress: { ...readers, ...writers("left out") },
              extract: { ...readers, ...writers("left out") },
              delete: nobody,
              "save over": nobody,
              "upload over": nobody,
              "move onto": nobody,
            },
          });
        }),
      ),
  );

  it.effect(
    "redact a dropped secret file in place, even one the server edited, and leave a plain one",
    () =>
      onNode(({ admin, unit, volume }) =>
        Effect.gen(function* () {
          const managed = yield* ManagedFiles;
          const host = yield* FakeHostControl;
          const variables = yield* Variables;
          const directory = volume.allocation?.directory ?? "";
          const content = (path: string) =>
            Effect.map(host.entry(`${directory}/${path}`), (entry) =>
              entry?.type === "file" ? decoder.decode(entry.content) : entry?.type,
            );
          yield* variables.edit(admin, { kind: "unit", id: unit }, [
            { op: "set", key: "LEVEL", kind: "value", value: "world" },
          ]);
          yield* managed.create(admin, unit, {
            target: "/data/cfg/db.env",
            content: "level={{LEVEL}}\npass={{RCON_PASSWORD}}\nhost={{ALLOCO_SERVER}}\n",
            templated: true,
          });
          yield* managed.create(admin, unit, {
            target: "/data/cfg/link.env",
            content: "pass={{RCON_PASSWORD}}\n",
            templated: true,
          });
          yield* managed.writeIntoVolumes(unit, { builtins: BUILTINS });
          // The server rewrote one with the secret still in it, and swapped another for a symlink.
          yield* host.addFile(
            `${directory}/cfg/server.properties`,
            encoder.encode("motd=edited\nrcon.password=hunter2\n"),
            { uid: hostUid(1000), gid: hostGid(1000) },
          );
          yield* host.removeEntry(`${directory}/cfg/link.env`);
          yield* host.addSymlink(`${directory}/cfg/link.env`, "/etc/passwd");

          const listed = yield* managed.list(admin, unit);
          for (const file of listed.value) yield* managed.delete(admin, unit, file.id);

          const server = yield* host.entry(`${directory}/cfg/server.properties`);
          assert.deepStrictEqual(
            {
              "server.properties": yield* content("cfg/server.properties"),
              "db.env": yield* content("cfg/db.env"),
              "link.env": yield* content("cfg/link.env"),
              "motd.txt": yield* content("motd.txt"),
              owner: server?.type === "file" ? [server.uid, server.gid] : undefined,
              rows: yield* TestAccess.select`SELECT rel_path FROM file_redaction`,
              guarded: yield* (yield* ReadDb).read(managedPathsIn(volume.id)),
            },
            {
              "server.properties": "rcon.password=<REDACTED_BY_ALLOCO>\n",
              // Plain variables are filled in; a built-in stays as the template wrote it.
              "db.env": "level=world\npass=<REDACTED_BY_ALLOCO>\nhost={{ALLOCO_SERVER}}\n",
              "link.env": "symlink",
              "motd.txt": "hello\n",
              owner: [hostUid(1000), hostGid(1000)],
              rows: [],
              guarded: [],
            },
          );
        }),
      ),
  );

  it.effect(
    "leaves an existing file untouched when an unstarted secret template is dropped, and still redacts a rendered secret after its variable is removed",
    () =>
      onNode(({ admin, unit, volume }) =>
        Effect.gen(function* () {
          const managed = yield* ManagedFiles;
          const host = yield* FakeHostControl;
          const variables = yield* Variables;
          const directory = volume.allocation?.directory ?? "";
          const content = (path: string) =>
            Effect.map(host.entry(`${directory}/${path}`), (entry) =>
              entry?.type === "file" ? decoder.decode(entry.content) : entry?.type,
            );

          // 1. Pre-existing user file at a path where a secret template is created, never started, and deleted.
          yield* host.addFile(
            `${directory}/cfg/existing.conf`,
            encoder.encode("my hand-edited config\n"),
            {
              uid: hostUid(1000),
              gid: hostGid(1000),
            },
          );
          const unstarted = yield* managed.create(admin, unit, {
            target: "/data/cfg/existing.conf",
            content: "secret={{RCON_PASSWORD}}\n",
            templated: true,
          });
          yield* managed.delete(admin, unit, unstarted.id);
          const existing = yield* content("cfg/existing.conf");
          assert.strictEqual(existing, "my hand-edited config\n");

          // 2. Rendered secret file whose secret variable is deleted BEFORE the managed file is dropped.
          yield* variables.edit(admin, { kind: "unit", id: unit }, [
            { op: "set", key: "TEMP_SECRET", kind: "secret", value: "s3cr3t" },
          ]);
          const rendered = yield* managed.create(admin, unit, {
            target: "/data/cfg/orphan-secret.conf",
            content: "pass={{TEMP_SECRET}}\n",
            templated: true,
          });
          yield* managed.writeIntoVolumes(unit, { builtins: BUILTINS });
          const landed = yield* content("cfg/orphan-secret.conf");
          assert.strictEqual(landed, "pass=s3cr3t\n");
          yield* variables.edit(admin, { kind: "unit", id: unit }, [
            { op: "remove", key: "TEMP_SECRET" },
          ]);
          yield* managed.delete(admin, unit, rendered.id);
          const after = yield* content("cfg/orphan-secret.conf");
          assert.notInclude(after ?? "", "s3cr3t");
          assert.strictEqual(after, "pass={{TEMP_SECRET}}\n");
        }),
      ),
  );
});

/** `refused` for every caller but a person with the owner's role, who gets `allowed`. */
const row = (refused: string, allowed: string) => ({
  ...everyone(refused),
  "owner person": allowed,
});
const everyone = (outcome: string) =>
  Object.fromEntries(Arr.map(CALLERS, (caller) => [caller, outcome] as const));
const readers = { "viewer token": "ApprovalRequired", "viewer person": "Forbidden" };
const writers = (outcome: string) => ({
  "operator token": outcome,
  "operator person": outcome,
  "owner token": outcome,
  "owner person": outcome,
});

/** Renders the managed files again, as a start would: a route that moved or removed them is undone. */
const managedBack = (unit: Ids.UnitId) =>
  Effect.flatMap(ManagedFiles, (managed) => managed.writeIntoVolumes(unit, { builtins: BUILTINS }));
