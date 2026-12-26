import * as NodeZlib from "node:zlib";

import { Access, type Ids, Mods } from "@alloco/contract";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { FakeModSourcesControl, storedZip } from "#mods/FakeModSources.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  asUnit,
  bodyAs,
  harness,
  inviteBob,
  makeVolume,
  MiB,
  refused,
  seed,
  type Send,
  signIn,
  testWith,
} from "./TestHttp.ts";

const TURRETS = "aurora-labs/frontier-turrets";
const CONVEYORS = "ironleaf/conveyor-plus";
const TURRETS_JAR = "aurora-labs-frontier-turrets.jar";
const DIRECTORY = "/srv/config/mods";

const turnOn = (send: Send, cookie: string, unit: Ids.UnitId, revision: number) =>
  send
    .patch(`/v1/units/${unit}`, cookie, {
      revision,
      mods: { game: "mindustry", directory: DIRECTORY },
    })
    .pipe(asUnit);

type OnFile = "update" | "turnOn" | "turnOff" | "remove";

/** The change a person asks for by picking `file` in `list`. */
const changeOf = (
  list: Mods.ModList,
  action: OnFile,
  file: string,
): Extract<Mods.ModChange, { sha256: string }> => ({
  action,
  volumeId: list.volumeId ?? assert.fail("The list does not name a volume."),
  path: `${list.folder}/${file}`,
  sha256: list.mods.find((mod) => mod.file === file)?.sha256 ?? "0".repeat(64),
});

/** A server mounting a volume at `/srv` with a build 146 server.jar and the mod manager on. */
const mindustry = Effect.fn("ModsTest.mindustry")(function* (world: TestLifecycle.World) {
  const http = yield* harness;
  const cookie = yield* signIn(http.send);
  const { project, first, second } = yield* seed(http.send, cookie, world.org);
  const volume = yield* makeVolume(http.send, cookie, project.id, "srv");
  yield* TestLifecycle.prepare(world.admin, volume.id);
  const directory = yield* TestLifecycle.mount(first.id, volume.id, "/srv");
  const host = yield* FakeHostControl;
  yield* host.addDirectory(`${directory}/config`);
  yield* host.addDirectory(`${directory}/config/mods`);
  yield* TestLifecycle.writeFile(
    `${directory}/server.jar`,
    storedZip({ "version.properties": "build=146\n" }),
  );
  const unit = yield* turnOn(http.send, cookie, first.id, first.revision);
  const base = `/v1/units/${unit.id}/mods`;
  const list = (at = base) => http.send.get(at, cookie).pipe(bodyAs(Mods.ModList));
  const change = (body: Mods.ModChange, at = base) => http.send.post(`${at}/changes`, cookie, body);
  const row = (file: string) =>
    Effect.map(list(), (found) => found.mods.find((mod) => mod.file === file));
  /** A change to the bytes the list shows for `file` right now. */
  const onRow = (action: OnFile, file: string) =>
    Effect.flatMap(list(), (found) => change(changeOf(found, action, file)));
  return {
    ...http,
    cookie,
    project,
    unit,
    second,
    volume,
    directory,
    base,
    list,
    change,
    row,
    onRow,
  };
});

const withServer = testWith(mindustry, {
  helpers: () => Effect.succeed({ exitCode: 0, logs: "" }),
});

const onHost = (path: string) =>
  Effect.map(
    Effect.flatMap(FakeHostControl, (host) => host.entry(path)),
    (entry) => (entry?.type === "file" ? entry.content : null),
  );

/** Other bytes of the same size, written by hand with the same modification time. */
const replaceInPlace = Effect.fn("ModsTest.replaceInPlace")(function* (
  path: string,
  replace: (bytes: Uint8Array) => Uint8Array,
) {
  const host = yield* FakeHostControl;
  const before = yield* host.entry(path);
  const bytes = replace((yield* onHost(path)) ?? new Uint8Array());
  yield* TestLifecycle.writeFile(path, bytes);
  if (before !== undefined) yield* host.setModifiedAt(path, before.modifiedAt);
  return bytes;
});

