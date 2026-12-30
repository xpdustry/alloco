import { Ownership } from "@alloco/contract";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Policy from "./ContainerPolicy.ts";
import { Engine } from "./Engine.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  EngineNotFound,
  EngineOffline,
  registryTimeout,
} from "./EngineErrors.ts";
import {
  ContainerId,
  type ContainerInspect,
  type ContainerStats,
  type ContainerSummary,
  type EngineEvent,
  type EngineShape,
  type ExecSpec,
  type ExecState,
  type Freezer,
  type ImageInspect,
  type Mount,
  NetworkId,
  type NetworkInspect,
  type OutputChunk,
  passes,
  type RawChunk,
  type RegistryAuth,
  type VolumeInspect,
} from "./EngineTypes.ts";
import { repositoryOf } from "./ImageRef.ts";
import * as KnownSecrets from "./KnownSecrets.ts";
import { carries, isOwned, Label, type Labels, type ResourceType } from "./Labels.ts";
import type * as Masking from "./Masking.ts";
import { backendSpec } from "./VolumePresence.ts";

type State = ContainerInspect["state"] & {
  readonly status: Exclude<ContainerSummary["state"], "unknown">;
};

interface FakeContainer {
  readonly id: ContainerId;
  readonly name: string;
  readonly labels: Labels;
  readonly resolved: Policy.Resolved;
  state: State;
  limits: Policy.Limits;
  exited: Deferred.Deferred<number>;
  readonly stdin: Array<Uint8Array>;
  /** Ends with the run. Only an attached session reads it. */
  output: Queue.Queue<OutputChunk, Cause.Done>;
  attaches: number;
  readonly mask: Masking.Mask;
  readonly logs: Array<OutputChunk>;
  readonly followers: Set<Queue.Queue<OutputChunk, Cause.Done>>;
  stats: ContainerStats;
  ignoresStop: boolean;
  freezesLate: boolean;
  /** Done once a signal it ignores came. */
  readonly signalled: Deferred.Deferred<void>;
}

interface Created {
  readonly id: ContainerId;
  readonly name: string;
  readonly resolved: Policy.Resolved;
}

/**
 * `created` with its env as the process sees it, for a test that scans what was created for a
 * secret: a Redacted value serializes the same whatever it holds, so it would hide one.
 */
export const revealed = (created: Created) => {
  const { process } = created.resolved;
  const env = Policy.envLines(process);
  return { ...created, resolved: { ...created.resolved, process: { ...process, env } } };
};

/** What a scripted `exec` prints, then its exit code; `null` runs until something ends it. */
export interface FakeExec {
  readonly output: ReadonlyArray<RawChunk>;
  readonly exitCode: number | null;
  /** Ends, with exit code 137, every started exec in the container whose env holds this entry. */
  readonly kills?: string;
  /** Has no process, so no killer finds it, until this many inspects have seen it starting. */
  readonly startsAfterInspects?: number;
  /** Reports `running: false` while it has no process. */
  readonly startsIdle?: boolean;
  /** How long each inspect of it takes. */
  readonly inspectTakes?: Duration.Input;
  /** The engine cannot start it, as when the image lacks the program. */
  readonly refused?: string;
}

type Fault = "offline" | "server" | "registry-timeout";

const STOP_EXIT_CODE = 143;
const KILL_EXIT_CODE = 137;
const UNKNOWN_EXIT_CODE = 255;

const NEVER_RAN: State = {
  status: "created",
  running: false,
  paused: false,
  oomKilled: false,
  exitCode: 0,
  startedAt: null,
  finishedAt: null,
  rebooted: false,
  pid: 0,
  health: null,
};
const EMPTY_STATS: ContainerStats = {
  networks: { rxBytes: 0, txBytes: 0 },
  cpuUsageNanos: 0,
  memoryBytes: 0,
  pids: 0,
};
const EMPTY_IMAGE = { volumes: [], user: "", entrypoint: [], cmd: [] };
const STREAMS_ENDED: EngineEvent = {
  type: "engine",
  action: "restart",
  id: "",
  attributes: {},
  timeNano: 0n,
};

const hexId = (prefix: string, n: number) => `${prefix}${n.toString(16).padStart(63, "0")}`;
const digestOf = (prefix: string, n: number) => `sha256:${hexId(prefix, n)}`;

const decodeIndex = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      manifests: Schema.Array(
        Schema.Struct({
          digest: Schema.String,
          annotations: Schema.Record(Schema.String, Schema.String),
        }),
      ),
    }),
  ),
);

/** The digest that an uncompressed OCI archive gives the image named `ref`. */
const digestIn = (archive: Uint8Array, ref: string) => {
  // A tar has a file's content in the block after its name.
  const at = Buffer.from(archive).indexOf("index.json\0") + 512;
  const index = decodeIndex(new TextDecoder().decode(archive.subarray(at, archive.indexOf(0, at))));
  return Result.getOrNull(index)?.manifests.find(
    ({ annotations }) => annotations["io.containerd.image.name"] === ref,
  )?.digest;
};

