/**
 * A managed file rendered into a volume holds its server's secrets. Files shows them, and lets them
 * be moved to where others may read them, only to who may reveal the server's secrets.
 */
import { Access, Ids } from "@alloco/contract";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Rec from "effect/Record";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import { versionOf } from "./files/PathAccess.ts";
import { ManagedFiles } from "./ManagedFiles.ts";
import * as TestFiles from "./TestFiles.ts";

const { gives, INPUTS, tamper } = TestFiles;
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);

const RENDERED = "rcon.password=hunter2\n";
const FILE = "cfg/server.properties";

interface Callers {
  readonly viewer: Principal;
  readonly operator: Principal;
  readonly owner: Principal;
}

/** Of a call each caller makes in turn, how it ended: what it gave, or its refusal. */
type Outcomes = Readonly<Record<keyof Callers, string>>;
const everyone = (outcome: string): Outcomes => ({
  viewer: outcome,
  operator: outcome,
  owner: outcome,
});
const ownerOnly = (allowed: string, refused = "Forbidden"): Outcomes => ({
  ...everyone(refused),
  owner: allowed,
});
/** Nobody needs a right to a managed file for what archives leave out anyway. */
const LEFT_OUT: Outcomes = { ...everyone("left out"), viewer: "Forbidden" };

/** A server with `server.properties`, which holds its RCON password, and a literal `motd.txt`. */
const onNode = <A, E, R>(
  test: (
    scene: TestFiles.Scene & { readonly callers: Callers; readonly secret: Ids.ManagedFileId },
  ) => Effect.Effect<A, E, R>,
) =>
  TestFiles.onNode((scene) =>
    Effect.gen(function* () {
      const { admin, org, unit } = scene;
      const managed = yield* ManagedFiles;
      yield* TestFiles.setSecret(admin, unit, "PASS", "hunter2");
      const { id } = yield* managed.create(admin, unit, {
        target: `/data/${FILE}`,
        content: "rcon.password={{PASS}}\n",
      });
      yield* managed.create(admin, unit, { target: "/data/motd.txt", content: "hello" });
      yield* managed.writeIntoVolumes(unit, INPUTS);
      const scope = Access.orgScope(org);
      const { principal: operator } = yield* TestAccess.join(
        admin,
        "otto",
        scope,
        Access.OPERATOR_ROLE_ID,
      );
      const callers = {
        viewer: yield* TestAccess.agent(admin, [{ scope, roleId: Access.VIEWER_ROLE_ID }]),
        operator,
        owner: yield* TestAccess.agent(admin, [{ scope, roleId: Access.OWNER_ROLE_ID }]),
      };
      return yield* test({ ...scene, callers, secret: id });
    }),
  );

const outcomeOf = <A, E extends { readonly _tag: string }, R>(
  call: Effect.Effect<A, E, R>,
  seen: string | ((value: A) => string),
) =>
  Effect.match(call, {
    onFailure: (error): string => error._tag,
    onSuccess: (value) => (typeof seen === "string" ? seen : seen(value)),
  });

/** Whether the last archive worker was told to leave the managed file out. */
const lastArchive = FakeEngineControl.use((control) =>
  Effect.map(control.created, (created) =>
    created.at(-1)?.resolved.process.cmd?.[1]?.includes(`"${FILE}"`) === true
      ? "left out"
      : "packed",
  ),
);

