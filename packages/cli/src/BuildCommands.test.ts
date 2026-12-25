import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { PollInterval } from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import {
  alloco,
  node,
  parsed,
  CURSOR,
  type Node,
  buildJson,
  BUILD,
  OPERATION,
  operationAt,
  PROJECT,
  REPOSITORY,
} from "./TestApi.ts";
import { capturing } from "./TestOutput.ts";

const INTEGRATION = "int_01m83gn9e8ef7bz15dxksj99sv";
const SUCCEEDED = buildJson({
  args: { VERSION: { value: "1", secret: false }, NPM_TOKEN: { value: null, secret: true } },
  commit: "a".repeat(40),
  imageId: `sha256:${"b".repeat(64)}`,
  imageBytes: 2048,
  imageAvailable: true,
  state: "succeeded",
  finishedAt: "2026-11-23T10:05:00.000Z",
});

/** A node that starts each build, and whose build operations are done when first read. */
const accepting = () =>
  node(({ method, path }) => {
    if (method === "POST" && path === `/v1/projects/${PROJECT}/builds`) {
      return { status: 202, json: { operationId: OPERATION, buildId: BUILD } };
    }
    return path === `/v1/operations/${OPERATION}` ? operationAt(OPERATION, "done") : undefined;
  });

const CREATE = ["build", "create", "--project", PROJECT, "--repository", REPOSITORY];