/** `chunks` as an engine shows them once each waited its time. */
const shown = ({ mask }: FakeContainer, chunks: ReadonlyArray<RawChunk>) => {
  const maskers = { stdout: mask.masker(), stderr: mask.masker() };
  return chunks
    .flatMap(({ stream, chunk }): ReadonlyArray<OutputChunk> => [
      { stream, chunk: maskers[stream].push(chunk) },
      { stream, chunk: maskers[stream].settle() },
    ])
    .filter(({ chunk }) => chunk.length > 0);
};

const isPaused = ({ state }: FakeContainer) => state.status === "paused";
/** Not one between two runs, which reports to be running. */
const isUp = (container: FakeContainer) =>
  container.state.status === "running" || isPaused(container);

const setStatus = (container: FakeContainer, status: "running" | "paused") => {
  container.state = { ...container.state, status, running: true, paused: status === "paused" };
};

const mountsOf = ({ resolved }: FakeContainer) =>
  resolved.mounts.map(({ kind, source, target, readOnly }) => ({
    type: kind,
    name: kind === "volume" ? source : null,
    source,
    destination: target,
    readOnly,
  }));

const networksOf = ({ resolved: { network } }: FakeContainer) => {
  if (network.mode !== "bridge") return {};
  const { ipv4Address = "", aliases = [] } = network;
  return { [network.network]: { ipv4Address, aliases } };
};

const inspectOf = (container: FakeContainer): ContainerInspect => {
  const { id, name, labels, limits, resolved, state } = container;
  return {
    id,
    name,
    image: resolved.image,
    labels,
    state,
    mounts: mountsOf(container),
    networks: networksOf(container),
    hostConfig: {
      memory: limits.memoryBytes,
      memorySwap: limits.memoryBytes,
      cpuPeriod: limits.cpuPeriodMicros,
      cpuQuota: limits.cpuQuotaMicros,
      restartPolicy: resolved.restart === "always" ? "always" : "no",
    },
  };
};

const freezerOf = ({ id, state }: FakeContainer): Freezer => ({
  id,
  cgroup: `/alloco/${id}`,
  inode: state.startedAt ?? "",
});