/** Every way Files shows a managed file or lets it go, through a mount of its volume at `root`. */
const routesOf = Effect.fn("routesOf")(function* (
  { admin, unit }: TestFiles.Scene,
  through: Ids.UnitId = unit,
  root = "/data",
) {
  const files = yield* TestFiles.settling;
  const managed = yield* ManagedFiles;
  const file = `${root}/${FILE}`;
  const folder = `${root}/cfg`;
  let spare = 0;
  const spareFile = Effect.fn("spareFile")(function* () {
    spare += 1;
    const path = `/data/spare-${spare}`;
    yield* Effect.orDie(files.writeFile(admin, unit, path, bytes("spare")));
    return path.replace("/data", root);
  });
  const reads = {
    read: (caller: Principal) =>
      outcomeOf(files.readFile(caller, through, file), ({ content, secret }) => {
        const text = new TextDecoder().decode(content);
        return `${text.includes("hunter2") ? "secret" : "harmless"}, ${secret ? "marked" : "unmarked"}`;
      }),
    download: (caller: Principal) =>
      outcomeOf(files.download(caller, through, file), ({ secret }) =>
        secret ? "marked" : "unmarked",
      ),
    list: (caller: Principal) =>
      outcomeOf(files.listDir(caller, through, folder), ({ entries }) => {
        const entry = entries.find(({ name }) => name === "server.properties");
        return `${entry?.managed} ${entry?.size}`;
      }),
  };
  const changes = {
    compress: Effect.fn("compress")(function* (caller: Principal) {
      const compressing = files.compressArchive(caller, through, [folder], `${root}/x.tgz`, true);
      const ended = yield* outcomeOf(compressing, "ok");
      return ended === "ok" ? yield* lastArchive : ended;
    }),
    extract: Effect.fn("extract")(function* (caller: Principal) {
      const archive = yield* spareFile();
      const ended = yield* outcomeOf(
        files.extractArchive(caller, through, archive, root, true),
        "ok",
      );
      return ended === "ok" ? yield* lastArchive : ended;
    }),
    "move its folder": (caller: Principal) =>
      outcomeOf(files.rename(caller, through, folder, `${root}/elsewhere`), "done"),
    "delete its folder": (caller: Principal) =>
      outcomeOf(files.remove(caller, through, folder), "done"),
    // Whether the guessed version is right must not show either.
    "save over": (caller: Principal) =>
      outcomeOf(
        files.writeFile(caller, through, file, bytes("x"), { ifMatch: versionOf(bytes(RENDERED)) }),
        "done",
      ),
    "upload over": (caller: Principal) =>
      outcomeOf(files.createUpload(caller, through, file, 1), "done"),
    "move onto": Effect.fn("moveOnto")(function* (caller: Principal) {
      const from = yield* spareFile();
      return yield* outcomeOf(files.rename(caller, through, from, file), "done");
    }),
  };
  /** Each route by each caller, on the file as a start left it. */
  const ends = <K extends string, R>(
    routes: Record<K, (caller: Principal) => Effect.Effect<string, never, R>>,
    callers: Callers,
  ) =>
    Effect.forEach(
      Rec.toEntries(routes),
      ([route, call]) => {
        const as = (caller: Principal) =>
          Effect.andThen(Effect.orDie(managed.writeIntoVolumes(unit, INPUTS)), call(caller));
        return Effect.map(
          Effect.all(
            {
              viewer: as(callers.viewer),
              operator: as(callers.operator),
              owner: as(callers.owner),
            },
            { concurrency: 1 },
          ),
          (outcomes) => [route, outcomes] as const,
        );
      },
      { concurrency: 1 },
    ).pipe(Effect.map(Rec.fromEntries));
  return { files, managed, reads, changes, ends };
});

const SHOWN = {
  read: ownerOnly("secret, marked"),
  download: ownerOnly("marked"),
  list: ownerOnly(`readable ${RENDERED.length}`, "hidden 0"),
};
const CLOSED = {
  read: everyone("Forbidden"),
  download: everyone("Forbidden"),
  list: everyone("hidden 0"),
};
const open = (size: number) => ({
  read: everyone("harmless, unmarked"),
  download: everyone("unmarked"),
  list: everyone(`readable ${size}`),
});

