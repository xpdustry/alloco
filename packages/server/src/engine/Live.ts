import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Brand from "effect/Brand";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest, HttpClientResponse, type UrlParams } from "effect/http";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Bounded from "#fibers/Bounded.ts";
import * as TxScope from "#locks/TxScope.ts";

import { canonicalJson } from "./CanonicalJson.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
  EngineOffline,
  registryTimeout,
  RootlessEngine,
} from "./Errors.ts";
import * as Hardening from "./Hardening.ts";
import {
  Label,
  type Labels,
  type ResourceType,
  carries,
  filterPairs,
  isOwned,
  isOwnedEvent,
} from "./Labels.ts";
import * as Multiplexed from "./Multiplexed.ts";
import type {
  ContainerId,
  ContainerInspect,
  EngineEvent,
  EngineInfo,
  EngineShape,
  EnvValue,
  EventFilters,
  ImageInspect,
  LiveMounter,
  NetworkInspect,
  PathStat,
  RegistryAuth,
  VolumeInspect,
} from "./Objects.ts";
import * as Wire from "./Wire.ts";

/** Docker 29 serves API 1.44+; 1.54+ preserves full nanosecond `timeNano` precision on events. */
export const API_VERSION = "1.54";
/** Docker reads `since` as `<seconds>.<nanoseconds>` (moby `timetypes.ParseTimestamps`). */
const sinceParam = (nanos: bigint) =>
  `${nanos / 1_000_000_000n}.${String(nanos % 1_000_000_000n).padStart(9, "0")}`;

const BASE = `http://docker/v${API_VERSION}`;
const PATH_STAT_HEADER = "x-docker-container-path-stat";
const STOP_TIMEOUT_SECONDS = 10;
const CONTROL_TIMEOUT = Duration.seconds(30);
const STOP_SLACK = Duration.seconds(15);
// Longer than the daemon takes to give up on a registry, so its own answer is what fails.
const RESOLVE_TIMEOUT = Duration.minutes(2);
const UNPACK_FAILED = "Error unpacking image ";

/* Go's `os.FileMode` type bits, as the archive path-stat header carries them. */
const MODE_DIR = 2 ** 31;
const MODE_SYMLINK = 2 ** 27;
/** Device, named pipe, socket, character device and irregular. */
const MODE_OTHER_TYPES = [2 ** 26, 2 ** 25, 2 ** 24, 2 ** 21, 2 ** 19] as const;

export interface Options {
  readonly installation: string;
}

type Target = { readonly kind: EngineNotFound["kind"]; readonly id: string };

type DockerPath = string & Brand.Brand<"DockerPath">;
const DockerPath = Brand.nominal<DockerPath>();

const dockerPath = (
  parts: TemplateStringsArray,
  ...holes: ReadonlyArray<string | number>
): DockerPath =>
  DockerPath(
    Arr.reduce(
      holes,
      parts[0] ?? "",
      (path, hole, index) => path + encodeURIComponent(String(hole)) + (parts[index + 1] ?? ""),
    ),
  );

interface Send {
  readonly target?: Target | undefined;
  readonly query?: UrlParams.Input | undefined;
  readonly body?: unknown;
  readonly auth?: RegistryAuth | undefined;
}

/**
 * Docker decodes this header with Go's padded `base64.URLEncoding` (moby `authconfig.Decode`), so
 * Node's unpadded `base64url` would fail for two lengths in three and send the call anonymously.
 */
export const registryAuthHeader = (auth: RegistryAuth): string =>
  Buffer.from(
    canonicalJson({
      username: auth.username,
      password: Redacted.value(auth.password),
      serveraddress: auth.serveraddress,
    }),
  )
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_");

const withAuth =
  (auth: RegistryAuth | undefined) => (request: HttpClientRequest.HttpClientRequest) =>
    auth === undefined
      ? request
      : HttpClientRequest.setHeader(request, "X-Registry-Auth", registryAuthHeader(auth));

// Node sockets report clean peer close (`end`/`close` without error) as code 1000.
const isCleanClose = (error: Socket.SocketError) =>
  error.reason._tag === "SocketCloseError" && error.reason.code === 1000;

const offline = (operation: string) => (cause: unknown) => EngineOffline.make({ operation, cause });

export const refusalOf = Effect.fnUntraced(function* (
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
  target: Target | undefined,
) {
  const detail = yield* HttpClientResponse.schemaBodyJson(Wire.Refusal)(response).pipe(
    Effect.map((body) => body.message),
    Effect.orElseSucceed(() => `HTTP ${response.status}`),
  );
  switch (response.status) {
    case 400:
      return EngineBadRequest.make({ operation, detail });
    case 404:
      return EngineNotFound.make({
        operation,
        kind: target?.kind ?? "container",
        id: target?.id ?? "",
      });
    case 409:
      return EngineConflict.make({ operation, detail });
    default:
      return EngineError.make({ operation, status: response.status, detail });
  }
});

const REDACTED = "‹redacted›";