const make = Effect.fn("FakeEngine.make")(function* ({
  installation = "test",
}: {
  readonly installation?: string;
}) {
  const knownSecrets = yield* Effect.map(
    Effect.serviceOption(KnownSecrets.KnownSecrets),
    Option.getOrElse(() => KnownSecrets.none),
  );
  const owner: Labels = { [Label.installation]: installation };
  const containers = new Map<ContainerId, FakeContainer>();
  const networks = new Map<string, NetworkInspect>();
  const volumes = new Map<string, VolumeInspect>();
  const images = new Map<string, ImageInspect>();
  /** What the registry holds: each tag's digest, and what pulling `repository@digest` gives. */
  const published = new Map<string, string>();
  const manifests = new Map<string, Partial<ImageInspect>>();
  const missingImages = new Map<string, Partial<ImageInspect>>();
  const imageSizes = new Map<string, number>();
  const privateRepositories = new Map<string, string>();
  const registryAuths: Array<
    Record<"operation" | "ref", string> & Record<"username" | "password", string | null>
  > = [];
  /** By image and path; `null` for a directory. */
  const imageFiles = new Map<string, string | null>();
  const created: Array<Created> = [];
  const calls: Array<string> = [];
  const execs: Array<{ readonly id: ContainerId; readonly spec: ExecSpec; state: ExecState }> = [];
  const failing = new Map<string, Array<Fault>>();
  const pauses = new Map<string, Record<"reached" | "release", Deferred.Deferred<void>>>();
  const events = yield* PubSub.unbounded<EngineEvent>();
  const opened = yield* SubscriptionRef.make(0);
  let execScript: (spec: ExecSpec) => FakeExec = () => ({ output: [], exitCode: 0 });
  let capacity = { ncpu: 8, memTotalBytes: 16 * 1024 ** 3 };
  let isOnline = true;
  let isHeard = true;
  let made = 0;
  let lastTime = 0n;

  /** No two moments are the same, so events and runs have an order under a test's clock too. */
  const nextTime = Effect.map(Clock.currentTimeNanos, (at) => {
    lastTime = at > lastTime ? at : lastTime + 1n;
    return lastTime;
  });
  const now = Effect.map(nextTime, (at) => {
    const seconds = DateTime.formatIso(DateTime.makeUnsafe(Number(at / 1_000_000n))).slice(0, 19);
    return `${seconds}.${String(at % 1_000_000_000n).padStart(9, "0")}Z`;
  });

  const publish = Effect.fnUntraced(function* (event: Omit<EngineEvent, "timeNano">) {
    const timeNano = yield* nextTime;
    if (isHeard) yield* PubSub.publish(events, { ...event, timeNano });
  });
  const quietly = <A>(during: Effect.Effect<A>) =>
    Effect.suspend(() => {
      isHeard = false;
      return Effect.ensuring(
        during,
        Effect.sync(() => {
          isHeard = true;
        }),
      );
    });

  /** `needsEngine` is `false` for what the kernel does while the engine is offline. */
  const reach = Effect.fnUntraced(function* (operation: string, needsEngine: boolean = true) {
    yield* TxScope.assertOutsideWriteTx(`Engine.${operation}`);
    calls.push(operation);
    const pause = pauses.get(operation);
    pauses.delete(operation);
    if (pause !== undefined) {
      yield* Deferred.succeed(pause.reached, undefined);
      yield* Deferred.await(pause.release);
    }
    const isAway = needsEngine && !isOnline;
    const fault = isAway ? "offline" : failing.get(operation)?.shift();
    if (fault === "offline") {
      return yield* EngineOffline.make({ operation, cause: "disconnected" });
    }
    if (fault === "server") return yield* EngineError.make({ operation, detail: "HTTP 500" });
    if (fault === "registry-timeout") return yield* registryTimeout(operation, "2 minutes");
  });

  const conflict = (operation: string, detail: string) =>
    EngineConflict.make({ operation, detail });

  /** One of this installation's objects, once the engine was reached. */
  const own =
    <K, A extends { readonly labels: Labels }>(kind: ResourceType, all: ReadonlyMap<K, A>) =>
    (operation: string, id: K & string) =>
      Effect.flatMap(reach(operation), () => {
        const found = all.get(id);
        return found !== undefined && isOwned(kind, installation, found.labels)
          ? Effect.succeed(found)
          : Effect.fail(EngineNotFound.make({ operation, kind, id }));
      });
  const container = own("container", containers);
  const network = own("network", networks);
  const volume = own("volume", volumes);

  const listed = <A extends { readonly labels: Labels }>(
    kind: ResourceType,
    all: ReadonlyMap<string, A>,
    labels: Labels = {},
  ) =>
    Effect.map(reach(`list ${kind}s`), () =>
      Array.from(all.values()).filter(
        (each) => isOwned(kind, installation, each.labels) && carries(each.labels, labels),
      ),
    );

  const imageBy = (ref: string) =>
    images.get(ref) ??
    Array.from(images.values()).find(({ id, repoDigests }) => [id, ...repoDigests].includes(ref));
  const image = (operation: string, ref: string) =>
    Effect.flatMap(reach(operation), () => {
      const found = imageBy(ref);
      return found === undefined
        ? Effect.fail(EngineNotFound.make({ operation, kind: "image", id: ref }))
        : Effect.succeed(found);
    });
  const fileKey = (ref: string, path: string) => `${imageBy(ref)?.id ?? ref}\u0000${path}`;

  const publishAs = (ref: string, partial: Partial<ImageInspect> = {}) => {
    const digest = digestOf("f", manifests.size + 1);
    published.set(ref, digest);
    manifests.set(`${repositoryOf(ref)}@${digest}`, partial);
    return digest;
  };

  /** Records the call's credentials, refusing it when its repository is private to someone else. */
  const signIn = (operation: string, ref: string, auth: RegistryAuth | undefined) =>
    Effect.suspend(() => {
      const username = auth?.username ?? null;
      const password = auth === undefined ? null : Redacted.value(auth.password);
      registryAuths.push({ operation, ref, username, password });
      const own = Array.from(privateRepositories).find(([prefix]) => ref.startsWith(prefix));
      return own === undefined || own[1] === username
        ? Effect.void
        : EngineError.make({ operation, detail: "unauthorized", status: 401 });
    });

  /** A tag never published resolves to what the engine already holds under it. */
  const resolvedDigest = (ref: string) => {
    const [repository, digest] = [repositoryOf(ref), ref.split("@")[1]];
    if (digest !== undefined) {
      const isKnown = manifests.has(ref) || missingImages.has(ref) || imageBy(ref) !== undefined;
      return isKnown ? digest : undefined;
    }
    const held = images.get(ref)?.repoDigests.find((each) => each.startsWith(`${repository}@`));
    const missing = missingImages.get(ref);
    return (
      published.get(ref) ??
      held?.slice(repository.length + 1) ??
      (missing === undefined ? undefined : publishAs(ref, missing))
    );
  };

  const eventOf = (
    { id, name, labels, resolved }: FakeContainer,
    action: string,
    extra: Labels = {},
  ) =>
    publish({
      type: "container",
      action,
      id,
      attributes: { ...labels, name, image: resolved.image, ...extra },
    });

  const beginRun = Effect.fnUntraced(function* (found: FakeContainer) {
    const { health } = found.state;
    found.state = {
      ...NEVER_RAN,
      status: "running",
      running: true,
      startedAt: yield* now,
      pid: 4242,
      health: health === null ? null : "starting",
    };
    found.exited = yield* Deferred.make<number>();
  });

  const endRun = Effect.fnUntraced(function* (
    found: FakeContainer,
    exitCode: number,
    oomKilled: boolean = false,
  ) {
    const { startedAt, health } = found.state;
    const finishedAt = yield* now;
    found.state = {
      ...NEVER_RAN,
      status: "exited",
      exitCode,
      oomKilled,
      startedAt,
      finishedAt,
      health,
    };
    if (oomKilled) yield* eventOf(found, "oom");
    yield* eventOf(found, "die", { exitCode: String(exitCode) });
    yield* Deferred.succeed(found.exited, exitCode);
    yield* Queue.end(found.output);
    for (const follower of found.followers) yield* Queue.end(follower);
    found.followers.clear();
    found.output = yield* Queue.unbounded<OutputChunk, Cause.Done>();
  });

  const addContainer = Effect.fnUntraced(function* (
    { name, labels }: { readonly name: string; readonly labels: Labels },
    resolved: Policy.Resolved,
  ) {
    made += 1;
    const added: FakeContainer = {
      id: ContainerId.make(hexId("c", made)),
      name,
      labels,
      resolved,
      state: NEVER_RAN,
      limits: resolved.limits,
      exited: yield* Deferred.make<number>(),
      stdin: [],
      output: yield* Queue.unbounded<OutputChunk, Cause.Done>(),
      attaches: 0,
      mask: yield* KnownSecrets.maskOf(knownSecrets, labels, resolved.secrets),
      logs: [],
      followers: new Set(),
      stats: EMPTY_STATS,
      ignoresStop: false,
      freezesLate: false,
      signalled: yield* Deferred.make<void>(),
    };
    containers.set(added.id, added);
    return added;
  });

  /** A container in one of `statuses`. */
  const inState = Effect.fnUntraced(function* (
    operation: string,
    id: ContainerId,
    ...statuses: ReadonlyArray<string>
  ) {
    const found = yield* container(operation, id);
    const { status } = found.state;
    return statuses.includes(status)
      ? found
      : yield* conflict(operation, `container ${id} is ${status}`);
  });

  /** The container whose current run `freezer` is of. */
  const frozenBy = (freezer: Freezer) =>
    Array.from(containers.values()).find(
      (each) => isUp(each) && Equal.equals(freezerOf(each), freezer),
    );

  const pause = (found: FakeContainer) =>
    Effect.suspend(() => {
      setStatus(found, "paused");
      return eventOf(found, "pause");
    });
  const unpause = (found: FakeContainer) =>
    Effect.suspend(() => {
      setStatus(found, "running");
      return eventOf(found, "unpause");
    });

  const engine: EngineShape = {
    installation,
    ping: reach("ping"),
    info: Effect.map(reach("info"), () => ({
      serverVersion: "2.4.4",
      lsm: "apparmor" as const,
      forwardingRefused: [],
      ...capacity,
    })),
    events: Effect.fn("FakeEngine.events")(function* (filters = {}) {
      yield* reach("events");
      const subscription = yield* PubSub.subscribe(events);
      yield* SubscriptionRef.update(opened, (n) => n + 1);
      return Stream.fromSubscription(subscription).pipe(
        Stream.takeWhile((event) => event !== STREAMS_ENDED),
        Stream.filter(
          (event) => isOwned("container", installation, event.attributes) && passes(filters, event),
        ),
      );
    }),

    createNetwork: Effect.fn("FakeEngine.createNetwork")(function* (spec) {
      const { name, kind, subnet, ipv6 } = spec;
      yield* reach("create network");
      if (networks.has(name)) {
        return yield* conflict("create network", `network with name ${name} already exists`);
      }
      const id = NetworkId.make(name);
      networks.set(name, {
        id,
        name,
        labels: { ...spec.labels, ...owner, [Label.kind]: kind },
        subnets: ipv6 === undefined ? [subnet] : [subnet, ipv6.subnet],
        ipv6: ipv6 !== undefined,
        containers: [],
      });
      return id;
    }),
    inspectNetwork: (id) => network("inspect network", id),
    listNetworks: (labels) => listed("network", networks, labels),
    removeNetwork: (id) =>
      Effect.map(network("remove network", id), () => {
        networks.delete(id);
      }),

    createVolume: Effect.fn("FakeEngine.createVolume")(function* ({ name, kind, device, ...spec }) {
      yield* reach("create volume");
      const labels = { ...spec.labels, ...owner, [Label.kind]: kind };
      const known = volumes.get(name);
      if (known !== undefined) {
        if (isOwned("volume", installation, known.labels)) return known;
        return yield* conflict("create volume", `volume ${name} belongs to another installation`);
      }
      const added: VolumeInspect = {
        name,
        labels,
        mountpoint: device ?? `/srv/alloco/engine/volumes/${name}/data`,
        options: device === undefined ? {} : { type: "none", o: "bind", device },
      };
      volumes.set(name, added);
      return added;
    }),
    inspectVolume: (name) => volume("inspect volume", name),
    listVolumes: (labels) => listed("volume", volumes, labels),
    removeVolume: Effect.fn("FakeEngine.removeVolume")(function* (name) {
      yield* volume("remove volume", name);
      const user = Array.from(containers.values()).find((each) =>
        mountsOf(each).some((mount) => mount.name === name),
      );
      if (user !== undefined) {
        return yield* conflict("remove volume", `volume is in use - [${user.id}]`);
      }
      volumes.delete(name);
    }),

    resolveImage: Effect.fn("FakeEngine.resolveImage")(function* (ref, auth) {
      const operation = "resolve image";
      yield* reach(operation);
      yield* signIn(operation, ref, auth);
      const digest = resolvedDigest(ref);
      if (digest !== undefined) return digest;
      return yield* EngineNotFound.make({ operation, kind: "image", id: ref });
    }),
    pullImage: Effect.fn("FakeEngine.pullImage")(function* (ref, auth) {
      const operation = "pull image";
      const missing =
        missingImages.get(ref) ?? (imageBy(ref) === undefined ? manifests.get(ref) : undefined);
      if (missing === undefined) return yield* image(operation, ref);
      yield* reach(operation);
      yield* signIn(operation, ref, auth);
      missingImages.delete(ref);
      const id = digestOf("", images.size + 1);
      const pulled: ImageInspect = { ...EMPTY_IMAGE, id, repoDigests: [ref], ...missing };
      images.set(ref, pulled);
      return pulled;
    }),
    inspectImage: (ref) => image("inspect image", ref),
    loadImage: Effect.fn("FakeEngine.loadImage")(function* (ref, archive) {
      const operation = "load image";
      yield* reach(operation);
      const bytes = yield* Effect.map(Stream.runCollect(archive), Bytes.concat);
      const id = digestIn(bytes, ref);
      if (id === undefined) {
        const detail = `The archive has no image named ${ref}.`;
        return yield* EngineError.make({ operation, detail });
      }
      const loaded = { ...EMPTY_IMAGE, id, repoDigests: [`${repositoryOf(ref)}@${id}`] };
      images.set(ref, loaded);
      return loaded;
    }),
    listImageTags: (repository) =>
      Effect.map(reach("list images"), () =>
        Array.from(images.keys()).filter((tag) => tag.startsWith(`${repository}:`)),
      ),
    listImages: Effect.map(reach("list images"), () =>
      Object.values(Arr.groupBy(images, ([, { id }]) => id)).map((named) => {
        const [, { id, repoDigests }] = named[0];
        const sizeBytes = imageSizes.get(id) ?? 0;
        const repoTags = named.map(([tag]) => tag).filter((tag) => !tag.startsWith("sha256:"));
        return { id, layers: [[id, sizeBytes] as const], repoTags, repoDigests, sizeBytes };
      }),
    ),
    removeImage: Effect.fn("FakeEngine.removeImage")(function* (ref, expectedDigest) {
      const operation = "remove image";
      const { id } = yield* image(operation, ref);
      if (expectedDigest !== undefined && expectedDigest !== id) {
        return yield* EngineNotFound.make({ operation, kind: "image", id: ref });
      }
      const names = Array.from(images.keys()).filter((name) => images.get(name)?.id === id);
      if (images.has(ref) && names.length > 1) {
        images.delete(ref);
        return;
      }
      if (names.length > 1) {
        return yield* conflict(operation, `image ${id} is referenced in multiple repositories`);
      }
      const user = Array.from(containers.values()).find(
        ({ resolved }) => imageBy(resolved.image)?.id === id,
      );
      if (user !== undefined) {
        return yield* conflict(operation, `image is being used by container ${user.id}`);
      }
      for (const name of names) images.delete(name);
    }),

    createContainer: Effect.fn("FakeEngine.createContainer")(function* (runtime) {
      const operation = "create container";
      const spec = yield* backendSpec(installation, runtime);
      yield* reach(operation);
      const refusal = Policy.refusalOf(spec);
      if (refusal !== undefined) {
        return yield* EngineBadRequest.make({ operation, detail: refusal });
      }
      const { name } = spec;
      if (Array.from(containers.values()).some((each) => each.name === name)) {
        return yield* conflict(operation, `The name ${name} is in use by another container.`);
      }
      if (missingImages.has(spec.image) || imageBy(spec.image) === undefined) {
        return yield* EngineNotFound.make({ operation, kind: "image", id: spec.image });
      }
      const resolved = Policy.resolve(spec, { installation, lsm: "apparmor" });
      const lost = resolved.mounts.find(
        ({ kind, source }) => kind === "volume" && !volumes.has(source),
      );
      if (lost !== undefined) {
        return yield* EngineNotFound.make({ operation, kind: "volume", id: lost.source });
      }
      const added = yield* addContainer(resolved, resolved);
      created.push({ id: added.id, name, resolved });
      yield* eventOf(added, "create");
      return added.id;
    }),
    inspectContainer: (id) => Effect.map(container("inspect container", id), inspectOf),
    listContainers: (labels) =>
      Effect.map(
        listed("container", containers, labels),
        Arr.map(({ id, name, labels: own, resolved, state: { status } }) => ({
          id,
          name,
          image: resolved.image,
          state: status,
          labels: own,
        })),
      ),
    listLiveMounters: Effect.map(reach("list live mounters"), () =>
      Array.from(containers.values())
        .filter(isUp)
        .map((each) => ({
          id: each.id,
          name: each.name,
          state: isPaused(each) ? ("paused" as const) : ("running" as const),
          labels: each.labels,
          mounts: mountsOf(each),
        })),
    ),
    startContainer: Effect.fn("FakeEngine.startContainer")(function* (id) {
      const found = yield* inState("start container", id, "created", "exited", "running");
      if (found.state.status === "running") return;
      yield* beginRun(found);
      yield* eventOf(found, "start");
    }),
    stopContainer: Effect.fn("FakeEngine.stopContainer")(function* (
      id,
      { timeoutSeconds = 10 } = {},
    ) {
      const found = yield* container("stop container", id);
      if (!isUp(found)) return;
      yield* eventOf(found, "kill", { signal: "15" });
      if (isPaused(found)) yield* unpause(found);
      if (!found.ignoresStop) yield* endRun(found, STOP_EXIT_CODE);
      else {
        const within = Duration.seconds(Math.max(timeoutSeconds, 0));
        const exited = yield* Effect.timeoutOption(Deferred.await(found.exited), within);
        if (Option.isNone(exited)) {
          yield* eventOf(found, "kill", { signal: "9" });
          yield* endRun(found, KILL_EXIT_CODE);
        }
      }
      yield* eventOf(found, "stop");
    }),
    killContainer: Effect.fn("FakeEngine.killContainer")(function* (id, signal = "SIGKILL") {
      const found = yield* inState("kill container", id, "running", "paused");
      const isKill = signal === "SIGKILL";
      // The others that the server sends are SIGTERM.
      yield* eventOf(found, "kill", { signal: isKill ? "9" : "15" });
      if (isKill || !found.ignoresStop) return yield* endRun(found, KILL_EXIT_CODE);
      yield* Deferred.succeed(found.signalled, undefined);
    }),
    freezerOf: (id) => Effect.map(inState("find freezer", id, "running", "paused"), freezerOf),
    freeze: Effect.fn("FakeEngine.freeze")(function* (freezer) {
      const operation = "pause container";
      yield* reach(operation, false);
      const found = frozenBy(freezer);
      if (found === undefined) return yield* conflict(operation, "The container is not running.");
      while (found.freezesLate) {
        setStatus(found, "paused");
        yield* Effect.sleep("5 millis");
      }
      yield* pause(found);
    }),
    thaw: Effect.fn("FakeEngine.thaw")(function* (freezer) {
      yield* reach("unpause container", false);
      const found = frozenBy(freezer);
      if (found !== undefined) yield* unpause(found);
    }),
    pauseContainer: (id) => Effect.flatMap(inState("pause container", id, "running"), pause),
    unpauseContainer: Effect.fn("FakeEngine.unpauseContainer")(function* (id) {
      const found = yield* inState("unpause container", id, "paused");
      yield* unpause(found);
    }),
    removeContainer: Effect.fn("FakeEngine.removeContainer")(function* (
      id,
      { force = false } = {},
    ) {
      const operation = "remove container";
      const found = yield* force
        ? container(operation, id)
        : inState(operation, id, "created", "exited");
      if (isUp(found)) yield* endRun(found, KILL_EXIT_CODE);
      containers.delete(id);
      yield* eventOf(found, "destroy");
    }),
    updateContainer: (id, resources) =>
      Effect.map(container("update container", id), (found) => {
        found.limits = Policy.limitsOf(resources);
      }),
    waitContainer: Effect.fn("FakeEngine.waitContainer")(function* (id) {
      const found = yield* container("wait container", id);
      if (!isUp(found)) return { exitCode: found.state.exitCode };
      return { exitCode: yield* Deferred.await(found.exited) };
    }),
    stats: (id) => Effect.map(container("stats", id), ({ stats }) => stats),
    traffic: (id) => Effect.map(container("traffic", id), ({ stats }) => stats.networks),
    logs: (id, { follow = false } = {}) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const found = yield* container("logs", id);
          if (found.resolved.output !== "logged") return Stream.empty;
          const before = Stream.fromIterable([...found.logs]);
          if (!follow || !isUp(found)) return before;
          const follower = yield* Queue.unbounded<OutputChunk, Cause.Done>();
          found.followers.add(follower);
          return Stream.concat(before, Stream.fromQueue(follower)).pipe(
            Stream.ensuring(Effect.sync(() => found.followers.delete(follower))),
          );
        }),
      ),
    attach: Effect.fn("FakeEngine.attach")(function* (id) {
      const found = yield* container("attach", id);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          found.attaches += 1;
        }),
        () =>
          Effect.sync(() => {
            found.attaches -= 1;
          }),
      );
      return {
        output: Stream.fromQueue(found.output),
        write: TxScope.fenced("Engine.attach.write", (bytes: Uint8Array) =>
          Effect.suspend(() => {
            if (!isOnline)
              return EngineOffline.make({ operation: "attach", cause: "disconnected" });
            found.stdin.push(bytes);
            return Effect.void;
          }),
        ),
      };
    }),
    maskText: (id) => Effect.map(container("mask text", id), ({ mask }) => mask.text),
    exec: Effect.fn("FakeEngine.exec")(function* (id, spec) {
      const found = yield* inState("exec", id, "running");
      const { output, exitCode, kills, inspectTakes = 0, ...run } = execScript(spec);
      if (run.refused !== undefined) {
        return yield* EngineBadRequest.make({ operation: "exec", detail: run.refused });
      }
      for (const other of execs) {
        const isKilled = kills !== undefined && other.spec.env?.includes(kills) === true;
        if (isKilled && other.id === id && other.state.pid !== null) {
          other.state = { running: false, pid: other.state.pid, exitCode: KILL_EXIT_CODE };
        }
      }
      const began = { running: exitCode === null, pid: execs.length + 1, exitCode };
      let starting = run.startsAfterInspects ?? 0;
      const idle = { running: run.startsIdle !== true, pid: null, exitCode: null };
      const live: (typeof execs)[number] = { id, spec, state: starting > 0 ? idle : began };
      execs.push(live);
      const printed = Stream.fromIterable(shown(found, output));
      return {
        output: exitCode === null ? Stream.concat(printed, Stream.never) : printed,
        inspect: Effect.map(Effect.sleep(inspectTakes), () => {
          starting -= 1;
          if (starting === 0) live.state = began;
          return live.state;
        }),
      };
    }),
  };

  const existing = (id: ContainerId) =>
    Effect.suspend(() => {
      const found = containers.get(id);
      return found === undefined ? Effect.die(`no container ${id}`) : Effect.succeed(found);
    });
  const change = (id: ContainerId, update: (found: FakeContainer) => void) =>
    Effect.map(existing(id), update);

  /** Images can be named by their ref, ID or digest. */
  const control = {
    created: Effect.sync(() => [...created]),
    limitsOf: (id: ContainerId) => Effect.map(existing(id), ({ limits }) => limits),
    calls: Effect.sync(() => [...calls]),
    disconnect: Effect.sync(() => {
      isOnline = false;
    }),
    reconnect: Effect.sync(() => {
      isOnline = true;
    }),
    setCapacity: (next: typeof capacity) =>
      Effect.sync(() => {
        capacity = next;
      }),
    /** Fails the next `times` calls to `operation` before they do anything. */
    failNext: (operation: string, times = 1, as: Fault = "offline") =>
      Effect.sync(() => {
        const due = failing.get(operation) ?? [];
        failing.set(operation, [...due, ...Array.from({ length: Math.max(times, 0) }, () => as)]);
      }),
    /** Holds the next call to `operation` once it reaches the engine, until `release` completes. */
    pauseNext: Effect.fn("FakeEngine.pauseNext")(function* (operation: string) {
      const held = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      pauses.set(operation, held);
      return held;
    }),

    addImage: (ref: string, partial: Partial<ImageInspect> = {}) =>
      Effect.sync(() => {
        const id = digestOf("", images.size + 1);
        const pinned = ref.includes("@") ? ref : `${repositoryOf(ref)}@${id}`;
        images.set(ref, { ...EMPTY_IMAGE, id, repoDigests: [pinned], ...partial });
      }),
    /** Marks `ref` absent until it is pulled, as `image` says. */
    missingImage: (ref: string, partial: Partial<ImageInspect> = {}) =>
      Effect.sync(() => {
        missingImages.set(ref, partial);
      }),
    /** Moves the registry's `ref` to a new image, whose digest it answers. The engine keeps its own. */
    publish: (ref: string, partial?: Partial<ImageInspect>) =>
      Effect.sync(() => publishAs(ref, partial)),
    /** Makes the repositories under `prefix` private to `username`. */
    requireAuth: (prefix: string, username: string) =>
      Effect.sync(() => {
        privateRepositories.set(prefix, username);
      }),
    /** Every resolve and pull so far, with the credentials it carried. */
    registryAuths: Effect.sync(() => [...registryAuths]),
    declareVolumes: (ref: string, declared: ReadonlyArray<string>) =>
      Effect.sync(() => {
        const found = imageBy(ref);
        for (const [key, each] of images) {
          if (each === found) images.set(key, { ...each, volumes: declared });
        }
      }),
    setImageSize: (ref: string, bytes: number) =>
      Effect.sync(() => {
        imageSizes.set(imageBy(ref)?.id ?? ref, bytes);
      }),
    /** `null` makes a directory. */
    setImageFile: (ref: string, path: string, text: string | null) =>
      Effect.sync(() => {
        imageFiles.set(fileKey(ref, path), text);
      }),
    imageHolds: (ref: string, path: string) =>
      Effect.sync(() => imageFiles.has(fileKey(ref, path))),
    imageFile: (ref: string, path: string) =>
      Effect.sync(() => Option.fromNullishOr(imageFiles.get(fileKey(ref, path)))),

    setStats: (id: ContainerId, stats: ContainerStats) =>
      change(id, (found) => {
        found.stats = stats;
      }),
    appendLogs: (id: ContainerId, chunks: ReadonlyArray<RawChunk>) =>
      change(id, (found) => {
        found.logs.push(...shown(found, chunks));
      }),
    writeOutput: Effect.fnUntraced(function* (id: ContainerId, chunk: RawChunk) {
      const found = yield* existing(id);
      const chunks = shown(found, [chunk]);
      if (found.resolved.output === "logged") {
        found.logs.push(...chunks);
        for (const follower of found.followers) yield* Queue.offerAll(follower, chunks);
      }
      if (found.attaches > 0) yield* Queue.offerAll(found.output, chunks);
    }),
    stdinOf: (id: ContainerId) => Effect.map(existing(id), ({ stdin }) => [...stdin]),
    /** Decides what each later `exec` prints and how it ends; by default nothing, exit code 0. */
    scriptExec: (script: typeof execScript) =>
      Effect.sync(() => {
        execScript = script;
      }),
    execs: Effect.sync(() => execs.map((each) => ({ ...each }))),
    /** Makes `id` ignore every signal but SIGKILL. */
    ignoreStopSignal: (id: ContainerId) =>
      change(id, (found) => {
        found.ignoresStop = true;
      }),
    /** Waits until `killContainer` sent `id` a signal that it ignores. */
    signalled: (id: ContainerId) =>
      Effect.flatMap(existing(id), ({ signalled }) => Deferred.await(signalled)),
    /** Keeps `freeze` of `id` asking for good, as the kernel does while a process waits for its disk. */
    freezeLate: (id: ContainerId) =>
      change(id, (found) => {
        found.freezesLate = true;
      }),
    /** Stops and starts `id`, as an operator does by hand. */
    restart: Effect.fn("FakeEngine.restart")(function* (id: ContainerId) {
      yield* engine.stopContainer(id);
      yield* engine.startContainer(id);
      const found = yield* existing(id);
      yield* eventOf(found, "restart");
    }, Effect.orDie),
    /** Reports `id` as a restart policy leaves it between two runs, until unset. */
    setRestarting: (id: ContainerId, restarting: boolean) =>
      change(id, (found) => {
        const status = restarting ? "restarting" : found.state.pid > 0 ? "running" : "exited";
        found.state = { ...found.state, status, running: status !== "exited" };
      }),
    setHealth: Effect.fnUntraced(function* (id: ContainerId, health: string | null) {
      const found = yield* existing(id);
      found.state = { ...found.state, health };
      if (health !== null) yield* eventOf(found, `health_status: ${health}`);
    }),
    exit: (
      id: ContainerId,
      { exitCode, oomKilled }: { readonly exitCode: number; readonly oomKilled?: boolean },
    ) => Effect.flatMap(existing(id), (found) => endRun(found, exitCode, oomKilled)),
    /** Ends `id` without an event. */
    exitUnseen: (id: ContainerId) =>
      Effect.flatMap(existing(id), (found) => quietly(endRun(found, 1))),
    /** Adds a running container that someone else made. */
    plantForeignContainer: Effect.fn("FakeEngine.plantForeignContainer")(function* (
      name: string,
      labels: Labels,
      options: { readonly image?: string; readonly mounts?: ReadonlyArray<Mount> } = {},
    ) {
      const resolved = Policy.resolve(
        {
          name,
          kind: "helper",
          image: "foreign",
          user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
          resources: { cpuMillis: 100, memoryBytes: 64 * 1024 * 1024 },
          network: { mode: "none" },
          ...options,
        },
        { installation: "foreign", lsm: "none" },
      );
      const planted = yield* addContainer({ name, labels }, resolved);
      yield* beginRun(planted);
      return planted.id;
    }),
    plantForeignNetwork: (name: string, labels: Labels) =>
      Effect.sync(() => {
        const id = NetworkId.make(name);
        networks.set(name, { id, name, labels, subnets: [], ipv6: false, containers: [] });
        return id;
      }),

    emit: publish,
    /** Waits until at least `count` event streams have subscribed. */
    eventsOpened: (count: number) =>
      SubscriptionRef.changes(opened).pipe(
        Stream.takeUntil((n) => n >= count),
        Stream.runDrain,
      ),
    /** Restarts the engine: containers keep running, streams of events end and miss what `during` does. */
    restartEngine: (during: Effect.Effect<void> = Effect.void) =>
      Effect.andThen(quietly(during), Effect.asVoid(PubSub.publish(events, STREAMS_ENDED))),
    /** Ends every container without an event or an exit code, and the streams of events. */
    reboot: Effect.gen(function* () {
      for (const each of Array.from(containers.values()).filter(isUp)) {
        yield* quietly(endRun(each, UNKNOWN_EXIT_CODE));
        each.state = { ...each.state, finishedAt: null, rebooted: true };
      }
      yield* PubSub.publish(events, STREAMS_ENDED);
    }),
  };

  return { engine, control };
});

type Control = Effect.Success<ReturnType<typeof make>>["control"];

export class FakeEngineControl extends Context.Service<FakeEngineControl, Control>()(
  "alloco/engine/FakeEngineControl",
) {}

export const layer = (options: { readonly installation?: string } = {}) =>
  Layer.effectContext(
    Effect.map(make(options), ({ engine, control }) =>
      Context.make(Engine, engine).pipe(Context.add(FakeEngineControl, control)),
    ),
  );