const relabel = (bytes: Uint8Array, from: string, to: string) => {
  const text = new TextDecoder("latin1").decode(bytes).replace(from, to);
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
};

const STALE = "0".repeat(64);

layer(TestStore.platform, { buildPerTest: true })("mods routes", (it) => {
  describe("installs and lists", () => {
    it.effect(
      "installs the latest release with its source, names the jar's build when it is too new, and never replaces a file",
      withServer(function* ({ list, change, directory }) {
        const installed = yield* change({ action: "install", repo: TURRETS }).pipe(
          bodyAs(Mods.ModList),
        );
        assert.deepInclude(installed.mods[0], {
          file: TURRETS_JAR,
          kind: "file",
          on: true,
          name: "Frontier Turrets",
          version: "3.2.0",
          fit: "fits",
          reach: "players",
          icon: true,
          source: { repo: TURRETS, release: "v3.2.0", update: null },
        });
        const tooNew = yield* refused(
          change({ action: "install", repo: "nomad-dev/sector-tools" }),
          409,
        );
        assert.strictEqual(tooNew.code, "mod_too_new");
        assert.include(tooNew.detail ?? "", "needs game build 999");

        const theirs = `${directory}/config/mods/ironleaf-conveyor-plus.zip.disabled`;
        yield* TestLifecycle.writeFile(theirs, "their zip");
        const taken = yield* refused(change({ action: "install", repo: CONVEYORS }), 409);
        assert.strictEqual(taken.code, "already_exists");
        assert.include(taken.detail ?? "", "ironleaf-conveyor-plus.zip.disabled");
        assert.strictEqual(
          new TextDecoder().decode((yield* onHost(theirs)) ?? undefined),
          "their zip",
        );
        assert.strictEqual((yield* list()).mods.length, 2);
      }),
    );
  });

  describe("changes only the file a person picked", () => {
    it.effect(
      "turns off, on and removes a file added by hand, and refuses bytes that changed since the list",
      withServer(function* ({ list, change, onRow, directory }) {
        const path = `${directory}/config/mods/handmade.jar`;
        yield* TestLifecycle.writeFile(path, storedZip({ "mod.hjson": "name: handmade" }));
        yield* answers(onRow("turnOff", "handmade.jar"), 200);
        yield* answers(onRow("turnOn", "handmade.jar.disabled"), 200);
        const seen = changeOf(yield* list(), "remove", "handmade.jar");
        const theirs = yield* replaceInPlace(path, (bytes) =>
          relabel(bytes, "handmade", "handmadf"),
        );
        const stale = yield* refused(change(seen), 409);
        assert.strictEqual(stale.code, "stale_revision");
        assert.deepStrictEqual(yield* onHost(path), theirs);
        yield* answers(onRow("remove", "handmade.jar"), 200);
        assert.deepStrictEqual((yield* list()).mods, []);
      }),
    );

    it.effect(
      "lists the bytes on disk after a same-size replacement in the same second, and a source only for its exact bytes",
      withServer(function* ({ change, row, directory }) {
        yield* change({ action: "install", repo: TURRETS });
        assert.strictEqual((yield* row(TURRETS_JAR))?.version, "3.2.0");
        const path = `${directory}/config/mods/${TURRETS_JAR}`;
        const ours = (yield* onHost(path)) ?? new Uint8Array();
        yield* replaceInPlace(path, (bytes) => relabel(bytes, "3.2.0", "9.9.9"));
        assert.deepInclude(yield* row(TURRETS_JAR), { version: "9.9.9", source: null });
        yield* replaceInPlace(path, () => ours);
        assert.deepInclude((yield* row(TURRETS_JAR))?.source, { repo: TURRETS });
      }),
    );

    it.effect(
      "offers the mod list's newer version, updates in place above 8 MiB, keeps the source when off, and refuses a stale sha",
      withServer(function* ({ send, cookie, base, change, list, onRow, row, directory }) {
        yield* change({ action: "install", repo: TURRETS });
        const sources = yield* FakeModSourcesControl;
        yield* sources.publish(TURRETS, "3.3.0", 9 * MiB);
        yield* TestClock.adjust("31 minutes");
        const checked = yield* send.get(`${base}/updates`, cookie).pipe(bodyAs(Mods.ModList));
        assert.strictEqual(checked.mods[0]?.source?.update, "3.3.0");
        const stale = yield* refused(
          change({ ...changeOf(yield* list(), "update", TURRETS_JAR), sha256: STALE }),
          409,
        );
        assert.strictEqual(stale.code, "mod_no_source");
        const updated = yield* onRow("update", TURRETS_JAR).pipe(bodyAs(Mods.ModList));
        assert.deepInclude(updated.mods[0], { version: "3.3.0" });
        assert.strictEqual(updated.mods[0]?.source?.update, null);
        assert.isAbove(updated.mods[0]?.sizeBytes ?? 0, 9 * MiB);
        yield* onRow("turnOff", TURRETS_JAR);
        assert.deepInclude((yield* row(`${TURRETS_JAR}.disabled`))?.source, { repo: TURRETS });

        yield* TestLifecycle.writeFile(`${directory}/config/mods/handmade.jar`, "theirs");
        const noSource = yield* refused(onRow("update", "handmade.jar"), 409);
        assert.strictEqual(noSource.code, "mod_no_source");
      }),
    );

    it.effect(
      "says the folder changed since the server started, also when the last file is gone",
      withServer(function* ({ unit, list, onRow, change }) {
        yield* TestLifecycle.desire(unit.id);
        yield* TestLifecycle.startNow(unit.id);
        yield* TestLifecycle.started(unit.id);
        yield* change({ action: "install", repo: TURRETS });
        yield* onRow("remove", TURRETS_JAR);
        const after = yield* list();
        assert.deepStrictEqual(after.mods, []);
        assert.isTrue(after.restartNeeded);
      }),
    );
  });

  describe("shows what it does not change", () => {
    it.effect(
      "shows folders and links without a sha256, and refuses to change a link",
      withServer(function* ({ list, change, directory }) {
        const mods = `${directory}/config/mods`;
        const host = yield* FakeHostControl;
        yield* TestLifecycle.writeFile(`${mods}/real.jar`, "real");
        yield* host.addSymlink(`${mods}/link.jar`, "real.jar");
        yield* host.addDirectory(`${mods}/unpacked`);
        const found = yield* list();
        assert.deepStrictEqual(
          found.mods.map((mod) => [mod.file, mod.kind, mod.sha256 === null]),
          [
            ["link.jar", "link", true],
            ["real.jar", "file", false],
            ["unpacked", "folder", true],
          ],
        );
        const real = found.mods.find((mod) => mod.file === "real.jar")?.sha256 ?? STALE;
        const sent = yield* change({ ...changeOf(found, "remove", "link.jar"), sha256: real });
        assert.include([409, 422], sent.status);
        assert.strictEqual((yield* host.entry(`${mods}/link.jar`))?.type, "symlink");
      }),
    );
  });

  describe("who may do what", () => {
    it.effect(
      "lets a reader list, browse and check, and refuses them any change",
      withServer(function* ({ send, cookie, unit, base, directory }) {
        yield* inviteBob(send, cookie, Access.unitScope(unit.id));
        const bob = yield* signIn(send, "bob");
        for (const path of [base, `${base}/catalog`, `${base}/updates`]) {
          assert.strictEqual((yield* send.get(path, bob)).status, 200, path);
        }
        const sent = yield* send.post(`${base}/changes`, bob, { action: "install", repo: TURRETS });
        assert.strictEqual(sent.status, 403);
        assert.strictEqual(yield* onHost(`${directory}/config/mods/${TURRETS_JAR}`), null);
      }),
    );

    it.effect(
      "keeps a source per volume, so a second server mounting it elsewhere sees it",
      withServer(function* ({ send, cookie, change, second, volume }) {
        yield* change({ action: "install", repo: TURRETS });
        yield* TestLifecycle.mount(second.id, volume.id, "/data");
        const other = yield* send
          .patch(`/v1/units/${second.id}`, cookie, {
            revision: second.revision,
            mods: { game: "mindustry", directory: "/data/config/mods" },
          })
          .pipe(asUnit);
        const seen = yield* send
          .get(`/v1/units/${other.id}/mods`, cookie)
          .pipe(bodyAs(Mods.ModList));
        assert.deepInclude(seen.mods[0]?.source, { repo: TURRETS });
      }),
    );
  });
});

