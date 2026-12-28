/** A scripted `/v1` node and an `alloco` runner against it, for CLI tests. */
import * as BunServices from "@effect/platform-bun/BunServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { run } from "./CliErrors.ts";
import * as Commands from "./Commands.ts";
import { capturing, exitCode } from "./TestOutput.ts";

const ORIGIN = "http://127.0.0.1:4180";
export const CURSOR = "boot1:7";

export interface Sent {
  readonly method: string;
  readonly path: string;
  /** A JSON body as parsed, raw bytes otherwise (a stream's gathered), `undefined` without one. */
  readonly body: unknown;
}

export interface Answer {
  /** `0`: no answer at all, as when the node is unreachable. */
  readonly status: number;
  readonly json?: unknown;
  /** Bytes sent as a stream, one chunk per element. */
  readonly chunks?: ReadonlyArray<Uint8Array>;
  /** How long the node takes to answer. */
  readonly delay?: Duration.Input;
}

const NOT_FOUND: Answer = {
  status: 404,
  json: { type: "https://alloco.dev/problems/not-found", title: "Resource not found", status: 404 },
};

/** `GET /v1/operations/:id` answering with an operation in `state`, refused with `problem`. */
export const operationAt = (
  operationId: string,
  state: string,
  extra: { readonly error?: string; readonly problem?: unknown; readonly machine?: unknown } = {},
): Answer => ({
  status: 200,
  json: {
    cursor: CURSOR,
    operation: {
      id: operationId,
      kind: "files.extract",
      actor: "system",
      state,
      scope: "node",
      error: extra.error ?? null,
      problem: extra.problem ?? null,
      ...(extra.machine === undefined ? {} : { machine: extra.machine }),
      steps: [],
      outputCursor: null,
      createdAt: "2026-12-06T12:00:00.000Z",
      finishedAt: state === "running" ? null : "2026-12-06T12:00:01.000Z",
    },
  },
});

export const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
export const BUILD = "bld_01m83gn9e8ef7bz15dxksj99sv";
export const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
export const REPOSITORY = "https://github.com/acme/app";
export const AT = "2026-11-23T10:00:00.000Z";

export const IDS = {
  org: "org_01m83gn9e8ef7bz15dxksj99sv",
  project: PROJECT,
  unit: "unt_01m83gn9e8ef7bz15dxksj99sv",
  volume: "vol_01m83gn9e8ef7bz15dxksj99sv",
  port: "prt_01m83gn9e8ef7bz15dxksj99sv",
  domain: "dom_01m83gn9e8ef7bz15dxksj99sv",
  integration: "int_01m83gn9e8ef7bz15dxksj99sv",
  policy: "bpl_01m83gn9e8ef7bz15dxksj99sv",
  file: "mfl_01m83gn9e8ef7bz15dxksj99sv",
  range: "rng_01m83gn9e8ef7bz15dxksj99sv",
  run: "run_01m83gn9e8ef7bz15dxksj99sv",
  role: "rol_01m83gn9e8ef7bz15dxksj99sv",
  person: "per_01m83gn9e8ef7bz15dxksj99sv",
  membership: "mem_01m83gn9e8ef7bz15dxksj99sv",
  invite: "inv_01m83gn9e8ef7bz15dxksj99sv",
  token: "tok_01m83gn9e8ef7bz15dxksj99sv",
  alert: "alr_01m83gn9e8ef7bz15dxksj99sv",
  recipe: "rcp_01m83gn9e8ef7bz15dxksj99sv",
  recipe2: "rcp_01m83gn9e8ef7bz15dxksj99sw",
  revision: "rcv_01m83gn9e8ef7bz15dxksj99sv",
} as const;

export const parentRead = (id: string, parentId: string) => ({
  [`/v1/resources/${id}/parent`]: { id, parentId },
});

export const writes = (sent: ReadonlyArray<Sent>) => sent.filter((one) => one.method !== "GET");

/** Answers every write with `json` as `status`, and reads from `reads` by path. */
export const answering = (
  json: unknown,
  reads: Readonly<Record<string, unknown>> = {},
  status = 201,
) =>
  node(({ method, path }) =>
    method === "GET"
      ? reads[path] === undefined
        ? undefined
        : { status: 200, json: reads[path] }
      : { status, json },
  );

export const orgJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: IDS.org,
  name: "main",
  budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
  recipePolicy: { recipesOnly: false, allowedRecipeIds: [IDS.recipe] },
  portRanges: [],
  revision: 3,
  createdAt: AT,
  ...overrides,
});

export const recipeJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: IDS.recipe,
  slug: "paper",
  name: "Paper",
  shareGroups: [],
  builtIn: false,
  latestRevision: {
    id: IDS.revision,
    recipeId: IDS.recipe,
    number: 1,
    hash: "h",
    createdAt: AT,
    yaml: "name: Paper\n",
  },
  revision: 1,
  createdAt: AT,
  ...overrides,
});

export const integrationJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: IDS.integration,
  organisationId: IDS.org,
  name: "dns",
  kind: "cloudflare",
  address: "example.com",
  accessKeyId: null,
  username: null,
  hasCredential: true,
  discord: null,
  revision: 1,
  createdAt: AT,
  updatedAt: AT,
  ...overrides,
});

export const alertJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: IDS.alert,
  kind: "dependency_ready_timeout",
  severity: "warning",
  scope: `unit:${IDS.unit}`,
  subject: `unit:${IDS.unit}`,
  summary: "web started without waiting for db: it was not ready after 300 s",
  detail: { dependency: "db", waitedSeconds: 300 },
  occurrences: 1,
  raisedAt: AT,
  lastRaisedAt: AT,
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  ...overrides,
});