// Scrub secret values from Docker error responses, which may echo container env back.
const scrubbed =
  (secrets: ReadonlyArray<string>) =>
  (error: EngineFailure): EngineFailure => {
    if (secrets.length === 0 || !("detail" in error)) return error;
    const detail = Arr.reduce(secrets, error.detail, (text, secret) =>
      secret === "" ? text : Str.replaceAll(secret, REDACTED)(text),
    );
    switch (error._tag) {
      case "EngineBadRequest":
        return EngineBadRequest.make({ operation: error.operation, detail });
      case "EngineConflict":
        return EngineConflict.make({ operation: error.operation, detail });
      case "EngineError":
        return EngineError.make({
          operation: error.operation,
          detail,
          ...(error.status === undefined ? {} : { status: error.status }),
        });
      default:
        return error;
    }
  };

const secretsOf = (env: Readonly<Record<string, EnvValue>> | undefined) =>
  Arr.flatMap(Record.values(env ?? {}), (value) =>
    typeof value === "string" ? [] : [Redacted.value(value.secret)],
  );

export const decoded =
  <S extends Schema.Decoder<unknown>>(operation: string, schema: S) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError((cause) =>
        EngineError.make({
          operation,
          detail: `the engine's answer did not parse: ${String(cause)}`,
        }),
      ),
    );

const linesWithText =
  <S extends Schema.Decoder<unknown>>(operation: string, schema: S) =>
  (bytes: Stream.Stream<Uint8Array, EngineOffline>) => {
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
    return bytes.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(Str.isNonEmpty),
      Stream.mapEffect((line) =>
        decode(line).pipe(
          Effect.mapBoth({
            onSuccess: (value) => ({ line, value }),
            onFailure: () => EngineError.make({ operation, detail: `unreadable line: ${line}` }),
          }),
        ),
      ),
    );
  };

export const lines =
  <S extends Schema.Decoder<unknown>>(operation: string, schema: S) =>
  (bytes: Stream.Stream<Uint8Array, EngineOffline>) =>
    linesWithText(operation, schema)(bytes).pipe(Stream.map(({ value }) => value));

// Extract `timeNano` digits directly from raw JSON because JS numbers lose precision past 2^53.
const TIME_NANO = /"timeNano"\s*:\s*(\d+)/u;

const timeNanoOf = (line: string, time: number): bigint => {
  const digits = TIME_NANO.exec(line)?.[1];
  return digits === undefined ? BigInt(Math.trunc(time)) * 1_000_000_000n : BigInt(digits);
};

const filtersParam = (filters: Readonly<Record<string, ReadonlyArray<string>>>) =>
  canonicalJson(Record.filter(filters, (values) => values.length > 0));

const LIVE_STATES: ReadonlyArray<string> = ["running", "paused", "restarting"];
const isLiveState = (state: string): state is LiveMounter["state"] => LIVE_STATES.includes(state);

const unslashed = (name: string) => (Str.startsWith("/")(name) ? Str.slice(1)(name) : name);

// Docker encodes unset timestamps as Go's zero time (`0001-01-01...`).
const timeOrNull = (iso: string) => (iso === "" || Str.startsWith("0001-01-01")(iso) ? null : iso);

const hostConfigOf = (
  host: Wire.ContainerInspect["HostConfig"],
): ContainerInspect["hostConfig"] => ({
  memory: host.Memory ?? 0,
  memorySwap: host.MemorySwap ?? 0,
  cpuPeriod: host.CpuPeriod ?? 0,
  cpuQuota: host.CpuQuota ?? 0,
  pidsLimit: host.PidsLimit ?? null,
  restartPolicy: host.RestartPolicy?.Name ?? "no",
  tmpfs: host.Tmpfs ?? {},
  shmSize: host.ShmSize ?? 0,
});

const mountsOf = (mounts: Wire.ContainerInspect["Mounts"]): ContainerInspect["mounts"] =>
  Arr.map(mounts ?? [], (mount) => ({
    type: mount.Type,
    name: mount.Name ?? null,
    source: mount.Source ?? "",
    destination: mount.Destination,
    readOnly: mount.RW === false,
  }));

const networksOf = (
  settings: Wire.ContainerInspect["NetworkSettings"],
): ContainerInspect["networks"] =>
  Record.map(settings?.Networks ?? {}, (network) => ({
    ipv4Address: network.IPAddress ?? "",
    aliases: network.Aliases ?? [],
  }));

/** Docker reports `none`, or an empty status, for a container whose image has no `HEALTHCHECK`. */
const healthOf = (status: string | undefined) =>
  status === undefined || status === "" || status === "none" ? null : status;

const containerOf = (raw: Wire.ContainerInspect): ContainerInspect => ({
  id: raw.Id,
  name: unslashed(raw.Name),
  image: raw.Image,
  labels: raw.Config.Labels ?? {},
  state: {
    status: raw.State.Status,
    running: raw.State.Running,
    paused: raw.State.Paused,
    oomKilled: raw.State.OOMKilled,
    exitCode: raw.State.ExitCode,
    startedAt: timeOrNull(raw.State.StartedAt),
    finishedAt: timeOrNull(raw.State.FinishedAt),
    pid: raw.State.Pid,
    health: healthOf(raw.State.Health?.Status),
  },
  mounts: mountsOf(raw.Mounts),
  networks: networksOf(raw.NetworkSettings),
  hostConfig: hostConfigOf(raw.HostConfig),
});

const networkOf = (raw: typeof Wire.Network.Type): NetworkInspect => ({
  id: raw.Id,
  name: raw.Name,
  labels: raw.Labels ?? {},
  subnets: Arr.flatMap(raw.IPAM?.Config ?? [], (config) =>
    config.Subnet === undefined ? [] : [config.Subnet],
  ),
  ipv6: raw.EnableIPv6 === true,
  containers: Record.keys(raw.Containers ?? {}),
});