interface Entry {
  readonly name: string;
  readonly data: Uint8Array;
  readonly deflated?: boolean;
  /** The uncompressed size the zip claims, which a hostile zip lies about. */
  readonly claims?: number;
}

const zipOf = (entries: ReadonlyArray<Entry>) => {
  const parts: Array<Uint8Array> = [];
  const centrals: Array<Uint8Array> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.name);
    const data = entry.deflated === true ? NodeZlib.deflateRawSync(entry.data) : entry.data;
    const header = (signature: number, size: number) => {
      const bytes = new Uint8Array(size + name.length);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, signature, true);
      bytes.set(name, size);
      return { bytes, view };
    };
    const local = header(0x04034b50, 30);
    local.view.setUint16(8, entry.deflated === true ? 8 : 0, true);
    local.view.setUint32(18, data.length, true);
    local.view.setUint32(22, entry.claims ?? entry.data.length, true);
    local.view.setUint16(26, name.length, true);
    const central = header(0x02014b50, 46);
    central.view.setUint16(10, entry.deflated === true ? 8 : 0, true);
    central.view.setUint32(20, data.length, true);
    central.view.setUint32(24, entry.claims ?? entry.data.length, true);
    central.view.setUint16(28, name.length, true);
    central.view.setUint32(42, offset, true);
    parts.push(local.bytes, data);
    centrals.push(central.bytes);
    offset += local.bytes.length + data.length;
  }
  const size = centrals.reduce((total, each) => total + each.length, 0);
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, Math.min(entries.length, 0xffff), true);
  view.setUint16(10, Math.min(entries.length, 0xffff), true);
  view.setUint32(12, size, true);
  view.setUint32(16, offset, true);
  return Buffer.concat([...parts, ...centrals, end]);
};