layer(TestStore.platform, { buildPerTest: true })("Managed secrets in a volume", (it) => {
  it.effect("reach only who may reveal them, through every route", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { callers, unit } = scene;
        const { changes, ends, files, managed, reads } = yield* routesOf(scene);
        yield* gives(ends(reads, callers), SHOWN);
        const done = ownerOnly("done");
        yield* gives(ends(changes, callers), {
          compress: LEFT_OUT,
          extract: LEFT_OUT,
          "move its folder": done,
          "delete its folder": done,
          "save over": done,
          "upload over": done,
          "move onto": done,
        });
        // A literal file has nothing the server's settings do not show. A name filled in may.
        yield* managed.create(callers.owner, unit, {
          target: "/data/filled",
          content: "on {{ALLOCO_SERVER}}",
        });
        const reading = (path: string) => ({
          read: (caller: Principal) => outcomeOf(files.readFile(caller, unit, path), "read"),
        });
        yield* gives(ends(reading("/data/motd.txt"), callers), { read: everyone("read") });
        yield* gives(ends(reading("/data/filled"), callers), { read: ownerOnly("read") });
      }),
    ),
  );

  it.effect("take the right to change them to land an upload begun before they were managed", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, callers, unit } = scene;
        const { files, managed } = yield* routesOf(scene);
        const upload = yield* files.createUpload(admin, unit, "/data/late", 1);
        yield* files.appendChunk(admin, upload.id, 0, bytes("u"));
        yield* managed.create(admin, unit, { target: "/data/late", content: "managed" });
        const complete = (caller: Principal) =>
          outcomeOf(files.completeUpload(caller, upload.id), "done");
        yield* gives(complete(callers.operator), "Forbidden");
        yield* gives(complete(callers.owner), "done");
      }),
    ),
  );

  it.effect("are guarded by the server that manages them, whichever server they are read on", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, callers, project, volume } = scene;
        const proxy = yield* TestAccess.unit(project, "proxy");
        yield* TestFiles.mount(proxy, volume.id, { target: "/srv" });
        const { principal: owner } = yield* TestAccess.join(
          admin,
          "pia",
          Access.unitScope(proxy),
          Access.OWNER_ROLE_ID,
        );
        const { changes, ends, reads } = yield* routesOf(scene, proxy, "/srv");
        yield* gives(ends(reads, callers), SHOWN);
        const theirs = { ...callers, owner };
        yield* gives(ends(reads, theirs), CLOSED);
        const moved = yield* ends(changes, theirs);
        assert.deepInclude(moved, {
          compress: LEFT_OUT,
          "move its folder": everyone("Forbidden"),
        });
      }),
    ),
  );

  it.effect("are closed to everyone once dropped, until they are redacted", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, callers, directory, secret, unit } = scene;
        const { changes, ends, managed, reads } = yield* routesOf(scene);
        const host = yield* FakeHostControl;
        yield* host.failWrites(directory, "EIO");
        yield* managed.delete(admin, unit, secret);
        yield* host.failWrites(directory, undefined);
        yield* gives(TestFiles.textAt(`${directory}/${FILE}`), RENDERED);
        yield* gives(ends(reads, callers), CLOSED);
        const refused = everyone("Forbidden");
        yield* gives(ends(changes, callers), {
          compress: LEFT_OUT,
          extract: LEFT_OUT,
          "move its folder": refused,
          "delete its folder": refused,
          "save over": refused,
          "upload over": refused,
          "move onto": refused,
        });
        yield* managed.redactDropped(unit, null);
        yield* gives(
          TestFiles.textAt(`${directory}/${FILE}`),
          "rcon.password=<REDACTED_BY_ALLOCO>\n",
        );
        const { read } = yield* ends(reads, callers);
        assert.deepStrictEqual(read, everyone("harmless, unmarked"));
      }),
    ),
  );

  it.effect("stay guarded until a start writes over them", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, callers, secret, unit, volume } = scene;
        const { files, managed, reads } = yield* routesOf(scene);
        const seen = Effect.all(
          Rec.map(reads, (read) => Effect.all(Rec.map({ ...callers }, read), { concurrency: 1 })),
          { concurrency: 1 },
        );
        yield* managed.update(admin, unit, secret, { content: "rcon.password=\\{{PASS}}\n" });
        yield* gives(seen, SHOWN);
        yield* managed.writeIntoVolumes(unit, INPUTS);
        yield* gives(seen, open("rcon.password={{PASS}}\n".length));

        // Dropped while an operation holds the volume, and managed again before it was redacted.
        yield* managed.update(admin, unit, secret, { content: "rcon.password={{PASS}}\n" });
        yield* managed.writeIntoVolumes(unit, INPUTS);
        yield* TestFiles.holdVolume(volume.id);
        yield* managed.delete(admin, unit, secret);
        yield* managed.create(admin, unit, { target: `/data/${FILE}`, content: "plain" });
        yield* gives(seen, CLOSED);
        const move = files.rename(callers.owner, unit, "/data/cfg", "/data/elsewhere");
        yield* gives(outcomeOf(move, "done"), "Forbidden");
        yield* tamper((sql) => sql`DELETE FROM operation_lock`);
        yield* managed.writeIntoVolumes(unit, INPUTS);
        yield* gives(seen, open("plain".length));
      }),
    ),
  );
});
