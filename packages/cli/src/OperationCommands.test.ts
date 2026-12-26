/**
 * Every `/v1` endpoint whose answer names an operation has the commands that send it listed here,
 * and each of them waits for that operation unasked, returns at once with `--no-wait`, answers
 * `--json` in one shape either way, and sends nothing when given `--no-wait` with `--timeout`. A
 * new endpoint that starts an operation fails here until a command for it does all of that.
 */
import { Api } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpApi } from "effect/http-api";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import {
  type Answer,
  alloco,
  BUILD,
  buildJson,
  CURSOR,
  node,
  OPERATION,
  operationAt,
  parsed,
  PROJECT,
  UNIT,
  unitJson,
} from "./TestApi.ts";

const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";
const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";
const UPLOAD = "upl_01m83gn9e8ef7bz15dxksj99sv";
const READ = `/v1/operations/${OPERATION}`;

const ACCEPTED: Answer = { status: 202, json: { operationId: OPERATION } };
const CHANGED: Answer = { status: 200, json: { unit: unitJson(4), operationId: OPERATION } };
const RUNNING = operationAt(OPERATION, "running");

/** Whether a JSON Schema document names an operation ID anywhere, as a key, a reference or a value. */
const namesOperation = (value: unknown): boolean => {
  if (Predicate.isString(value)) return /OperationId|operationId/u.test(value);
  if (!Predicate.isObject(value) && !Array.isArray(value)) return false;
  // A volume names the operation that left its files incomplete, even on an unrelated edit.
  return Object.entries(value).some(
    ([key, inner]) => key !== "incomplete" && (key === "operationId" || namesOperation(inner)),
  );
};

/** The endpoints whose answer names an operation: the ones that start one. */
const starting = () => {
  const found: Array<string> = [];
  HttpApi.reflect(Api, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint, successes }) => {
      if (endpoint.method === "GET") return;
      const names = Arr.some([...successes.values()].flat(), (schema) =>
        namesOperation(Schema.toJsonSchemaDocument(schema)),
      );
      if (names) found.push(`${group.identifier}.${endpoint.identifier}`);
    },
  });
  return found;
};

interface Run {
  /** After `alloco`; `FILE` stands for a local file of ten bytes. */
  readonly argv: ReadonlyArray<string>;
  /** What the node answers each change with. */
  readonly answer: (method: string, path: string) => Answer | undefined;
  readonly stdin?: string;
}

const always =
  (answer: Answer): Run["answer"] =>
  () =>
    answer;

const upload = (offset: number) => ({
  id: UPLOAD,
  path: "/data/world.zip",
  offset,
  totalBytes: 10,
  chunkBytes: 16,
  expiresAt: "2026-12-06T12:00:00.000Z",
});

const UPLOADED = {
  id: BACKUP,
  projectId: PROJECT,
  policyId: null,
  kind: "uploaded",
  volume: { id: VOLUME, name: "world" },
  destination: { kind: "local" },
  state: "done",
  sizeBytes: 10,
  sha256: "0".repeat(64),
  includesManagedFiles: false,
  saveUnconfirmed: false,
  format: "tar.zst",
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: "2026-12-07T12:00:01.000Z",
  expiresAt: "2026-12-08T12:00:01.000Z",
};

const COMMANDS: Readonly<Record<string, ReadonlyArray<Run>>> = {
  "catalog.createUnit": [
    {
      argv: ["unit", "create", "--project", PROJECT, "-"],
      answer: always({ ...CHANGED, status: 201 }),
      stdin: '{"name":"web","kind":"app","process":{"image":"nginx:1.27"}}',
    },
  ],
  "catalog.updateUnit": [
    {
      argv: ["unit", "edit", UNIT, "--image", "nginx", "--revision", "4"],
      answer: always(CHANGED),
    },
  ],
  "catalog.deleteUnit": [{ argv: ["unit", "delete", UNIT], answer: always(ACCEPTED) }],
  "runtime.deployUnit": [
    {
      argv: ["unit", "deploy", UNIT],
      answer: always({
        status: 200,
        json: { unitId: UNIT, operationId: OPERATION, buildId: null },
      }),
    },
  ],
  "runtime.runInstall": [{ argv: ["unit", "install", UNIT], answer: always(ACCEPTED) }],
  "runtime.runUpdate": [{ argv: ["unit", "update", UNIT], answer: always(ACCEPTED) }],
  "runtime.runReinstall": [{ argv: ["unit", "reinstall", UNIT], answer: always(ACCEPTED) }],
  "operations.cancelOperation": [
    {
      argv: ["operation", "cancel", OPERATION],
      answer: always({
        status: 200,
        json: Predicate.hasProperty(RUNNING.json, "operation") ? RUNNING.json.operation : null,
      }),
    },
  ],
  "operations.recoverOperation": [
    {
      argv: ["operation", "recover", OPERATION, "retry"],
      answer: always({
        status: 200,
        json: Predicate.hasProperty(RUNNING.json, "operation") ? RUNNING.json.operation : null,
      }),
    },
  ],
  "files.renameFile": [
    { argv: ["file", "rename", UNIT, "/data/a", "/data/b"], answer: always(ACCEPTED) },
  ],
  "files.deleteFile": [{ argv: ["file", "delete", UNIT, "/data/a"], answer: always(ACCEPTED) }],
  "files.extractArchive": [
    { argv: ["file", "extract", UNIT, "/data/a.zip", "/data/a"], answer: always(ACCEPTED) },
  ],
  "files.compressArchive": [
    { argv: ["file", "compress", UNIT, "/data/a", "/data/a.zip"], answer: always(ACCEPTED) },
    {
      argv: ["file", "compress", UNIT, "/data/a", "/data/b", "/data/ab.zip"],
      answer: always(ACCEPTED),
    },
  ],
  "files.completeUpload": [
    {
      argv: ["file", "upload", UNIT, "/data/world.zip", "FILE", "--version", "new"],
      answer: (method, path) => {
        if (path === `/v1/units/${UNIT}/uploads`) return { status: 201, json: upload(0) };
        if (method === "PUT") return { status: 200, json: upload(10) };
        return path === `/v1/uploads/${UPLOAD}/complete` ? ACCEPTED : undefined;
      },
    },
  ],
  "backups.backUpVolume": [
    {
      argv: ["backup", "create", VOLUME],
      answer: always({ status: 202, json: { operationId: OPERATION, backupId: BACKUP } }),
    },
    {
      argv: ["volume", "export", VOLUME, "-o", "FILE"],
      answer: always({ status: 202, json: { operationId: OPERATION, backupId: BACKUP } }),
    },
  ],
  "backups.restoreBackup": [
    { argv: ["backup", "restore", BACKUP], answer: always(ACCEPTED) },
    {
      argv: ["volume", "import", VOLUME, "FILE", "--replace"],
      answer: (_method, path) =>
        path === `/v1/volumes/${VOLUME}/uploads` ? { status: 201, json: UPLOADED } : ACCEPTED,
    },
  ],
  "builds.createBuild": [
    {
      argv: [
        "build",
        "create",
        "--project",
        PROJECT,
        "--repository",
        "https://a.example/b",
        "--ref",
        "main",
      ],
      answer: always({ status: 202, json: { operationId: OPERATION, buildId: BUILD } }),
    },
  ],
  "system.clearBuildCache": [{ argv: ["build", "clear-cache"], answer: always(ACCEPTED) }],
  "builds.cancelBuild": [
    { argv: ["build", "cancel", BUILD], answer: always({ status: 200, json: buildJson() }) },
  ],
};