// A benchmark: `ALLOCO_BENCH=1` also measures time, heap growth and the longest the event loop
// stood still, which only a quiet machine measures fairly.
// oxlint-disable-next-line effecttsgo/process-env -- the benchmark runs on request
const BENCH = process.env["ALLOCO_BENCH"] === "1";

const measured = Effect.fn("ModsTest.measured")(function* <A, E, R>(
  label: string,
  effect: Effect.Effect<A, E, R>,
) {
  if (!BENCH) return yield* Effect.exit(effect);
  let worst = 0;
  // oxlint-disable-next-line alloco/no-wall-clock-in-tests -- a benchmark behind ALLOCO_BENCH
  let last = performance.now();
  let watching = true;
  const tick = () => {
    // oxlint-disable-next-line alloco/no-wall-clock-in-tests -- a benchmark behind ALLOCO_BENCH
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
    // oxlint-disable-next-line effecttsgo/global-timers -- the real event loop is what it measures
    if (watching) setTimeout(tick, 1);
  };
  tick();
  const heap = process.memoryUsage().heapUsed;
  // oxlint-disable-next-line alloco/no-wall-clock-in-tests -- a benchmark behind ALLOCO_BENCH
  const started = performance.now();
  const result = yield* Effect.exit(effect);
  watching = false;
  // oxlint-disable-next-line alloco/no-wall-clock-in-tests -- a benchmark behind ALLOCO_BENCH
  const ms = Math.round(performance.now() - started);
  const heapMiB = Math.round((process.memoryUsage().heapUsed - heap) / MiB);
  // oxlint-disable-next-line no-console, effecttsgo/global-console-in-effect -- the benchmark prints what it measured
  console.log(`hostile ${label}: ${ms} ms, stall ${Math.round(worst)} ms, heap ${heapMiB} MiB`);
  assert.isBelow(worst, 100, label);
  return result;
});

const decodeProblem = Schema.decodeUnknownEffect(Schema.Struct({ detail: Schema.String }));

