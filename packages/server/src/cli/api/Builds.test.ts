import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";

import { PollInterval } from "./Builds.ts";
import * as Commands from "./Commands.ts";
import { EXIT, run } from "./Exit.ts";
import { capturing, exitCode } from "./TestOutput.ts";

const ORIGIN = "http://127.0.0.1:4180";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const BUILD = "bld_01m83gn9e8ef7bz15dxksj99sv";
const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const REQUEST = "req_01m83gn9e8ef7bz15dxksj99sv";
const INTEGRATION = "int_01m83gn9e8ef7bz15dxksj99sv";
const REPOSITORY = "https://github.com/acme/app";
const CURSOR = "boot1:7";

/** A build as `/v1` sends it. */
const wire = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: BUILD,
  projectId: PROJECT,
  repository: REPOSITORY,
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  commit: null,
  imageId: null,
  imageBytes: null,
  imageAvailable: false,
  state: "running",
  error: null,
  operationId: OPERATION,
  actor: "system",
  createdAt: "2026-11-23T10:00:00.000Z",
  finishedAt: null,
  ...overrides,
});

const SUCCEEDED = wire({
  commit: "a".repeat(40),
  imageId: `sha256:${"b".repeat(64)}`,
  imageBytes: 2048,
  imageAvailable: true,
  state: "succeeded",
  finishedAt: "2026-11-23T10:05:00.000Z",
});

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly approval: string | undefined;
  readonly body: unknown;
}

interface Answer {
  readonly status: number;
  readonly json?: unknown;
}

const NOT_FOUND: Answer = {
  status: 404,
  json: { type: "https://alloco.dev/problems/not-found", title: "Resource not found", status: 404 },
};

const decoder = new TextDecoder();
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeEffect(Json);
/** One JSON document a run printed. */
const parsed = (text: string | undefined) => Effect.orDie(decodeJson(text ?? "null"));