/** A node taking `run`'s change, whose operation is done at its first read. */
const nodeFor = (run: Run) =>
  node(({ method, path }) => {
    if (method !== "GET") return run.answer(method, path);
    if (path === READ) return operationAt(OPERATION, "done");
    if (path === `/v1/units/${UNIT}`)
      return { status: 200, json: { cursor: CURSOR, unit: unitJson(5) } };
    if (path === `/v1/builds/${BUILD}`) {
      return { status: 200, json: { cursor: CURSOR, build: buildJson({ state: "cancelled" }) } };
    }
    if (path === `/v1/backups/${BACKUP}/archive`) {
      return { status: 200, chunks: [new TextEncoder().encode("tar")] };
    }
    return undefined;
  });

const each = Effect.fn("each")(function* (
  check: (
    run: Run,
    argv: (...flags: ReadonlyArray<string>) => ReadonlyArray<string>,
  ) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const local = path.join(dir, "world.tar");
  yield* fs.writeFileString(local, "0123456789");
  for (const run of Arr.flatten(Object.values(COMMANDS))) {
    yield* check(run, (...flags) => [
      ...Arr.map(run.argv, (word) => (word === "FILE" ? local : word)),
      ...flags,
    ]);
  }
});

const ran = Effect.fn("ran")(function* (run: Run, argv: ReadonlyArray<string>) {
  const fake = nodeFor(run);
  const done = yield* alloco(argv, fake, run.stdin === undefined ? {} : { stdin: run.stdin }).pipe(
    Effect.provideService(Calls.PollInterval, "1 millis"),
  );
  return {
    ...done,
    reads: Arr.filter(fake.sent, (one) => one.path === READ).length,
    sent: fake.sent,
  };
});

describe("cli/api commands that start an operation", () => {
  it("lists every endpoint that starts one, and nothing else", () => {
    assert.deepStrictEqual(Object.keys(COMMANDS).toSorted(), starting().toSorted());
  });

  it.live("wait for it unasked, and return at once with --no-wait", () =>
    each((run, argv) =>
      Effect.gen(function* () {
        const waited = yield* ran(run, argv());
        const name = argv().join(" ");
        assert.strictEqual(waited.code, EXIT.ok, `${name}: ${waited.err.join("\n")}`);
        assert.isAbove(waited.reads, 0, `${name} waits`);
        const unwaited = yield* ran(run, argv("--no-wait"));
        assert.strictEqual(unwaited.code, EXIT.ok, `${name} --no-wait: ${unwaited.err.join("\n")}`);
        assert.strictEqual(unwaited.reads, 0, `${name} --no-wait reads nothing`);
        assert.include(unwaited.out.join("\n"), OPERATION, `${name} names what it started`);
      }),
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("answer --json with the operation as it ended, or null when not waited on", () =>
    each((run, argv) =>
      Effect.gen(function* () {
        const name = argv().join(" ");
        const waited = yield* ran(run, argv("--json"));
        const unwaited = yield* ran(run, argv("--json", "--no-wait"));
        const one = yield* parsed(waited.out.join("\n"));
        const other = yield* parsed(unwaited.out.join("\n"));
        assert.nestedPropertyVal(one, "operation.id", OPERATION, name);
        assert.nestedPropertyVal(other, "operation", null, name);
      }),
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.live("send nothing when given --no-wait with --timeout", () =>
    each((run, argv) =>
      Effect.gen(function* () {
        const both = yield* ran(run, argv("--no-wait", "--timeout", "5m"));
        const name = argv().join(" ");
        assert.strictEqual(both.code, EXIT.invalid, name);
        assert.include(both.err, "error: pass --no-wait or --timeout, not both", name);
        assert.isEmpty(both.sent, `${name} sent nothing`);
      }),
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