layer(TestStore.platform, { buildPerTest: true })("mods routes with hostile input", (it) => {
  it.effect(
    "lists hostile archives in the mods folder without reading past their limits",
    withServer(function* ({ list, directory }) {
      const deep = `a: ${"[".repeat(100_000)}${"]".repeat(100_000)}`;
      const cases: ReadonlyArray<readonly [string, Uint8Array]> = [
        [
          "lying-directory.jar",
          (() => {
            const bytes = zipOf([
              { name: "mod.hjson", data: new TextEncoder().encode("name: liar") },
            ]);
            new DataView(bytes.buffer, bytes.byteOffset).setUint32(
              bytes.length - 10,
              0x3fffff,
              true,
            );
            return bytes;
          })(),
        ],
        [
          "bomb.jar",
          zipOf([
            { name: "mod.hjson", data: new Uint8Array(64 * MiB), deflated: true, claims: 100 },
          ]),
        ],
        [
          "entries.jar",
          zipOf(
            Array.from({ length: 100_000 }, (_, index) => ({
              name: `${index}.txt`,
              data: new Uint8Array(),
            })),
          ),
        ],
        [
          "escape.jar",
          zipOf([
            { name: "../../mod.hjson", data: new TextEncoder().encode("name: escape") },
            { name: "../../../etc/passwd", data: new TextEncoder().encode("root") },
          ]),
        ],
        ["deep.jar", zipOf([{ name: "mod.hjson", data: new TextEncoder().encode(deep) }])],
        [
          "long-line.jar",
          zipOf([
            {
              name: "mod.hjson",
              data: new TextEncoder().encode(`description: ${"x".repeat(5 * MiB)}`),
              deflated: true,
            },
          ]),
        ],
      ];
      for (const [name, bytes] of cases) {
        yield* TestLifecycle.writeFile(`${directory}/config/mods/${name}`, bytes);
        const result = yield* measured(name, list());
        assert.isTrue(result._tag === "Success", name);
      }
      const listed = yield* list();
      assert.strictEqual(listed.mods.length, cases.length);
      assert.deepStrictEqual(
        listed.mods.map((mod) => [mod.name, mod.version]),
        ["bomb", "deep", "entries", "escape", "long-line", "lying-directory"].map((stem) => [
          stem,
          null,
        ]),
      );
      assert.strictEqual(yield* onHost(`${directory}/etc/passwd`), null);
    }),
  );

  it.effect(
    "refuses icons that are not small PNGs, and downloads redirected off GitHub",
    withServer(function* ({ send, cookie, base, change }) {
      const sources = yield* FakeModSourcesControl;
      const icon = `${base}/icons/${TURRETS}`;
      const answers: ReadonlyArray<readonly [string, () => Response]> = [
        [
          "svg",
          () =>
            new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        ],
        ["html", () => new Response("<!doctype html><script>alert(1)</script>")],
        ["50 MB", () => new Response(new Uint8Array(50 * 1024 * 1024))],
      ];
      for (const [label, answer] of answers) {
        yield* sources.override((url) => url.pathname.includes("/icons/"), answer);
        yield* TestClock.adjust("2 days");
        const result = yield* measured(`icon ${label}`, send.get(icon, cookie));
        assert.isTrue(result._tag === "Success" && result.value.status !== 200, label);
      }
      for (const target of [
        "http://127.0.0.1:4180/v1/me",
        "http://169.254.169.254/latest/meta-data/",
      ]) {
        yield* sources.override(
          (url) => url.pathname.includes("/releases/download/"),
          () => new Response(null, { status: 302, headers: { location: target } }),
        );
        const sent = yield* change({ action: "install", repo: TURRETS });
        assert.strictEqual(sent.status, 503, target);
        assert.include((yield* decodeProblem(sent.json)).detail, "not a GitHub host", target);
      }
    }),
  );
});

