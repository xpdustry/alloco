/** Changes the node runs as operations end, for the CLI, only when those operations end. */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { PollInterval, PollPatience } from "./Calls.ts";
import { EXIT } from "./Exit.ts";
import { Interactive, InteractiveErr } from "./Render.ts";
import { type Answer, alloco, node, operationAt } from "./TestNode.ts";

const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const EXTRACT = ["file", "extract", UNIT, "/data/world.zip", "/data/world"];

const EXISTS = {
  type: "https://alloco.dev/problems/conflict",
  title: "Request conflicts with the current state",
  status: 409,
  code: "already_exists",
  detail: "/data/world/level.dat already exists",
};

/** A node accepting the extract, then answering each read of its operation from `states`. */
const extracting = (states: ReadonlyArray<Answer>, flags: ReadonlyArray<string> = []) => {
  let reads = 0;
  const fake = node(({ method, path }) => {
    if (method === "POST" && path === `/v1/units/${UNIT}/files/extract`) {
      return { status: 202, json: { operationId: OPERATION } };
    }
    if (method === "GET" && path === `/v1/operations/${OPERATION}`) {
      reads += 1;
      return states[Math.min(reads, states.length) - 1];
    }
    return undefined;
  });
  return alloco([...EXTRACT, ...flags], fake).pipe(
    Effect.provideService(PollInterval, "1 millis"),
    Effect.provideService(PollPatience, "200 millis"),
    Effect.map((ran) => ({ ...ran, reads: Arr.filter(fake.sent, (one) => one.method === "GET") })),
  );
};