/** A node answering each request from `script`, 404 for anything it leaves out; what was sent. */
const node = (script: (sent: Sent) => Answer | undefined) => {
  const sent: Array<Sent> = [];
  const client = HttpClient.make(
    Effect.fnUntraced(function* (request, url) {
      const body = request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "";
      const one: Sent = {
        method: request.method,
        path: `${url.pathname}${url.search}`,
        approval: request.headers["x-alloco-approval"],
        body: body === "" ? undefined : yield* parsed(body),
      };
      sent.push(one);
      const answer = script(one) ?? NOT_FOUND;
      const text = answer.json === undefined ? null : yield* Effect.orDie(encodeJson(answer.json));
      return HttpClientResponse.fromWeb(
        request,
        new Response(text, {
          status: answer.status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return { sent, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

type Node = ReturnType<typeof node>;

/** `alloco argv` against `fake` as an agent token, printing into `printed`. */
const running = (argv: ReadonlyArray<string>, fake: Node, printed: ReturnType<typeof capturing>) =>
  run(Commands.root([]), argv).pipe(
    Effect.provideService(Console.Console, printed.console),
    Effect.provide([
      Stdio.layerTest({}),
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          HOME: "/nonexistent",
          ALLOCO_CONFIG_DIR: "/nonexistent/alloco",
          ALLOCO_URL: ORIGIN,
          ALLOCO_TOKEN: "agent-secret",
        }),
      ),
      NodeServices.layer,
      fake.layer,
    ]),
  );

/** One `alloco` run to its end: its exit code and what it printed. */
const alloco = (argv: ReadonlyArray<string>, fake: Node) => {
  const printed = capturing();
  return running(argv, fake, printed).pipe(
    Effect.exit,
    Effect.map((exit) => ({ code: exitCode(exit), out: printed.out, err: printed.err })),
  );
};

const CREATE = ["build", "create", "--project", PROJECT, "--repository", REPOSITORY];

describe("cli/api/Builds", () => {
  it.effect("lists and reads builds as a table and fields, or in wire shape", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method === "GET" && path === `/v1/projects/${PROJECT}/builds`) {
          return { status: 200, json: { cursor: CURSOR, builds: [SUCCEEDED, wire()] } };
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
      ]);
      const read = yield* alloco(["build", "get", BUILD], fake);
      assert.includeMembers(read.out, [
        `image:       sha256:${"b".repeat(64)} (2 KiB)`,
        "state:       succeeded",
        `operation:   ${OPERATION}`,
      ]);
      const json = yield* alloco(["build", "get", BUILD, "--json"], fake);
      const printedJson = yield* parsed(json.out.join("\n"));
      assert.deepStrictEqual(printedJson, { cursor: CURSOR, build: SUCCEEDED });
    }),
  );

  it.effect("starts a build under its approval and names the build it runs", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method === "POST" && path === `/v1/projects/${PROJECT}/builds`) {
          return { status: 202, json: { operationId: OPERATION, buildId: BUILD } };
        }
        return undefined;
      });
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
          "--approval",
          REQUEST,
        ],
        fake,
      );
      assert.strictEqual(started.code, EXIT.ok);
      assert.deepStrictEqual(started.out, [
        `started ${BUILD} (${OPERATION}); stream logs with: alloco build log ${BUILD} --follow`,
      ]);
      assert.deepStrictEqual(fake.sent[0], {
        method: "POST",
        path: `/v1/projects/${PROJECT}/builds`,
        approval: REQUEST,
        body: {
          repository: REPOSITORY,
          ref: "v1.2",
          context: "web",
          dockerfile: "Dockerfile.prod",
          integrationId: INTEGRATION,
        },
      });

      const json = yield* alloco([...CREATE, "--ref", "main", "--json"], fake);
      const printedJson = yield* parsed(json.out.join("\n"));
      assert.deepStrictEqual(printedJson, {
        operationId: OPERATION,
        buildId: BUILD,
      });
      const posted = Arr.filter(fake.sent, (one) => one.method === "POST");
      assert.isUndefined(posted[1]?.approval, "no approval when none is given");
      assert.deepStrictEqual(posted[1]?.body, { repository: REPOSITORY, ref: "main" });
    }),
  );

  it.effect("ends 6 with the request to retry under when a create waits on approval", () =>
    Effect.gen(function* () {
      const fake = node(({ method }) =>
        method === "POST"
          ? { status: 202, json: { status: "approval_required", requestId: REQUEST } }
          : undefined,
      );
      const asked = yield* alloco([...CREATE, "--ref", "main"], fake);
      assert.strictEqual(asked.code, EXIT.approvalPending);
      assert.deepStrictEqual(asked.out, []);
      assert.strictEqual(asked.err[0], `approval required: request ${REQUEST}`);
      assert.include(asked.err[1] ?? "", `retry with --approval ${REQUEST}`);
      const json = yield* alloco([...CREATE, "--ref", "main", "--json"], fake);
      assert.strictEqual(json.code, EXIT.approvalPending);
      const printedJson = yield* parsed(json.out.join("\n"));
      assert.deepStrictEqual(printedJson, {
        status: "approval_required",
        requestId: REQUEST,
        expiresAt: null,
      });
      assert.deepStrictEqual(
        Arr.filter(fake.sent, (one) => one.path.startsWith("/v1/projects/")).length,
        2,
        "a create that ran nothing has no build to look up",
      );
    }),
  );

  it.effect(
    "cancels a build under its approval, and ends each refusal with its status's code",
    () =>
      Effect.gen(function* () {
        const fake = node(({ method, path }) => {
          if (method === "POST" && path === `/v1/builds/${BUILD}/cancel`) {
            return { status: 200, json: wire() };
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
        const cancelled = yield* alloco(["build", "cancel", BUILD, "--approval", REQUEST], fake);
        assert.strictEqual(cancelled.code, EXIT.ok);
        assert.include(cancelled.out, `id:          ${BUILD}`);
        assert.deepInclude(fake.sent[0], { method: "POST", approval: REQUEST });
        const json = yield* alloco(["build", "cancel", BUILD, "--json"], fake);
        const printedJson = yield* parsed(json.out.join("\n"));
        assert.deepStrictEqual(printedJson, wire());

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
        ["build", "create", "--project", PROJECT, "--repository", "http://github.com/a/b"],
        [...CREATE, "--ref", ""],
        [...CREATE, "--ref", "main", "--context", "../up"],
        [...CREATE, "--ref", "main", "--integration", "github"],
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
          running(["build", "log", BUILD, "--follow"], fake, { ...printed, console }),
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