const volumeOf = (raw: typeof Wire.Volume.Type): VolumeInspect => ({
  name: raw.Name,
  labels: raw.Labels ?? {},
  mountpoint: raw.Mountpoint ?? "",
  options: raw.Options ?? {},
});

type ImageConfig = NonNullable<(typeof Wire.Image.Type)["Config"]>;

const imageConfigOf = (config: ImageConfig) => ({
  volumes: Arr.sort(Record.keys(config.Volumes ?? {}), Str.Order),
  user: config.User ?? "",
  entrypoint: config.Entrypoint ?? [],
  cmd: config.Cmd ?? [],
});

const imageOf = (raw: typeof Wire.Image.Type): ImageInspect => ({
  id: raw.Id,
  repoDigests: raw.RepoDigests ?? [],
  ...imageConfigOf(raw.Config ?? {}),
});

const eventOf = ({
  line,
  value: raw,
}: {
  line: string;
  value: typeof Wire.Event.Type;
}): EngineEvent => ({
  type: raw.Type,
  action: raw.Action,
  id: raw.Actor.ID,
  attributes: raw.Actor.Attributes ?? {},
  timeNano: timeNanoOf(line, raw.time),
});

const hasBit = (mode: number, bit: number) => Math.floor(mode / bit) % 2 === 1;

const pathStatOf = (raw: typeof Wire.PathStat.Type): PathStat => ({
  name: raw.name,
  size: raw.size,
  kind: hasBit(raw.mode, MODE_DIR)
    ? "directory"
    : hasBit(raw.mode, MODE_SYMLINK)
      ? "symlink"
      : Arr.some(MODE_OTHER_TYPES, (bit) => hasBit(raw.mode, bit))
        ? "other"
        : "file",
  mode: FileMode.fromGoMode(raw.mode),
  mtime: raw.mtime,
  linkTarget: raw.linkTarget,
});

const decodePathStat = Schema.decodeUnknownEffect(Schema.fromJsonString(Wire.PathStat));