describe("cli/Builds", () => {
  it.effect("lists and reads builds as a table and fields, or in wire shape", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method === "GET" && path === `/v1/projects/${PROJECT}/builds`) {
          return {
            status: 200,
            json: { cursor: CURSOR, builds: [SUCCEEDED, buildJson()], nextBefore: BUILD },
          };
        }
        if (method === "GET" && path === `/v1/projects/${PROJECT}/builds?deployable=true`) {
          return { status: 200, json: { cursor: CURSOR, builds: [SUCCEEDED], nextBefore: null } };
        }
        if (method === "GET" && path === `/v1/projects/${PROJECT}/builds?before=${BUILD}&limit=1`) {
          return { status: 200, json: { cursor: CURSOR, builds: [SUCCEEDED], nextBefore: null } };
        }
        if (method === "GET" && path === `/v1/builds/${BUILD}`) {
          return { status: 200, json: { cursor: CURSOR, build: SUCCEEDED } };
        }
        return undefined;
      });
      const listed = yield* alloco(["build", "list", "--project", PROJECT], fake);
      assert.strictEqual(listed.code, EXIT.ok);
      assert.deepStrictEqual(listed.out, [
        "BUILD                           STATE      SOURCE                               CREATED",
        `${BUILD}  succeeded  ${REPOSITORY}@aaaaaaa  2026-11-23T10:00:00.000Z`,
        `${BUILD}  running    ${REPOSITORY}@main     2026-11-23T10:00:00.000Z`,
        `(older: --before ${BUILD})`,
      ]);
      const older = yield* alloco(
        ["build", "list", "--project", PROJECT, "--before", BUILD, "--limit", "1"],
        fake,
      );
      assert.deepStrictEqual(older.out, [
        "BUILD                           STATE      SOURCE                               CREATED",
        `${BUILD}  succeeded  ${REPOSITORY}@aaaaaaa  2026-11-23T10:00:00.000Z`,
      ]);
      const usable = yield* alloco(["build", "list", "--project", PROJECT, "--deployable"], fake);
      assert.deepStrictEqual(usable.out, [
        "BUILD                           STATE      SOURCE                               CREATED",
        `${BUILD}  succeeded  ${REPOSITORY}@aaaaaaa  2026-11-23T10:00:00.000Z`,
      ]);
      const read = yield* alloco(["build", "get", BUILD], fake);
      assert.includeMembers(read.out, [
        "args:        VERSION=1, NPM_TOKEN (secret)",
        `image:       sha256:${"b".repeat(64)} (2 KiB)`,
        "state:       succeeded",
        `operation:   ${OPERATION}`,
      ]);
      const json = yield* alloco(["build", "get", BUILD, "--json"], fake);
      const printedJson = yield* parsed(json.out.join("\n"));
      assert.deepStrictEqual(printedJson, { cursor: CURSOR, build: SUCCEEDED });
    }),
  );

  it.effect("starts a build and names the build it runs", () =>
    Effect.gen(function* () {
      const fake = accepting();
      const started = yield* alloco(
        [
          ...CREATE,
          "--ref",
          "v1.2",
          "--context",
          "web",
          "--dockerfile",
          "Dockerfile.prod",
          "--integration",
          INTEGRATION,
        ],
        fake,
      );
      assert.strictEqual(started.code, EXIT.ok);
      assert.deepStrictEqual(started.err, [
        `building ${BUILD} (${OPERATION}); stream its log with: alloco build log ${BUILD} --follow`,
      ]);
      assert.deepStrictEqual(started.out, [`built ${BUILD} (${OPERATION})`]);
      assert.deepStrictEqual(fake.sent[0], {
        method: "POST",
        path: `/v1/projects/${PROJECT}/builds`,
        body: {
          repository: REPOSITORY,
          ref: "v1.2",
          context: "web",
          dockerfile: "Dockerfile.prod",
          integrationId: INTEGRATION,
        },
      });

      const queued = yield* alloco([...CREATE, "--ref", "main", "--no-wait"], fake);
      assert.deepStrictEqual(queued.out, [
        `started ${BUILD} (${OPERATION}); stream its log with: alloco build log ${BUILD} --follow`,
      ]);
      const json = yield* alloco([...CREATE, "--ref", "main", "--json"], fake);
      const printedJson = yield* parsed(json.out.join("\n"));
      assert.deepInclude(printedJson, { operationId: OPERATION, buildId: BUILD });
      assert.nestedPropertyVal(printedJson, "operation.state", "done");
      const unwaited = yield* alloco([...CREATE, "--ref", "main", "--json", "--no-wait"], fake);
      const unwaitedJson = yield* parsed(unwaited.out.join("\n"));
      assert.deepStrictEqual(unwaitedJson, {
        operationId: OPERATION,
        buildId: BUILD,
        operation: null,
      });
      const posted = Arr.filter(fake.sent, (one) => one.method === "POST");
      assert.deepStrictEqual(posted[1]?.body, { repository: REPOSITORY, ref: "main" });

      const withArgs = yield* alloco(
        [
          ...CREATE,
          "--ref",
          "main",
          "--arg",
          "VERSION=1.2=rc",
          "--secret-arg",
          "NPM_TOKEN=s3cret",
          "--args-from",
          BUILD,
        ],
        fake,
      );
      assert.strictEqual(withArgs.code, EXIT.ok);
      assert.deepStrictEqual(fake.sent.findLast((one) => one.method === "POST")?.body, {
        repository: REPOSITORY,
        ref: "main",
        args: { VERSION: { value: "1.2=rc" }, NPM_TOKEN: { value: "s3cret", secret: true } },
        argsFrom: BUILD,
      });
    }),
  );

  it.effect("reads argument values from the environment and from files", () =>
    Effect.gen(function* () {
      const fake = accepting();
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${dir}/token`, "from-a-file\n");
      yield* fs.writeFileString(`${dir}/version`, "2.0\n");
      const env = { NPM_TOKEN: "from-the-env" };
      const read = yield* alloco(
        [
          ...CREATE,
          "--ref",
          "main",
          "--arg",
          `VERSION=@${dir}/version`,
          "--secret-arg",
          "NPM_TOKEN",
          "--secret-arg",
          `KEY=@${dir}/token`,
        ],
        fake,
        { env },
      ).pipe(Effect.provideService(Render.Interactive, true));
      assert.strictEqual(read.code, EXIT.ok);
      assert.notInclude(read.err.join("\n"), "warning");
      assert.deepStrictEqual(fake.sent.findLast((one) => one.method === "POST")?.body, {
        repository: REPOSITORY,
        ref: "main",
        args: {
          VERSION: { value: "2.0" },
          NPM_TOKEN: { value: "from-the-env", secret: true },
          KEY: { value: "from-a-file", secret: true },
        },
      });

      const inline = [...CREATE, "--ref", "main", "--secret-arg", "NPM_TOKEN=typed"];
      const onTerminal = yield* alloco(inline, fake).pipe(
        Effect.provideService(Render.Interactive, true),
      );
      assert.strictEqual(onTerminal.code, EXIT.ok);
      assert.include(
        onTerminal.err.join("\n"),
        "warning: --secret-arg NPM_TOKEN=VALUE stays in your shell history",
      );
      const piped = yield* alloco(inline, fake).pipe(
        Effect.provideService(Render.Interactive, false),
      );
      assert.notInclude(piped.err.join("\n"), "warning");

      const sent = fake.sent.length;
      const unset = yield* alloco([...CREATE, "--ref", "main", "--secret-arg", "NPM_TOKEN"], fake);
      assert.strictEqual(unset.code, EXIT.invalid);
      assert.include(unset.err.join("\n"), "environment variable NPM_TOKEN is not set");
      const missing = yield* alloco(
        [...CREATE, "--ref", "main", "--secret-arg", `KEY=@${dir}/nope`],
        fake,
      );
      assert.notStrictEqual(missing.code, EXIT.ok);
      // A secret typed where its name goes is not repeated, nor what follows it.
      const misplaced = yield* alloco(
        [...CREATE, "--ref", "main", "--secret-arg", "hunter2!=s3cr3t"],
        fake,
      );
      assert.strictEqual(misplaced.code, EXIT.invalid);
      assert.include(misplaced.err.join("\n"), "--secret-arg: the name before = takes letters");
      assert.notMatch(misplaced.err.join("\n"), /hunter2|s3cr3t/u);
      const plain = yield* alloco([...CREATE, "--ref", "main", "--arg", "1X=2"], fake);
      assert.include(plain.err.join("\n"), "--arg 1X=2: 1X is not a valid argument name");
      assert.strictEqual(fake.sent.length, sent);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("reads at most one byte past the largest value from a file or stdin", () =>
    Effect.gen(function* () {
      const fake = accepting();
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const largest = "x".repeat(4096);
      yield* fs.writeFileString(`${dir}/largest`, `${largest}\r\n`);
      yield* fs.writeFileString(`${dir}/huge`, "x".repeat(1 << 20));

      const fits = yield* alloco([...CREATE, "--ref", "main", "--arg", `A=@${dir}/largest`], fake);
      assert.strictEqual(fits.code, EXIT.ok);
      assert.deepStrictEqual(fake.sent.findLast((one) => one.method === "POST")?.body, {
        repository: REPOSITORY,
        ref: "main",
        args: { A: { value: largest } },
      });

      const sent = fake.sent.length;
      const huge = yield* alloco([...CREATE, "--ref", "main", "--arg", `A=@${dir}/huge`], fake);
      assert.strictEqual(huge.code, EXIT.invalid);
      assert.include(huge.err.join("\n"), `--arg A: ${dir}/huge holds more than 4096 bytes`);

      // An endless pipe still ends: only the first bytes past the limit are read.
      const endless = Stream.forever(Stream.make(new Uint8Array(1024).fill(120)));
      const piped = yield* alloco([...CREATE, "--ref", "main", "--secret-arg", "KEY=@-"], fake, {
        stdin: endless,
      });
      assert.strictEqual(piped.code, EXIT.invalid);
      assert.include(piped.err.join("\n"), "--secret-arg KEY: stdin holds more than 4096 bytes");
      assert.strictEqual(fake.sent.length, sent);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("waits for nothing when the build to cancel had already ended", () =>
    Effect.gen(function* () {
      // The operation that built it is pruned: any other read answers 404.
      const fake = node(({ method, path }) =>
        method === "POST" && path === `/v1/builds/${BUILD}/cancel`
          ? { status: 200, json: SUCCEEDED }
          : undefined,
      );
      const ran = yield* alloco(["build", "cancel", BUILD], fake);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.lengthOf(fake.sent, 1);
    }),
  );

  it.effect("cancels a build, and ends each refusal with its status's code", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method === "POST" && path === `/v1/builds/${BUILD}/cancel`) {
          return { status: 200, json: buildJson() };
        }
        if (path === `/v1/operations/${OPERATION}`) return operationAt(OPERATION, "cancelled");
        if (path === `/v1/builds/${BUILD}`) {
          return {
            status: 200,
            json: { cursor: CURSOR, build: buildJson({ state: "cancelled" }) },
          };
        }
        if (method === "POST" && path === `/v1/projects/${PROJECT}/builds`) {
          return {
            status: 409,
            json: {
              type: "https://alloco.dev/problems/conflict",
              title: "Conflicts with the current state.",
              status: 409,
              code: "build_busy",
              detail: "Another build is running on this node. Try again once it finishes.",
            },
          };
        }
        return undefined;
      });
      const cancelled = yield* alloco(["build", "cancel", BUILD], fake);
      assert.strictEqual(cancelled.code, EXIT.ok);
      assert.include(cancelled.out, `id:          ${BUILD}`);
      assert.deepInclude(fake.sent[0], { method: "POST", path: `/v1/builds/${BUILD}/cancel` });
      const json = yield* alloco(["build", "cancel", BUILD, "--json"], fake);
      const printedJson = yield* parsed(json.out.join("\n"));
      assert.deepInclude(printedJson, buildJson({ state: "cancelled" }));
      assert.nestedPropertyVal(printedJson, "operation.state", "cancelled");

      const busy = yield* alloco([...CREATE, "--ref", "main"], fake);
      assert.strictEqual(busy.code, EXIT.conflict);
      assert.include(busy.err, "  code: build_busy");
      const missing = yield* alloco(["build", "log", BUILD], fake);
      assert.strictEqual(missing.code, EXIT.notFound);
    }),
  );

  it.effect("refuses bad usage before anything is sent", () =>
    Effect.gen(function* () {
      const fake = node(() => undefined);
      const runs = [
        ["build", "get", "nope"],
        ["build", "list"],
        ["build", "list", "--project", PROJECT, "--before", "op_1"],
        ["build", "list", "--project", PROJECT, "--limit", "201"],
        ["build", "create", "--project", PROJECT, "--repository", "http://github.com/a/b"],
        [...CREATE, "--ref", ""],
        [...CREATE, "--ref", "main", "--context", "../up"],
        [...CREATE, "--ref", "main", "--integration", "github"],
        [...CREATE, "--ref", "main", "--arg", "A=1", "--secret-arg", "A=2"],
        [...CREATE, "--ref", "main", "--arg", "1A=1"],
        [...CREATE, "--ref", "main", "--arg", "A"],
        [...CREATE, "--ref", "main", "--arg", "A=1", "--arg", "A=2"],
        [...CREATE, "--ref", "main", "--args-from", "bld"],
        ["build", "log", BUILD, "--after", "-1"],
      ];
      for (const argv of runs) {
        const refused = yield* alloco(argv, fake);
        assert.strictEqual(refused.code, EXIT.invalid, argv.join(" "));
      }
      assert.deepStrictEqual(fake.sent, []);
    }),
  );

  describe("log", () => {
    const LINES = ["Step 1/3 : FROM node:24", "Step 2/3 : COPY . .", "Successfully built"];
    const FIRST = {
      entries: [
        { seq: 1, text: LINES[0] },
        { seq: 2, text: LINES[1] },
      ],
      next: 2,
      done: false,
      epoch: "live-1",
      reset: false,
    };
    const LAST = {
      entries: [{ seq: 3, text: LINES[2] }],
      next: 3,
      done: true,
      epoch: "live-1",
      reset: false,
    };
    const IDLE = { entries: [], next: 2, done: false, epoch: "live-1", reset: false };

    /** A build printing two lines at once, then nothing for two polls, then the last and done. */
    const printing = () => {
      let polls = 0;
      const fake = node(({ method, path }) => {
        if (method === "GET" && path === `/v1/builds/${BUILD}`) {
          return { status: 200, json: { cursor: CURSOR, build: SUCCEEDED } };
        }
        if (!path.startsWith(`/v1/builds/${BUILD}/log`)) return undefined;
        polls++;
        if (!path.includes("after=")) return { status: 200, json: FIRST };
        if (polls < 4) return { status: 200, json: IDLE };
        return { status: 200, json: LAST };
      });
      return { ...fake, polls: () => polls };
    };

    /** Runs `argv` to its end on the live clock, polling again a millisecond after an empty page. */
    const followed = (argv: ReadonlyArray<string>, fake: Node) =>
      alloco(argv, fake).pipe(Effect.provideService(PollInterval, "1 millis"));

    it.effect("reads one page, saying where to read on while the build runs", () =>
      Effect.gen(function* () {
        const fake = printing();
        const page = yield* alloco(["build", "log", BUILD], fake);
        assert.deepStrictEqual(page.out, [LINES[0], LINES[1], "(continue with --after 2)"]);
        yield* alloco(["build", "log", BUILD, "--after", "2"], fake);
        assert.strictEqual(fake.sent[1]?.path, `/v1/builds/${BUILD}/log?after=2`);
        const json = yield* alloco(["build", "log", BUILD, "--json"], fake);
        const printedJson = yield* parsed(json.out.join("\n"));
        assert.deepStrictEqual(printedJson, FIRST);
      }),
    );

    it.live("follows the log until the build is done, then says how it ended", () =>
      Effect.gen(function* () {
        const fake = printing();
        const ran = yield* followed(["build", "log", BUILD, "--follow"], fake);
        assert.strictEqual(ran.code, EXIT.ok);
        assert.deepStrictEqual(ran.out, [...LINES, `== ${BUILD} succeeded`]);
        assert.strictEqual(fake.polls(), 4);
      }),
    );

    it.live("ends 1 when the build it followed failed, in JSON too", () =>
      Effect.gen(function* () {
        const error = "Loading the image ran past its 1-minute limit.";
        const failing = () =>
          node(({ method, path }) => {
            if (method === "GET" && path === `/v1/builds/${BUILD}`) {
              const build = { ...SUCCEEDED, state: "failed", error };
              return { status: 200, json: { cursor: CURSOR, build } };
            }
            return path.startsWith(`/v1/builds/${BUILD}/log`)
              ? { status: 200, json: LAST }
              : undefined;
          });
        const ran = yield* followed(["build", "log", BUILD, "--follow"], failing());
        assert.strictEqual(ran.code, EXIT.failed);
        assert.deepStrictEqual(ran.out, [LINES[2], `== ${BUILD} failed: ${error}`]);
        const json = yield* followed(["build", "log", BUILD, "-f", "--json"], failing());
        assert.strictEqual(json.code, EXIT.failed);
      }),
    );

    it.live("stops following after --timeout, saying where to read on, and ends 8", () =>
      Effect.gen(function* () {
        const fake = node(({ path }) => {
          if (!path.startsWith(`/v1/builds/${BUILD}/log`)) return undefined;
          return { status: 200, json: path.includes("after=") ? IDLE : FIRST };
        });
        const ran = yield* alloco(
          ["build", "log", BUILD, "--follow", "--timeout", "1s"],
          fake,
        ).pipe(Effect.provideService(PollInterval, "50 millis"));
        assert.strictEqual(ran.code, EXIT.waitTimedOut);
        assert.deepStrictEqual(ran.out, [LINES[0], LINES[1]]);
        assert.deepStrictEqual(ran.err, [
          `stopped following ${BUILD}; resume with: alloco build log ${BUILD} --after 2`,
        ]);
      }),
    );

    it.live("also bounds the final build status read by --timeout", () =>
      Effect.gen(function* () {
        const fake = node(({ path }) => {
          if (path.startsWith(`/v1/builds/${BUILD}/log`)) return { status: 200, json: LAST };
          if (path === `/v1/builds/${BUILD}`) {
            return { status: 200, json: { cursor: CURSOR, build: SUCCEEDED }, delay: "5 seconds" };
          }
          return undefined;
        });
        const ran = yield* alloco(
          ["build", "log", BUILD, "--follow", "--timeout", "1s"],
          fake,
        ).pipe(Effect.provideService(PollInterval, "50 millis"));
        assert.strictEqual(ran.code, EXIT.waitTimedOut);
        assert.deepStrictEqual(ran.err, [
          `stopped following ${BUILD}; resume with: alloco build log ${BUILD} --after 3`,
        ]);
      }),
    );

    it.live("reads the log again from its start once alloco renumbered it", () =>
      Effect.gen(function* () {
        const fake = node(({ method, path }) => {
          if (method === "GET" && path === `/v1/builds/${BUILD}`) {
            return { status: 200, json: { cursor: CURSOR, build: SUCCEEDED } };
          }
          if (!path.startsWith(`/v1/builds/${BUILD}/log`)) return undefined;
          if (!path.includes("after=")) return { status: 200, json: FIRST };
          const all = [...FIRST.entries, ...LAST.entries];
          return {
            status: 200,
            json: { entries: all, next: 3, done: true, epoch: "journal", reset: true },
          };
        });
        const ran = yield* followed(["build", "log", BUILD, "--follow"], fake);
        assert.strictEqual(ran.code, EXIT.ok);
        assert.strictEqual(fake.sent[1]?.path, `/v1/builds/${BUILD}/log?after=2&epoch=live-1`);
        assert.deepStrictEqual(ran.out, [LINES[0], LINES[1], ...LINES, `== ${BUILD} succeeded`]);
        assert.deepStrictEqual(ran.err, [
          `== log renumbered for ${BUILD}; replaying from the start`,
        ]);
      }),
    );

    it.effect("interrupted mid-page, reads on after the last line it printed", () =>
      Effect.gen(function* () {
        const fake = node(({ path }) =>
          path.startsWith(`/v1/builds/${BUILD}/log`)
            ? { status: 200, json: { ...FIRST, entries: [...FIRST.entries, LAST.entries[0]] } }
            : undefined,
        );
        const printed = capturing();
        let following: Fiber.Fiber<unknown, unknown> | undefined;
        const log: Console.Console["log"] = (...args) => {
          printed.console.log(...args);
          // Ctrl-C lands between two lines of one page.
          if (args[0] === LINES[0]) following?.interruptUnsafe();
        };
        const console = new Proxy(printed.console, {
          get: (target, key) => (key === "log" ? log : Reflect.get(target, key, target)),
        });
        following = yield* Effect.forkChild(
          alloco(["build", "log", BUILD, "--follow"], fake, { printed: { ...printed, console } }),
        );
        yield* Fiber.await(following);
        assert.deepStrictEqual(printed.out, [LINES[0]]);
        assert.deepStrictEqual(printed.err, [
          `stopped following ${BUILD}; resume with: alloco build log ${BUILD} --after 1`,
        ]);
      }),
    );

    it.effect("keeps one JSON document per line when the node fails mid-follow", () =>
      Effect.gen(function* () {
        const fake = node(({ path }) => {
          if (!path.startsWith(`/v1/builds/${BUILD}/log`)) return undefined;
          if (!path.includes("after=")) return { status: 200, json: FIRST };
          return {
            status: 500,
            json: { type: "about:blank", title: "Internal Server Error", status: 500 },
          };
        });
        const ran = yield* alloco(["build", "log", BUILD, "--follow", "--json"], fake);
        assert.strictEqual(ran.code, EXIT.failed);
        const stdout = ran.out.join("\n").split("\n");
        assert.strictEqual(stdout.length, 2);
        const lines = yield* Effect.forEach(stdout, parsed, { concurrency: 1 });
        assert.deepStrictEqual(lines[0], FIRST);
        assert.deepInclude(lines[1], {
          error: { type: "about:blank", title: "Internal Server Error", status: 500 },
        });
        assert.deepStrictEqual(ran.err, []);
      }),
    );
  });
});
