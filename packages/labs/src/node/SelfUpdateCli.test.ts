/**
 * `alloco self-update` and the notice after a command, end to end: the real root command over a
 * release mirror on loopback, with shell scripts standing in for the published binaries.
 */
import * as NodeHttp from "node:http";

import { capturing, exitCode } from "@alloco/cli/TestOutput.ts";
import { FileMode, VERSION } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as Cli from "@alloco/server/app/Cli.ts";
import * as CliRelease from "@alloco/server/system/cli/CliRelease.ts";
import * as Progress from "@alloco/server/system/cli/Progress.ts";
import * as UpdateNotice from "@alloco/server/system/cli/UpdateNotice.ts";
import * as HostBinary from "@alloco/server/system/HostBinary.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as Stdio from "effect/Stdio";
import * as TestClock from "effect/testing/TestClock";

const ASSET = "alloco-linux-x64";
const NEWER = "9999.1.0";
const OLD_BINARY = "#!/bin/sh\necho old\n";
const EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
});

const printing = (text: string) => `#!/bin/sh\necho "${text}"\n`;
const manifest = (version: string) =>
  `{"version":"${version}","images":{"alloco":"ghcr.io/x/alloco@sha256:${"a".repeat(64)}"}}`;

interface Release {
  readonly version: string;
  readonly binary: string;
  /** Checksum file; by default the binary's own. */
  readonly checksum?: string;
  /** Where the binary redirects, instead of being served. */
  readonly location?: string;
}

/** A mirror laid out as GitHub's releases, and every path it was asked for. */
const mirror = Effect.fn("mirror")(function* (release: Release) {
  const asked: Array<string> = [];
  const tagged = `/download/v${release.version}/${ASSET}`;
  const files: Readonly<Record<string, string>> = {
    "/latest/download/manifest.json": manifest(release.version),
    [tagged]: release.binary,
    [`${tagged}.sha256`]: release.checksum ?? `${Crypto.sha256Hex(release.binary)}  ${ASSET}\n`,
  };
  const server = NodeHttp.createServer((request, response) => {
    const path = request.url ?? "";
    asked.push(path);
    if (path === tagged && release.location !== undefined) {
      response.writeHead(302, { location: release.location }).end();
      return;
    }
    const body = files[path];
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    // As GitHub's do: a download says its size, for the progress to measure it against.
    response.writeHead(200, { "content-length": Buffer.byteLength(body) }).end(body);
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, asked };
});

/** A standalone `alloco` installed in a directory of its own, updating from a mirror of `release`. */
const installed = Effect.fn("installed")(function* (release: Release) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-self-update-" });
  const bin = `${home}/bin`;
  const path = `${bin}/alloco`;
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(path, OLD_BINARY);
  yield* fs.chmod(path, EXECUTABLE);
  const { url, asked } = yield* mirror(release);
  const env = { HOME: home, ALLOCO_RELEASES_URL: url };

  const run = Effect.fn("run")(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options: { readonly packaged?: string; readonly env?: Record<string, string> } = {},
  ) {
    const printed = capturing();
    const exit = yield* effect.pipe(
      Effect.provideService(Console.Console, printed.console),
      Effect.provideService(
        CliRelease.Running,
        options.packaged === undefined
          ? Result.succeed({ path, asset: ASSET })
          : Result.fail(options.packaged),
      ),
      Effect.provideService(UpdateNotice.Interactive, true),
      Effect.provideService(Progress.Terminal, false),
      Effect.provide([
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...env, ...options.env })),
        BunServices.layer,
        Client.layer,
        Stdio.layerTest({}),
      ]),
      Effect.exit,
    );
    return {
      code: exitCode(exit),
      out: Arr.join(printed.out, "\n"),
      err: Arr.join(printed.err, "\n"),
    };
  });

  /** Asserts the old binary is as it was, with nothing left beside it. */
  const untouched = Effect.gen(function* () {
    const text = yield* fs.readFileString(path);
    const beside = yield* fs.readDirectory(bin);
    assert.strictEqual(text, OLD_BINARY);
    assert.deepStrictEqual(beside, ["alloco"]);
  });
  return { fs, bin, path, asked, run, untouched };
});

const good: Release = { version: NEWER, binary: printing(`alloco v${NEWER}`) };