export const make = Effect.fn("Engine.make")(function* (options: Options) {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(BASE)),
  );
  const scopedClient = HttpClient.withScope(client);
  const { installation } = options;
  const owner: Labels = { [Label.installation]: installation };
  const verdict = yield* Ref.make<Hardening.NodeContext | undefined>(undefined);

  const resetVerdict = Ref.set(verdict, undefined);

  /** Clears the cached rootless/LSM verdict whenever the socket drops so reconnects recheck. */
  const dropOnOffline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.tapError(effect, () => resetVerdict);

  const bounded =
    (operation: string, budget: Duration.Duration = CONTROL_TIMEOUT) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: budget,
          orElse: () =>
            Effect.fail(
              EngineOffline.make({
                operation,
                cause: `no answer within ${Duration.format(budget)}`,
              }),
            ),
        }),
        dropOnOffline,
      );

  // Reject empty, `.`, and `..` segments before URL normalization collapses them into parent paths.
  const admit = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
    TxScope.assertOutsideWriteTx(`Engine.${operation}`).pipe(
      Effect.andThen(
        Arr.some(Arr.drop(Str.split(request.url, "/"), 1), (segment) =>
          ["", ".", ".."].includes(segment),
        )
          ? Effect.fail(EngineBadRequest.make({ operation, detail: "an id is empty or a dot" }))
          : Effect.void,
      ),
    );

  const call = Effect.fnUntraced(function* (
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    target?: Target,
  ) {
    yield* admit(operation, request);
    const response = yield* client
      .execute(request)
      .pipe(Effect.mapError(offline(operation)), dropOnOffline);
    if (response.status >= 400) {
      return yield* yield* refusalOf(operation, response, target);
    }
    return response;
  });

  const callScoped = Effect.fnUntraced(function* (
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
    target?: Target,
  ) {
    yield* admit(operation, request);
    const response = yield* scopedClient
      .execute(request)
      .pipe(Effect.mapError(offline(operation)), dropOnOffline);
    if (response.status >= 400) {
      return yield* yield* refusalOf(operation, response, target);
    }
    return response;
  });

  const send =
    (method: "GET" | "POST" | "DELETE") =>
    (operation: string, path: DockerPath, options: Send = {}) => {
      const request = HttpClientRequest.make(method)(path, { urlParams: options.query }).pipe(
        withAuth(options.auth),
      );
      return call(
        operation,
        options.body === undefined
          ? request
          : request.pipe(HttpClientRequest.bodyJsonUnsafe(options.body)),
        options.target,
      );
    };
  const get = send("GET");
  const post = send("POST");
  const del = send("DELETE");

  const bodyStream = (operation: string, response: HttpClientResponse.HttpClientResponse) =>
    response.stream.pipe(
      Stream.mapError(offline(operation)),
      Stream.onError(() => resetVerdict),
    );

  const ping = get("ping", dockerPath`/_ping`).pipe(
    Effect.asVoid,
    Effect.catchTags({
      EngineBadRequest: (error) => EngineError.make({ operation: "ping", detail: error.detail }),
      EngineConflict: (error) => EngineError.make({ operation: "ping", detail: error.detail }),
      EngineNotFound: () => EngineError.make({ operation: "ping", detail: "no /_ping" }),
    }),
    bounded("ping"),
  );

  const info: EngineShape["info"] = Effect.gen(function* () {
    const raw = yield* get("info", dockerPath`/info`).pipe(
      Effect.flatMap(decoded("info", Wire.Info)),
    );
    const version = yield* get("info", dockerPath`/version`).pipe(
      Effect.flatMap(decoded("info", Wire.Version)),
    );
    // Read past the ownership check: the default bridge is the daemon's own, never alloco's.
    const bridge = yield* get("info", dockerPath`/networks/bridge`).pipe(
      Effect.flatMap(decoded("info", Wire.Network)),
      Effect.map((network) => network.Created ?? null),
      Effect.catchTags({ EngineNotFound: () => Effect.succeed(null) }),
    );
    const securityOptions = raw.SecurityOptions ?? [];
    const found: EngineInfo = {
      serverVersion: raw.ServerVersion,
      apiVersion: version.ApiVersion,
      rootless: Arr.some(securityOptions, Str.includes("name=rootless")),
      cgroupDriver: raw.CgroupDriver ?? "",
      cgroupVersion: raw.CgroupVersion ?? "",
      securityOptions,
      loggingDriver: raw.LoggingDriver ?? "",
      ncpu: Math.max(0, Math.trunc(raw.NCPU ?? 0)),
      memTotalBytes: Math.max(0, Math.trunc(raw.MemTotal ?? 0)),
      daemonStartedAt: bridge,
    };
    yield* Ref.set(
      verdict,
      found.rootless ? undefined : { installation, lsm: Hardening.lsmOf(securityOptions) },
    );
    return found;
  }).pipe(
    Effect.catchTags({
      EngineBadRequest: (error) => EngineError.make({ operation: "info", detail: error.detail }),
      EngineConflict: (error) => EngineError.make({ operation: "info", detail: error.detail }),
      EngineNotFound: () => EngineError.make({ operation: "info", detail: "no /info" }),
    }),
    bounded("info"),
  );

  // Gate every mutating/scoped call on rootless/LSM check; cleared on offline errors or refreshed by `info`.
  const node: Effect.Effect<Hardening.NodeContext, EngineFailure> = Effect.gen(function* () {
    const known = yield* Ref.get(verdict);
    if (known !== undefined) return known;
    const found = yield* info;
    if (found.rootless) {
      return yield* RootlessEngine.make({ serverVersion: found.serverVersion });
    }
    return { installation, lsm: Hardening.lsmOf(found.securityOptions) };
  });

  const ownedFilters = (labels: Labels | undefined) =>
    filtersParam({ label: filterPairs({ ...labels, ...owner }) });

  const requireOwned = <A>(
    operation: string,
    resource: ResourceType,
    target: Target,
    labels: Labels,
    found: A,
  ) =>
    isOwned(resource, installation, labels)
      ? Effect.succeed(found)
      : Effect.fail(EngineNotFound.make({ operation, kind: target.kind, id: target.id }));

  const rawContainer = Effect.fnUntraced(function* (operation: string, id: ContainerId) {
    yield* node;
    const target: Target = { kind: "container", id };
    const raw = yield* get(operation, dockerPath`/containers/${id}/json`, { target }).pipe(
      Effect.flatMap(decoded(operation, Wire.ContainerInspect)),
    );
    return yield* requireOwned(operation, "container", target, raw.Config.Labels ?? {}, raw);
  });

  /**
   * Full IDs of containers already seen carrying this installation's label: labels never change
   * and Docker never reuses an ID, so `stats`, sampled every 2 seconds per running unit, skips
   * re-inspecting the whole container just to check whose it is.
   */
  const ownedContainers = new Set<ContainerId>();

  const ownedContainer = (operation: string, id: ContainerId) =>
    Effect.suspend(() =>
      ownedContainers.has(id)
        ? Effect.asVoid(node)
        : rawContainer(operation, id).pipe(
            Effect.tap((raw) =>
              Effect.sync(() => {
                if (raw.Id === id) ownedContainers.add(id);
              }),
            ),
            Effect.asVoid,
          ),
    );

  const forgetContainer = (id: ContainerId) => Effect.sync(() => ownedContainers.delete(id));

  const containerAction = (
    operation: string,
    id: ContainerId,
    action: string,
    query?: UrlParams.Input,
  ) =>
    rawContainer(operation, id).pipe(
      Effect.andThen(
        post(operation, dockerPath`/containers/${id}/${action}`, {
          target: { kind: "container", id },
          query,
        }),
      ),
      Effect.asVoid,
    );

  const events: EngineShape["events"] = Effect.fn("Engine.events")(function* (
    filters?: EventFilters,
  ) {
    yield* node;
    const query = filtersParam({
      type: filters?.type ?? [],
      event: filters?.event ?? [],
      label: filterPairs({ ...filters?.labels, ...owner }),
    });
    const response = yield* callScoped(
      "events",
      HttpClientRequest.get(dockerPath`/events`, {
        urlParams: {
          filters: query,
          ...(filters?.since === undefined ? {} : { since: sinceParam(filters.since) }),
        },
      }),
    );
    return bodyStream("events", response).pipe(
      linesWithText("events", Wire.Event),
      Stream.map(eventOf),
      Stream.filter((event) => isOwnedEvent(installation, event)),
    );
  });

  const inspectNetwork: EngineShape["inspectNetwork"] = Effect.fn("Engine.inspectNetwork")(
    function* (id) {
      yield* node;
      const target: Target = { kind: "network", id };
      const raw = yield* get("inspect network", dockerPath`/networks/${id}`, { target }).pipe(
        Effect.flatMap(decoded("inspect network", Wire.Network)),
      );
      return yield* requireOwned(
        "inspect network",
        "network",
        target,
        raw.Labels ?? {},
        networkOf(raw),
      );
    },
    bounded("inspect network"),
  );

  const createNetwork: EngineShape["createNetwork"] = Effect.fn("Engine.createNetwork")(function* (
    spec,
  ) {
    yield* node;
    const body = {
      Name: spec.name,
      Driver: "bridge",
      Labels: { ...spec.labels, ...owner, [Label.kind]: spec.kind },
      EnableIPv6: spec.ipv6 !== undefined,
      IPAM: {
        Driver: "default",
        Config: [
          ...(spec.subnet === undefined
            ? []
            : [
                {
                  Subnet: spec.subnet,
                  ...(spec.gateway === undefined ? {} : { Gateway: spec.gateway }),
                },
              ]),
          ...(spec.ipv6 === undefined
            ? []
            : [{ Subnet: spec.ipv6.subnet, Gateway: spec.ipv6.gateway }]),
        ],
      },
    };
    const created = yield* post("create network", dockerPath`/networks/create`, { body }).pipe(
      Effect.flatMap(decoded("create network", Wire.CreatedNetwork)),
    );
    return created.Id;
  }, bounded("create network"));

  const inspectVolume: EngineShape["inspectVolume"] = Effect.fn("Engine.inspectVolume")(function* (
    name,
  ) {
    yield* node;
    const target: Target = { kind: "volume", id: name };
    const raw = yield* get("inspect volume", dockerPath`/volumes/${name}`, { target }).pipe(
      Effect.flatMap(decoded("inspect volume", Wire.Volume)),
    );
    return yield* requireOwned("inspect volume", "volume", target, raw.Labels ?? {}, volumeOf(raw));
  }, bounded("inspect volume"));

  const createVolume: EngineShape["createVolume"] = Effect.fn("Engine.createVolume")(function* (
    spec,
  ) {
    yield* node;
    const labels = { ...spec.labels, ...owner, [Label.kind]: spec.kind };
    const body = {
      Name: spec.name,
      Driver: "local",
      Labels: labels,
      ...(spec.device === undefined
        ? {}
        : { DriverOpts: { type: "none", o: "bind", device: spec.device } }),
    };
    const raw = yield* post("create volume", dockerPath`/volumes/create`, { body }).pipe(
      Effect.flatMap(decoded("create volume", Wire.Volume)),
    );
    // Docker returns an existing volume on name collision; reject it if it lacks our labels.
    if (!carries(raw.Labels ?? {}, labels)) {
      return yield* EngineConflict.make({
        operation: "create volume",
        detail: `volume ${spec.name} exists without alloco's labels`,
      });
    }
    // Nor does it say that the one it returns holds another directory's files.
    const device = raw.Options?.["device"];
    if (spec.device !== undefined && device !== spec.device) {
      return yield* EngineConflict.make({
        operation: "create volume",
        detail: `volume ${spec.name} exists over ${device ?? "Docker's own directory"}`,
      });
    }
    return volumeOf(raw);
  }, bounded("create volume"));

  const inspectImage: EngineShape["inspectImage"] = Effect.fn("Engine.inspectImage")(function* (
    ref,
  ) {
    yield* node;
    return yield* get("inspect image", dockerPath`/images/${ref}/json`, {
      target: { kind: "image", id: ref },
    }).pipe(Effect.flatMap(decoded("inspect image", Wire.Image)), Effect.map(imageOf));
  }, bounded("inspect image"));

  const resolveImage: EngineShape["resolveImage"] = Effect.fn("Engine.resolveImage")(
    function* (ref, auth) {
      yield* node;
      return yield* get("resolve image", dockerPath`/distribution/${ref}/json`, {
        target: { kind: "image", id: ref },
        auth,
      }).pipe(
        Effect.flatMap(decoded("resolve image", Wire.Distribution)),
        Effect.map((found) => found.Descriptor.digest),
        // The daemon waits on the registry as long as it is asked to: a daemon that still
        // answers a ping is only passing on the registry's silence, one that does not is away.
        Effect.timeoutOrElse({
          duration: RESOLVE_TIMEOUT,
          orElse: () =>
            Effect.andThen(
              ping,
              Effect.fail(
                registryTimeout("resolve image", `${Duration.toMinutes(RESOLVE_TIMEOUT)} minutes`),
              ),
            ),
        }),
        dropOnOffline,
      );
    },
  );

  const pullImage: EngineShape["pullImage"] = Effect.fn("Engine.pullImage")(function* (ref, auth) {
    yield* node;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* callScoped(
          "pull image",
          HttpClientRequest.post(dockerPath`/images/create`, {
            urlParams: { fromImage: ref },
          }).pipe(withAuth(auth)),
          { kind: "image", id: ref },
        );
        yield* failOnErrorLine("pull image", response);
      }),
    );
    return yield* inspectImage(ref);
  });

  // Docker returns HTTP 200 and reports pull/load errors in-band as JSON lines. With the containerd
  // image store, a load that imported but failed to unpack says so only as a `stream` line
  // (moby `daemon/containerd/image_exporter.go`, `LoadImage`).
  const failOnErrorLine = (operation: string, response: HttpClientResponse.HttpClientResponse) =>
    bodyStream(operation, response).pipe(
      lines(operation, Wire.Progress),
      Bounded.each((progress) => {
        const unpacked =
          progress.stream?.startsWith(UNPACK_FAILED) === true
            ? Str.trim(progress.stream)
            : undefined;
        const detail = progress.errorDetail?.message ?? progress.error ?? unpacked;
        return detail === undefined
          ? Effect.void
          : Effect.fail(EngineError.make({ operation, detail }));
      }),
    );

  // Preserve the caller's stream error instead of surfacing the resulting HTTP upload abort as EngineOffline.
  const loadImage: EngineShape["loadImage"] = Effect.fn("Engine.loadImage")(function* <E>(
    tar: Stream.Stream<Uint8Array, E>,
  ) {
    yield* node;
    const broken = yield* Ref.make<Option.Option<E>>(Option.none());
    const body = tar.pipe(Stream.tapError((error) => Ref.set(broken, Option.some(error))));
    const uploaded = yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* callScoped(
          "load image",
          HttpClientRequest.post(dockerPath`/images/load`, { urlParams: { quiet: "1" } }).pipe(
            HttpClientRequest.bodyStream(body, { contentType: "application/x-tar" }),
          ),
        );
        yield* failOnErrorLine("load image", response);
      }),
    ).pipe(Effect.exit);
    const failed = yield* Ref.get(broken);
    if (Option.isSome(failed)) return yield* Effect.fail(failed.value);
    return yield* uploaded;
  });

  const create = Effect.fnUntraced(function* (
    name: string,
    body: Hardening.CreateBody,
    secrets: ReadonlyArray<string> = [],
  ) {
    return yield* call(
      "create container",
      HttpClientRequest.post(dockerPath`/containers/create`, { urlParams: { name } }).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
      { kind: "image", id: body.Image },
    ).pipe(
      Effect.flatMap(decoded("create container", Wire.CreatedContainer)),
      Effect.mapBoth({ onSuccess: (created) => created.Id, onFailure: scrubbed(secrets) }),
    );
  });

  const attach: EngineShape["attach"] = Effect.fn("Engine.attach")(function* (id) {
    yield* rawContainer("attach", id);
    const response = yield* callScoped(
      "attach",
      HttpClientRequest.post(dockerPath`/containers/${id}/attach`, {
        urlParams: { stream: "1", stdin: "1", stdout: "1", stderr: "1" },
      }).pipe(HttpClientRequest.upgrade("tcp")),
      { kind: "container", id },
    );
    const socket = yield* response.upgrade.pipe(Effect.mapError(offline("attach")), dropOnOffline);
    const writer = yield* socket.writer;
    return {
      output: Socket.toStream(socket).pipe(
        // The container's exit closes the connection cleanly: the end of its output, not a fault.
        Stream.catchIf(isCleanClose, () => Stream.empty),
        Stream.mapError(offline("attach")),
        Stream.onError(() => resetVerdict),
        Multiplexed.demultiplex("attach"),
      ),
      write: TxScope.fenced("Engine.attach.write", (bytes: Uint8Array) =>
        writer.write(bytes).pipe(Effect.mapError(offline("attach")), dropOnOffline),
      ),
    };
  });

  /*
   * Without `Upgrade`, moby answers `/exec/{id}/start` with a plain `200` and no length, then
   * streams frames until the command's output closes (`postContainerExecStart`). It writes that
   * `200` before it starts the process, so a started exec may not have a process yet. Startup, from
   * the container check to that answer, shares one control-call budget.
   */
  const exec: EngineShape["exec"] = Effect.fn("Engine.exec")(function* (id, spec) {
    const secrets = Arr.map(spec.env ?? [], (entry) => entry.slice(entry.indexOf("=") + 1));
    const { created, response, execTarget } = yield* Effect.gen(function* () {
      yield* rawContainer("exec", id);
      const created = yield* post("exec", dockerPath`/containers/${id}/exec`, {
        target: { kind: "container", id },
        body: {
          AttachStdin: false,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Cmd: spec.cmd,
          ...(spec.env === undefined ? {} : { Env: spec.env }),
          ...(spec.workingDir === undefined ? {} : { WorkingDir: spec.workingDir }),
        },
      }).pipe(
        Effect.flatMap(decoded("exec", Wire.CreatedExec)),
        Effect.mapError(scrubbed(secrets)),
      );
      const execTarget: Target = { kind: "container", id: created.Id };
      const response = yield* callScoped(
        "exec",
        HttpClientRequest.post(dockerPath`/exec/${created.Id}/start`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ Detach: false, Tty: false }),
        ),
        execTarget,
      );
      return { created, response, execTarget };
    }).pipe(bounded("exec"));
    return {
      output: bodyStream("exec", response).pipe(Multiplexed.demultiplex("exec")),
      inspect: get("inspect exec", dockerPath`/exec/${created.Id}/json`, {
        target: execTarget,
      }).pipe(
        Effect.flatMap(decoded("inspect exec", Wire.ExecInspect)),
        Effect.map((raw) => ({
          running: raw.Running,
          pid: raw.Pid === undefined || raw.Pid === 0 ? null : raw.Pid,
          exitCode: raw.Running ? null : (raw.ExitCode ?? null),
        })),
        bounded("inspect exec"),
      ),
    };
  });

  const readArchive: EngineShape["readArchive"] = Effect.fn("Engine.readArchive")(
    function* (id, path) {
      yield* rawContainer("read archive", id);
      const response = yield* callScoped(
        "read archive",
        HttpClientRequest.get(dockerPath`/containers/${id}/archive`, { urlParams: { path } }),
        { kind: "path", id: path },
      );
      const header = response.headers[PATH_STAT_HEADER] ?? "";
      const stat = yield* decodePathStat(Buffer.from(header, "base64").toString("utf8")).pipe(
        Effect.mapError(() =>
          EngineError.make({ operation: "read archive", detail: "no readable path-stat header" }),
        ),
      );
      return { stat: pathStatOf(stat), tar: bodyStream("read archive", response) };
    },
  );

  return {
    installation,
    ping,
    info,
    events,

    createNetwork,
    inspectNetwork,
    listNetworks: (labels) =>
      node.pipe(
        Effect.andThen(
          get("list networks", dockerPath`/networks`, {
            query: { filters: ownedFilters(labels) },
          }),
        ),
        Effect.flatMap(decoded("list networks", Schema.Array(Wire.Network))),
        Effect.map((list) =>
          Arr.filter(Arr.map(list, networkOf), (network) =>
            isOwned("network", installation, network.labels),
          ),
        ),
        bounded("list networks"),
      ),
    removeNetwork: (id) =>
      inspectNetwork(id).pipe(
        Effect.andThen(
          del("remove network", dockerPath`/networks/${id}`, { target: { kind: "network", id } }),
        ),
        Effect.asVoid,
        bounded("remove network"),
      ),

    createVolume,
    inspectVolume,
    listVolumes: (labels) =>
      node.pipe(
        Effect.andThen(
          get("list volumes", dockerPath`/volumes`, { query: { filters: ownedFilters(labels) } }),
        ),
        Effect.flatMap(decoded("list volumes", Wire.VolumeList)),
        Effect.map((list) =>
          Arr.filter(Arr.map(list.Volumes ?? [], volumeOf), (volume) =>
            isOwned("volume", installation, volume.labels),
          ),
        ),
        bounded("list volumes"),
      ),
    removeVolume: (name) =>
      inspectVolume(name).pipe(
        Effect.andThen(
          del("remove volume", dockerPath`/volumes/${name}`, {
            target: { kind: "volume", id: name },
          }),
        ),
        Effect.asVoid,
        bounded("remove volume"),
      ),

    pullImage,
    resolveImage,
    inspectImage,
    loadImage,
    listImageTags: (repository) =>
      node.pipe(
        Effect.andThen(
          get("list images", dockerPath`/images/json`, {
            query: { filters: filtersParam({ reference: [repository] }) },
          }),
        ),
        Effect.flatMap(decoded("list images", Wire.ImageList)),
        Effect.map((list) =>
          Arr.filter(
            Arr.flatMap(list, (image) => image.RepoTags ?? []),
            Str.startsWith(`${repository}:`),
          ),
        ),
        bounded("list images"),
      ),
    listImages: node.pipe(
      Effect.andThen(get("list images", dockerPath`/images/json`)),
      Effect.flatMap(decoded("list images", Wire.ImageList)),
      Effect.map(
        Arr.map((image) => ({
          id: image.Id,
          repoTags: Arr.filter(image.RepoTags ?? [], (tag) => tag !== "<none>:<none>"),
          repoDigests: Arr.filter(image.RepoDigests ?? [], (digest) => digest !== "<none>@<none>"),
          sizeBytes: Math.max(0, image.Size ?? 0),
        })),
      ),
      bounded("list images"),
    ),
    removeImage: (ref) =>
      node.pipe(
        Effect.andThen(
          del("remove image", dockerPath`/images/${ref}`, {
            target: { kind: "image", id: ref },
            query: { force: "false", noprune: "false" },
          }),
        ),
        Effect.asVoid,
        bounded("remove image"),
      ),

    createContainer: Effect.fn("Engine.createContainer")(function* (spec) {
      const context = yield* node;
      const refused = Hardening.createRefusal(spec);
      if (refused !== undefined) {
        return yield* EngineBadRequest.make({ operation: "create container", detail: refused });
      }
      const declared = yield* inspectImage(spec.image).pipe(
        Effect.map((image) => image.volumes),
        Effect.catchTags({ EngineNotFound: () => Effect.succeed([]) }),
      );
      const uncovered = Hardening.uncoveredVolumes(spec, declared);
      if (uncovered.length > 0) {
        return yield* EngineBadRequest.make({
          operation: "create container",
          detail: Hardening.uncoveredVolumesDetail(spec.image, uncovered),
        });
      }
      return yield* create(spec.name, Hardening.createBody(spec, context), secretsOf(spec.env));
    }, bounded("create container")),
    inspectContainer: (id) =>
      rawContainer("inspect container", id).pipe(
        Effect.map(containerOf),
        bounded("inspect container"),
      ),
    listContainers: (labels) =>
      node.pipe(
        Effect.andThen(
          get("list containers", dockerPath`/containers/json`, {
            query: { all: "true", filters: ownedFilters(labels) },
          }),
        ),
        Effect.flatMap(decoded("list containers", Schema.Array(Wire.ContainerListItem))),
        Effect.map((items) =>
          Arr.filter(
            Arr.map(items, (item) => ({
              id: item.Id,
              name: unslashed(item.Names?.[0] ?? ""),
              image: item.Image,
              state: item.State,
              labels: item.Labels ?? {},
            })),
            (item) => isOwned("container", installation, item.labels),
          ),
        ),
        bounded("list containers"),
      ),
    listLiveMounters: node.pipe(
      Effect.andThen(
        get("list live mounters", dockerPath`/containers/json`, {
          query: { filters: filtersParam({ status: LIVE_STATES }) },
        }),
      ),
      Effect.flatMap(decoded("list live mounters", Schema.Array(Wire.MountingListItem))),
      Effect.map((items) =>
        Arr.filterMap(items, (item) =>
          isLiveState(item.State)
            ? Result.succeed({
                id: item.Id,
                name: unslashed(item.Names?.[0] ?? ""),
                state: item.State,
                labels: item.Labels ?? {},
                mounts: Arr.map(item.Mounts ?? [], (mount) => ({
                  type: mount.Type,
                  name: mount.Name ?? null,
                  source: mount.Source ?? "",
                  readOnly: mount.RW === false,
                })),
              })
            : Result.failVoid,
        ),
      ),
      bounded("list live mounters"),
    ),
    startContainer: (id) =>
      containerAction("start container", id, "start").pipe(bounded("start container")),
    stopContainer: (id, stop) => {
      const grace = stop?.timeoutSeconds ?? STOP_TIMEOUT_SECONDS;
      return containerAction("stop container", id, "stop", { t: String(grace) }).pipe(
        bounded("stop container", Duration.sum(Duration.seconds(grace), STOP_SLACK)),
      );
    },
    killContainer: (id, signal = "SIGKILL") =>
      containerAction("kill container", id, "kill", { signal }).pipe(bounded("kill container")),
    pauseContainer: (id) =>
      containerAction("pause container", id, "pause").pipe(bounded("pause container")),
    unpauseContainer: (id) =>
      containerAction("unpause container", id, "unpause").pipe(bounded("unpause container")),
    // `v=true` removes anonymous volumes created for the container.
    removeContainer: (id, remove) =>
      rawContainer("remove container", id).pipe(
        Effect.andThen(
          del("remove container", dockerPath`/containers/${id}`, {
            target: { kind: "container", id },
            query: { force: String(remove?.force === true), v: "true" },
          }),
        ),
        Effect.ensuring(forgetContainer(id)),
        Effect.asVoid,
        bounded("remove container"),
      ),
    updateContainer: (id, resources) =>
      rawContainer("update container", id).pipe(
        Effect.andThen(
          post("update container", dockerPath`/containers/${id}/update`, {
            target: { kind: "container", id },
            body: Hardening.updateResourcesBody(resources),
          }),
        ),
        Effect.asVoid,
        bounded("update container"),
      ),
    waitContainer: (id) =>
      rawContainer("wait container", id).pipe(
        Effect.andThen(
          post("wait container", dockerPath`/containers/${id}/wait`, {
            target: { kind: "container", id },
            query: { condition: "not-running" },
          }),
        ),
        Effect.flatMap(decoded("wait container", Wire.Waited)),
        Effect.flatMap((waited) =>
          waited.Error === undefined || waited.Error === null
            ? Effect.succeed({ exitCode: waited.StatusCode })
            : Effect.fail(
                EngineError.make({ operation: "wait container", detail: waited.Error.Message }),
              ),
        ),
      ),
    stats: (id) =>
      ownedContainer("stats", id).pipe(
        Effect.andThen(
          get("stats", dockerPath`/containers/${id}/stats`, {
            target: { kind: "container", id },
            query: { stream: "false", "one-shot": "true" },
          }),
        ),
        Effect.flatMap(decoded("stats", Wire.Stats)),
        Effect.map((raw) => {
          const networks = Record.values(raw.networks ?? {});
          return {
            networks: {
              rxBytes: Arr.reduce(networks, 0, (total, network) => total + network.rx_bytes),
              txBytes: Arr.reduce(networks, 0, (total, network) => total + network.tx_bytes),
            },
            cpuUsageNanos: raw.cpu_stats?.cpu_usage?.total_usage ?? 0,
            memoryBytes: raw.memory_stats?.usage ?? 0,
            pids: raw.pids_stats?.current ?? 0,
          };
        }),
        Effect.tapError(() => forgetContainer(id)),
        bounded("stats"),
      ),
    logs: (id, logOptions) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* rawContainer("logs", id);
          const response = yield* callScoped(
            "logs",
            HttpClientRequest.get(dockerPath`/containers/${id}/logs`, {
              urlParams: {
                stdout: "true",
                stderr: "true",
                follow: String(logOptions?.follow === true),
                tail: logOptions?.tail === undefined ? "all" : String(logOptions.tail),
              },
            }),
            { kind: "container", id },
          );
          return bodyStream("logs", response).pipe(Multiplexed.demultiplex("logs"));
        }),
      ),
    attach,
    exec,
    readArchive,
  } satisfies EngineShape;
});
