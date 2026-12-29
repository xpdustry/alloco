/** What alloco keeps of a container that containerd has no field for, as JSON extensions of its record. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EngineError } from "../EngineErrors.ts";
import { BindMount } from "../SelfObjects.ts";
import * as Oci from "./Oci.ts";
import type { Any } from "./Protobuf.ts";
import { HostBase } from "./UserNamespace.ts";

export const CREATED = "alloco.created";
export const STARTED = "alloco.started";
/** Marks a container of the node itself, which `SelfContainers` manages. */
export const SELF = "alloco.self";
const OCI_TYPES = "types.containerd.io/opencontainers/runtime-spec/1";

const Created = Schema.Struct({
  name: Schema.String,
  /** As asked for. containerd's own record has the name it was found under. */
  image: Schema.String,
  stopSignal: Schema.String,
  console: Schema.Boolean,
  healthcheck: Schema.NullOr(Oci.Healthcheck),
  restart: Schema.Literals(["never", "always"]),
  /** `file` output goes straight to a file, which works while alloco is not running. */
  output: Schema.Literals(["logged", "streamed", "file"]),
  /** The network it joins on every start; `null` for the host's or none. */
  network: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      ipv4: Schema.NullOr(Schema.String),
      aliases: Schema.Array(Schema.String),
      ipv4Only: Schema.Boolean,
    }),
  ),
  ports: Schema.Array(
    Schema.Struct({
      containerPort: Schema.Int,
      protocol: Schema.Literals(["tcp", "udp"]),
      hostIp: Schema.String,
      hostPort: Schema.Int,
    }),
  ),
  /** The snapshots of the images it mounts. */
  views: Schema.Array(Schema.String),
  mounts: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      name: Schema.NullOr(Schema.String),
      source: Schema.String,
      destination: Schema.String,
      readOnly: Schema.Boolean,
    }),
  ),
  /** Where the container's user IDs start on the host; `null` when it shares the host's. */
  hostBase: Schema.NullOr(HostBase),
  /** The project its root filesystem's quota counts under; `null` without a quota. */
  projectId: Schema.NullOr(Schema.Int),
  /**
   * What its output must not show, kept so that a later alloco masks a value that was replaced
   * meanwhile. containerd has them in the container's environment too. Absent on containers from
   * before alloco masked output.
   */
  secrets: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Created = typeof Created.Type;

/** The boot tells a process from a later one with the same PID. */
const Started = Schema.Struct({ at: Schema.String, pid: Schema.Int, bootId: Schema.String });

/** What `inspect` reports of a node's container that the OCI spec does not say. */
const Self = Schema.Struct({
  imageId: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  mounts: Schema.Array(BindMount),
  logPath: Schema.String,
});

/** The fields alloco reads of what it or someone else wrote. The rest stays as it is. */
const open = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);
const strings = Schema.Array(Schema.String);

const Spec = open({
  hostname: Schema.String,
  process: open({ args: strings, env: strings, cwd: Schema.String }),
  linux: open({
    cgroupsPath: Schema.String,
    resources: open({
      memory: Schema.Struct({ limit: Schema.Int, swap: Schema.Int }),
      cpu: Schema.Struct({ quota: Schema.Int, period: Schema.Int }),
    }),
    namespaces: Schema.Array(open({ type: Schema.String })),
  }),
});
export type Process = (typeof Spec.Type)["process"];

const ForeignSpec = open({
  mounts: Schema.optionalKey(
    Schema.Array(
      open({
        type: Schema.optionalKey(Schema.String),
        source: Schema.optionalKey(Schema.String),
        options: Schema.optionalKey(strings),
      }),
    ),
  ),
});

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const pack = (
  type_url: string,
  operation: string,
  value: unknown,
): Effect.Effect<Any, EngineError> =>
  Effect.mapBoth(encodeJson(value), {
    onSuccess: (json) => ({ type_url, value: encoder.encode(json) }),
    onFailure: ({ message }) => EngineError.make({ operation, detail: message }),
  });

const record = <A, I>(type: string, schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
  return {
    pack: (operation: string, value: A) => pack(type, operation, value),
    unpack: (operation: string, any: Any | undefined): Effect.Effect<A, EngineError> =>
      Effect.mapError(decode(decoder.decode(any?.value)), ({ message }) =>
        EngineError.make({ operation, detail: `${type} is unreadable: ${message}` }),
      ),
  };
};

export const created = record("alloco.dev/container/1/Created", Created);
export const started = record("alloco.dev/container/1/Started", Started);
export const self = record("alloco.dev/container/1/Self", Self);
export const spec = record(`${OCI_TYPES}/Spec`, Spec);
export const foreignSpec = record(`${OCI_TYPES}/Spec`, ForeignSpec);
export const packSpec = (operation: string, value: object) =>
  pack(`${OCI_TYPES}/Spec`, operation, value);
export const packProcess = (operation: string, value: Process) =>
  pack(`${OCI_TYPES}/Process`, operation, value);
export const packResources = (operation: string, value: object) =>
  pack(`${OCI_TYPES}/LinuxResources`, operation, value);