/** A `self-update` of `release` fails, says `why`, and changes nothing. */
const refuses = Effect.fn("refuses")(function* (release: Release, why: RegExp) {
  const cli = yield* installed(release);
  const ran = yield* cli.run(Cli.run(["self-update"]));
  assert.strictEqual(ran.code, 1, ran.out);
  assert.match(ran.err, why);
  yield* cli.untouched;
});

describe("alloco self-update progress", () => {
  it("draws a download as a bar on a terminal, or a running count without its size", () => {
    assert.strictEqual(
      Progress.barOf(3 * 1024 * 1024, 12 * 1024 * 1024),
      "[######------------------]  25%  3.0/12.0 MiB",
    );
    assert.strictEqual(Progress.barOf(5 * 1024 * 1024, undefined), "5.0 MiB");
  });
});

describe("alloco self-update", () => {
  it.live("replaces the binary with the latest release, keeping its mode", () =>
    Effect.gen(function* () {
      const cli = yield* installed(good);
      const ran = yield* cli.run(Cli.run(["self-update"]));
      assert.strictEqual(ran.code, 0, ran.err);
      assert.strictEqual(ran.out, `updated ${cli.path} from ${VERSION} to ${NEWER}`);
      // Not a terminal: plain lines on stderr, never a bar redrawn with carriage returns.
      assert.deepStrictEqual(ran.err.split("\n"), [
        `downloading alloco ${NEWER}`,
        "  0.0/0.0 MiB (100%)",
        `checking alloco ${NEWER} runs on this machine`,
        `replacing ${cli.path}`,
      ]);
      const text = yield* cli.fs.readFileString(cli.path);
      const stat = yield* cli.fs.stat(cli.path);
      const beside = yield* cli.fs.readDirectory(cli.bin);
      assert.strictEqual(text, good.binary);
      assert.strictEqual(FileMode.fromStat(stat.mode), EXECUTABLE);
      assert.deepStrictEqual(beside, ["alloco"]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("--check only says a newer version is out", () =>
    Effect.gen(function* () {
      const cli = yield* installed(good);
      const ran = yield* cli.run(Cli.run(["self-update", "--check", "--json"]));
      assert.strictEqual(ran.code, 0, ran.err);
      assert.match(ran.out, /"available": true,\s+"updated": false/u);
      assert.deepStrictEqual(cli.asked, ["/latest/download/manifest.json"]);
      yield* cli.untouched;
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("leaves a binary as recent as the latest release alone", () =>
    Effect.gen(function* () {
      const cli = yield* installed({ version: VERSION, binary: printing(`alloco v${VERSION}`) });
      const ran = yield* cli.run(Cli.run(["self-update"]));
      assert.strictEqual(ran.code, 0, ran.err);
      assert.match(ran.out, /up to date/u);
      yield* cli.untouched;
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("refuses a packaged alloco, before asking anything", () =>
    Effect.gen(function* () {
      const cli = yield* installed(good);
      const ran = yield* cli.run(Cli.run(["self-update"]), { packaged: "This is a Nix package" });
      assert.strictEqual(ran.code, 1);
      assert.match(ran.err, /This is a Nix package/u);
      assert.deepStrictEqual(cli.asked, []);
      yield* cli.untouched;
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("refuses the alloco of a node, whatever its marker is, and nothing else does", () =>
    Effect.gen(function* () {
      const cli = yield* installed(good);
      const root = cli.bin.slice(0, -"/bin".length);
      const marker = `${cli.bin}/alloco.node`;
      const data = yield* cli.fs.makeTempDirectoryScoped({ prefix: "alloco-data-" });
      const markers = [
        cli.fs.writeFileString(marker, "", { mode: 0o000 }),
        cli.fs.symlink("/nowhere", marker),
        cli.fs.makeDirectory(marker),
      ];
      for (const make of markers) {
        yield* make;
        const refused = yield* cli.run(Cli.run(["self-update"]));
        assert.strictEqual(refused.code, 1);
        assert.include(refused.err, `belongs to the node in ${root}`);
        assert.include(refused.err, `If this is only a copy, remove ${marker}`);
        const settings = ConfigProvider.layerAdd(HostBinary.settingsFor(cli.path));
        const version = yield* cli.run(Cli.run(["--version"]).pipe(Effect.provide(settings)));
        assert.strictEqual(version.code, 0, version.err);
        const resume = yield* cli.run(
          Cli.run(["update", "resume", "--data-dir", data]).pipe(Effect.provide(settings)),
        );
        assert.include(resume.err, `Nothing to resume: ${data} records no update`);
        yield* cli.fs.remove(marker, { recursive: true });
      }
      assert.deepStrictEqual(cli.asked, []);
      yield* cli.untouched;
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("replaces a standalone alloco beside an unrelated engine directory", () =>
    Effect.gen(function* () {
      const cli = yield* installed(good);
      yield* cli.fs.makeDirectory(`${cli.bin}/../engine`);
      const ran = yield* cli.run(Cli.run(["self-update"]));
      assert.strictEqual(ran.code, 0, ran.err);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("refuses a binary that does not match its checksum", () =>
    refuses(
      { ...good, checksum: `${"0".repeat(64)}  ${ASSET}\n` },
      /does not match its checksum/u,
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("refuses a checksum of another file", () =>
    refuses(
      { ...good, checksum: `${Crypto.sha256Hex(good.binary)}  alloco-linux-arm64\n` },
      /not a SHA-256 checksum of alloco-linux-x64/u,
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("refuses a checksum too large to be one", () =>
    refuses({ ...good, checksum: "0".repeat(1 << 20) }, /cannot read .*\.sha256/u).pipe(
      Effect.scoped,
      Effect.provide(BunServices.layer),
    ),
  );

  it.live("refuses a binary that does not run, or is another version", () =>
    refuses({ ...good, binary: printing("alloco v1.0.0") }, /does not run on this machine/u).pipe(
      Effect.scoped,
      Effect.provide(BunServices.layer),
    ),
  );

  it.live("refuses to leave HTTPS for a redirect", () =>
    refuses(
      { ...good, location: "http://mirror.example/alloco" },
      /must be served over HTTPS/u,
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live(
    "refuses a directory it cannot write to",
    () =>
      Effect.gen(function* () {
        const cli = yield* installed(good);
        yield* cli.fs.chmod(cli.bin, FileMode.of({ owner: { r: true, x: true } }));
        const ran = yield* cli.run(Cli.run(["self-update"]));
        // Writable again, so the temporary directory can go.
        yield* cli.fs.chmod(cli.bin, EXECUTABLE);
        assert.strictEqual(ran.code, 1);
        assert.match(ran.err, /cannot replace .* who can write to its directory/u);
        yield* cli.untouched;
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { tags: ["unprivileged"] },
  );
});

describe("the update notice", () => {
  it.effect("shows once a day", () =>
    Effect.gen(function* () {
      const cli = yield* installed(good);
      yield* TestClock.adjust("2 days");
      const first = yield* cli.run(UpdateNotice.after(["unit", "list"]));
      assert.match(first.err, new RegExp(`alloco ${NEWER} is out .*alloco self-update`, "u"));
      assert.strictEqual(first.out, "");
      const second = yield* cli.run(UpdateNotice.after(["unit", "list"]));
      assert.strictEqual(second.err, "");
      assert.strictEqual(cli.asked.length, 1);
      yield* TestClock.adjust("1 day");
      const next = yield* cli.run(UpdateNotice.after(["unit", "list"]));
      assert.match(next.err, /is out/u);
      yield* cli.untouched;
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "stays silent, offline included, for scripts, agents, the image and those who said no",
    () =>
      Effect.gen(function* () {
        const cli = yield* installed(good);
        yield* TestClock.adjust("2 days");
        const look = UpdateNotice.after(["unit", "list"]);
        const runs = [
          cli.run(UpdateNotice.after(["unit", "list", "--json"])),
          cli.run(UpdateNotice.after(["mcp"])),
          cli.run(UpdateNotice.after(["--version"])),
          cli.run(look, { packaged: "This is a Nix package" }),
          cli.run(look, { env: { CI: "true" } }),
          cli.run(look, { env: { ALLOCO_NO_UPDATE_CHECK: "1" } }),
          cli.run(look.pipe(Effect.provideService(UpdateNotice.Interactive, false))),
        ];
        const results = yield* Effect.all(runs, { concurrency: 1 });
        assert.deepStrictEqual(cli.asked, []);
        const unreachable = yield* cli.run(look, {
          env: { ALLOCO_RELEASES_URL: "http://127.0.0.1:1" },
        });
        for (const ran of [...results, unreachable]) {
          assert.deepStrictEqual(ran, { code: 0, out: "", err: "" });
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