export const personJson = (
  id: string,
  username: string,
  roleId: string | null,
  disabled = false,
) => ({
  id,
  username,
  nodeMembership: roleId === null ? null : { id: IDS.membership, roleId },
  disabled,
  createdAt: AT,
  activeSessionCount: 1,
});

export const nodeSettingsJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  logLevel: "info",
  keepSystemBackups: 7,
  systemBackupS3: null,
  nodeName: null,
  hostName: "host-1",
  otlpEndpoint: null,
  hasOtlpHeaders: false,
  gatewayCpuMillis: 2000,
  gatewayMemoryMib: 1024,
  pendingRestart: [],
  restart: { supported: true, unsupportedReason: null },
  host: { cpuMillis: 4000, memoryMib: 8192 },
  revision: 4,
  ...overrides,
});

/** A build as `/v1` sends it. */
export const buildJson = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: BUILD,
  projectId: PROJECT,
  repository: REPOSITORY,
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  args: {},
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

export const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";

/** A stopped app with no process, as `GET /v1/units/:unitId` reads it. */
export const unitJson = (revision: number) => ({
  id: UNIT,
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  name: "web",
  kind: "app",
  recipeId: null,
  bridgeIp: "10.80.0.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  wantedState: "stopped",
  observedState: null,
  runtime: {
    cause: null,
    runId: null,
    startedAt: null,
    observedAt: null,
    ready: false,
    readyAt: null,
    readyLate: false,
    readinessProbe: null,
    deployId: null,
  },
  setup: null,
  config: null,
  startsAfter: [],
  revision,
  createdAt: "2026-12-06T12:00:00.000Z",
});

const decoder = new TextDecoder();
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeEffect(Json);

/** One JSON document a run printed. */
export const parsed = (text: string | undefined) => Effect.orDie(decodeJson(text ?? "null"));

const bodyOf = (request: Parameters<Parameters<typeof HttpClient.make>[0]>[0]) => {
  if (request.body._tag === "Stream") {
    return Stream.mkUint8Array(Stream.orDie(request.body.stream));
  }
  if (request.body._tag !== "Uint8Array") return Effect.undefined;
  return request.body.contentType.startsWith("application/json")
    ? Effect.orDie(decodeJson(decoder.decode(request.body.body)))
    : Effect.succeed<unknown>(request.body.body);
};

const streamed = (chunks: ReadonlyArray<Uint8Array>) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

/** A node answering each request from `script`, 404 for anything it leaves out; what was sent. */
export const node = (script: (sent: Sent) => Answer | undefined) => {
  const sent: Array<Sent> = [];
  /** Each request's headers, in the order of `sent`. */
  const headers: Array<Readonly<Record<string, string>>> = [];
  const client = HttpClient.make(
    Effect.fnUntraced(function* (request, url) {
      const one: Sent = {
        method: request.method,
        path: `${url.pathname}${url.search}`,
        body: yield* bodyOf(request),
      };
      sent.push(one);
      headers.push(request.headers);
      const answer = script(one) ?? NOT_FOUND;
      if (answer.delay !== undefined) yield* Effect.sleep(answer.delay);
      if (answer.status === 0) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "connection reset" }),
        });
      }
      if (answer.chunks !== undefined) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(streamed(answer.chunks), {
            status: answer.status,
            headers: { "content-type": "application/x-tar" },
          }),
        );
      }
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
  return { sent, headers, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

export type Node = ReturnType<typeof node>;

export interface Options {
  /** What stdin holds. */
  readonly stdin?: string | Stream.Stream<Uint8Array>;
  /** Where the run prints, for one the test interrupts. */
  readonly printed?: ReturnType<typeof capturing>;
  /** Environment variables besides the node's URL and an agent token. */
  readonly env?: Readonly<Record<string, string>>;
  /** What `ALLOCO_TOKEN` holds; `null` leaves it unset. */
  readonly token?: string | null;
}

const encoder = new TextEncoder();

/** One `alloco` run against `fake` as an agent token: its exit code and what it printed. */
export const alloco = (argv: ReadonlyArray<string>, fake: Node, options: Options = {}) => {
  const printed = options.printed ?? capturing();
  const stdout: Array<Uint8Array> = [];
  const stderr: Array<Uint8Array> = [];
  const into = (bytes: Array<Uint8Array>) => () =>
    Sink.forEach((chunk: string | Uint8Array) =>
      Effect.sync(() => {
        bytes.push(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }),
    );
  return run(Commands.root([]), argv).pipe(
    Effect.provideService(Console.Console, printed.console),
    Effect.provideService(
      Stdio.Stdio,
      Stdio.make({
        args: Effect.succeed([]),
        stderr: into(stderr),
        stdin:
          typeof options.stdin === "string"
            ? Stream.make(encoder.encode(options.stdin))
            : (options.stdin ?? Stream.empty),
        stdout: into(stdout),
      }),
    ),
    Effect.provide([
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          HOME: "/nonexistent",
          ALLOCO_CONFIG_DIR: "/nonexistent/alloco",
          ALLOCO_URL: ORIGIN,
          ...(options.token === null ? {} : { ALLOCO_TOKEN: options.token ?? "agent-secret" }),
          ...options.env,
        }),
      ),
      BunServices.layer,
      fake.layer,
    ]),
    Effect.exit,
    Effect.map((exit) => ({
      code: exitCode(exit),
      sent: fake.sent,
      out: printed.out,
      err: printed.err,
      stdout,
      stderr,
    })),
  );
};