layer(TestStore.platform, { buildPerTest: true })("mods routes, edge cases", (it) => {
  it.effect(
    "refuses a change picked in one volume once the folder points at another holding the same bytes",
    withServer(function* ({ send, cookie, project, unit, list, change, directory }, world) {
      yield* change({ action: "install", repo: TURRETS });
      const picked = yield* list();
      const other = yield* makeVolume(send, cookie, project.id, "data");
      yield* TestLifecycle.prepare(world.admin, other.id);
      const otherDirectory = yield* TestLifecycle.mount(unit.id, other.id, "/data");
      const host = yield* FakeHostControl;
      yield* host.addDirectory(`${otherDirectory}/config`);
      yield* host.addDirectory(`${otherDirectory}/config/mods`);
      const bytes = (yield* onHost(`${directory}/config/mods/${TURRETS_JAR}`)) ?? new Uint8Array();
      yield* TestLifecycle.writeFile(`${otherDirectory}/config/mods/${TURRETS_JAR}`, bytes);
      yield* send
        .patch(`/v1/units/${unit.id}`, cookie, {
          revision: unit.revision,
          mods: { game: "mindustry", directory: "/data/config/mods" },
        })
        .pipe(asUnit);
      assert.strictEqual((yield* list()).directory, "/data/config/mods");
      const sent = yield* change(changeOf(picked, "remove", TURRETS_JAR));
      assert.strictEqual(sent.status, 409);
      assert.deepStrictEqual(yield* onHost(`${otherDirectory}/config/mods/${TURRETS_JAR}`), bytes);
    }),
  );

  it.effect(
    "refuses a release without Mindustry metadata, and keeps the working jar",
    withServer(function* ({ change, onRow, row, directory }) {
      yield* change({ action: "install", repo: TURRETS });
      const path = `${directory}/config/mods/${TURRETS_JAR}`;
      const working = yield* onHost(path);
      const sources = yield* FakeModSourcesControl;
      yield* sources.override(
        (url) => url.pathname.includes("/releases/download/"),
        () => new Response(storedZip({ "README.md": "Read me." })),
      );
      const refusal = yield* refused(onRow("update", TURRETS_JAR), 409);
      assert.strictEqual(refusal.code, "mod_no_release");
      assert.deepStrictEqual(yield* onHost(path), working);
      assert.strictEqual((yield* row(TURRETS_JAR))?.version, "3.2.0");
    }),
  );

  it.effect(
    "keeps a mod's source when a different file with the same name turned off is removed",
    withServer(function* ({ change, onRow, row, directory }) {
      yield* change({ action: "install", repo: TURRETS });
      yield* TestLifecycle.writeFile(`${directory}/config/mods/${TURRETS_JAR}.disabled`, "theirs");
      yield* answers(onRow("remove", `${TURRETS_JAR}.disabled`), 200);
      assert.deepInclude((yield* row(TURRETS_JAR))?.source, { repo: TURRETS });
    }),
  );

  it.effect(
    "asks GitHub fresh for an update, so a newer mod list version is not lost to a cached answer",
    withServer(function* ({ send, cookie, base, change, onRow, row }) {
      yield* send.get(`${base}/updates`, cookie);
      yield* TestClock.adjust("25 minutes");
      yield* change({ action: "install", repo: TURRETS });
      const sources = yield* FakeModSourcesControl;
      yield* sources.publish(TURRETS, "3.3.0");
      yield* TestClock.adjust("6 minutes");
      const checked = yield* send.get(`${base}/updates`, cookie).pipe(bodyAs(Mods.ModList));
      assert.strictEqual(checked.mods[0]?.source?.update, "3.3.0");
      yield* answers(onRow("update", TURRETS_JAR), 200);
      assert.deepInclude(yield* row(TURRETS_JAR), { version: "3.3.0" });
    }),
  );

  it.effect(
    "lists endings in any case, as Mindustry loads them",
    withServer(function* ({ list, directory }) {
      for (const name of ["Big.JAR", "small.Zip"]) {
        yield* TestLifecycle.writeFile(
          `${directory}/config/mods/${name}`,
          storedZip({ "mod.hjson": `name: ${name}` }),
        );
      }
      assert.deepStrictEqual(
        (yield* list()).mods.map((mod) => mod.file),
        ["Big.JAR", "small.Zip"],
      );
    }),
  );
});