describe("cli/api files", () => {
  it.live("waits for the operation an extract started to end before it says so", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "done"),
      ]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.strictEqual(ran.reads.length, 3);
      assert.deepStrictEqual(ran.out, [
        `extracted /data/world.zip into /data/world (${OPERATION})`,
      ]);
      const unwaited = yield* extracting([], ["--no-wait"]);
      assert.strictEqual(unwaited.code, EXIT.ok);
      assert.isEmpty(unwaited.reads);
      assert.deepStrictEqual(unwaited.out, [
        `started ${OPERATION}; follow it with: alloco operation wait ${OPERATION}`,
      ]);
    }),
  );

  it.live("exits as the problem a refused operation recorded says", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([operationAt(OPERATION, "failed", { problem: EXISTS })]);
      assert.strictEqual(ran.code, EXIT.conflict, ran.err.join("\n"));
      assert.include(ran.err.join("\n"), "/data/world/level.dat already exists");
      assert.deepStrictEqual(ran.out, []);
    }),
  );

  it.live("exits 7 with the operation's error when it failed without a problem", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([
        operationAt(OPERATION, "failed", { error: "the helper container exited 137" }),
      ]);
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.deepStrictEqual(ran.err, [
        `error: operation ${OPERATION} failed`,
        "  detail: the helper container exited 137",
      ]);
    }),
  );

  it.live("says once which operation it waits for on a terminal, and nothing elsewhere", () =>
    Effect.gen(function* () {
      const running = [
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "done"),
      ];
      const ran = yield* extracting(running).pipe(Effect.provideService(InteractiveErr, true));
      assert.deepStrictEqual(ran.err, [
        `Waiting for files.extract ${OPERATION} to end; Ctrl-C stops waiting, not the operation.`,
      ]);
      const piped = yield* extracting(running).pipe(Effect.provideService(InteractiveErr, false));
      assert.deepStrictEqual(piped.err, []);
    }),
  );

  it.live("keeps following through a node restart, and gives up on one that stays gone", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([
        operationAt(OPERATION, "running"),
        { status: 502 },
        { status: 0 },
        { status: 503 },
        operationAt(OPERATION, "done"),
      ]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.strictEqual(ran.reads.length, 5);
      const gone = yield* extracting([operationAt(OPERATION, "running"), { status: 504 }]);
      assert.strictEqual(gone.code, EXIT.waitTimedOut, "whether it ended is unknown");
      assert.isAbove(gone.reads.length, 3);
    }),
  );

  it.live("stops at once on a read the node refused, saying the extract was accepted", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([operationAt(OPERATION, "running"), { status: 404 }]);
      assert.strictEqual(ran.code, EXIT.waitTimedOut);
      assert.strictEqual(ran.reads.length, 2);
      assert.match(
        ran.err[0] ?? "",
        /^error: the node accepted the change but the outcome is unknown: /u,
      );
    }),
  );

  describe("managed files", () => {
    const entry = (name: string, managed?: "readable" | "hidden") => ({
      name,
      type: "file",
      size: 12,
      modifiedAt: "2026-12-06T12:00:00.000Z",
      mode: "0644",
      ...(managed === undefined ? {} : { managed }),
    });
    const listing = {
      path: "/data",
      truncated: false,
      entries: [
        entry("server.properties", "readable"),
        entry("secrets.env", "hidden"),
        entry("world.dat"),
      ],
    };
    const server = () =>
      node(({ method, path }) => {
        if (method === "GET" && path.startsWith(`/v1/units/${UNIT}/files?`)) {
          return { status: 200, json: listing };
        }
        if (method === "PUT") return { status: 200, json: { version: '"v3"' } };
        return undefined;
      });

    it.effect("writes stdin with --from -, byte for byte", () =>
      Effect.gen(function* () {
        const fake = server();
        const binary = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x0a, 0xc3]);
        const ran = yield* alloco(
          ["file", "write", UNIT, "/data/world.dat", "--from", "-", "--version", "*"],
          fake,
          { stdin: Stream.make(binary) },
        );
        assert.strictEqual(ran.code, EXIT.ok);
        const put = fake.sent.find((one) => one.method === "PUT");
        assert.deepStrictEqual(put?.body, binary);
      }),
    );

    it.effect("lists which files alloco writes before every start", () =>
      Effect.gen(function* () {
        const ran = yield* alloco(["file", "list", UNIT, "/data"], server());
        assert.strictEqual(ran.code, EXIT.ok);
        assert.match(ran.out[0] ?? "", / MANAGED$/u);
        assert.match(ran.out[1] ?? "", /^server\.properties .* yes$/u);
        assert.match(ran.out[2] ?? "", /^secrets\.env .* hidden$/u);
        assert.match(ran.out[3] ?? "", /^world\.dat .* -$/u);
      }),
    );

    it.effect("warns that a write to a managed file is undone at the next start", () =>
      Effect.gen(function* () {
        const write = (at: string) =>
          alloco(["file", "write", UNIT, at, "--content", "motd=hi", "--version", "*"], server());
        const managed = yield* write("/data/server.properties");
        assert.strictEqual(managed.code, EXIT.ok);
        assert.include(
          managed.err.join("\n"),
          "warning: alloco writes /data/server.properties from a managed file before every start",
        );
        const plain = yield* write("/data/world.dat");
        assert.strictEqual(plain.code, EXIT.ok);
        assert.deepStrictEqual(plain.err, []);
        const fake = server();
        const json = yield* alloco(
          [
            "file",
            "write",
            UNIT,
            "/data/server.properties",
            "--content",
            "x",
            "--version",
            "*",
            "--json",
          ],
          fake,
        );
        assert.strictEqual(json.code, EXIT.ok);
        assert.deepStrictEqual(json.err, []);
        assert.deepStrictEqual(
          fake.sent.map((one) => one.method),
          ["PUT"],
          "under --json nothing is read for a warning",
        );
      }),
    );
  });

  describe("managed-file show", () => {
    const FILE = "mfl_01m83gn9e8ef7bz15dxksj99sv";
    const CONTENT = "{\n\tadmin off\n}\n";
    const shown = (interactive: boolean, flags: ReadonlyArray<string> = []) =>
      alloco(
        ["managed-file", "show", FILE, ...flags],
        node(({ method, path }) => {
          if (method !== "GET") return undefined;
          if (path === `/v1/resources/${FILE}/parent`) {
            return { status: 200, json: { id: FILE, parentId: UNIT } };
          }
          if (path === `/v1/units/${UNIT}/managed-files`) {
            const file = {
              id: FILE,
              unitId: UNIT,
              target: "/etc/caddy/Caddyfile",
              executable: false,
              templated: false,
              content: CONTENT,
              bytes: CONTENT.length,
              large: false,
              revision: 2,
              createdAt: "2026-12-16T00:00:00.000Z",
            };
            return { status: 200, json: { cursor: "0:1", files: [file] } };
          }
          return undefined;
        }),
      ).pipe(Effect.provideService(Interactive, interactive));

    it.effect("prints the text with its lines and tabs, on a terminal or piped", () =>
      Effect.gen(function* () {
        for (const interactive of [true, false]) {
          const ran = yield* shown(interactive);
          assert.strictEqual(ran.code, EXIT.ok);
          assert.strictEqual(ran.out.join("\n"), CONTENT);
        }
        const json = yield* shown(false, ["--json"]);
        assert.strictEqual(json.code, EXIT.ok);
        assert.include(json.out.join("\n"), '"content": "{\\n\\tadmin off\\n}\\n"');
      }),
    );
  });
});
