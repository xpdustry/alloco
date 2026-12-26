/** What alloco keeps of a container that containerd has no field for, as JSON extensions of its record. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EngineError } from "../EngineErrors.ts";
import type { Any } from "./ContainerdMessages.ts";
import * as Oci from "./Oci.ts";
import { Process, Resources, Spec } from "./OciSpec.ts";
import * as SelfSpec from "./SelfSpec.ts";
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

const ForeignSpec = Schema.Struct({
  mounts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        type: Schema.optionalKey(Schema.String),
        source: Schema.optionalKey(Schema.String),
        options: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
});

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const json = <A, I>(typeUrl: string, schema: Schema.Codec<A, I>) => {
  const text = Schema.fromJsonString(schema);
  const encode = Schema.encodeEffect(text);
  const decode = Schema.decodeUnknownEffect(text);
  const unreadable = (operation: string) => (error: { readonly message: string }) =>
    EngineError.make({ operation, detail: `${typeUrl} is unreadable: ${error.message}` });
  return {
    pack: (operation: string, value: A): Effect.Effect<Any, EngineError> =>
      Effect.mapBoth(encode(value), {
        onSuccess: (written) => ({ type_url: typeUrl, value: encoder.encode(written) }),
        onFailure: unreadable(operation),
      }),
    unpack: (operation: string, any: Any | undefined): Effect.Effect<A, EngineError> =>
      Effect.mapError(decode(decoder.decode(any?.value)), unreadable(operation)),
  };
};

export const created = json("alloco.dev/container/1/Created", Created);
export const started = json("alloco.dev/container/1/Started", Started);
export const spec = json(`${OCI_TYPES}/Spec`, Spec);
export const foreignSpec = json(`${OCI_TYPES}/Spec`, ForeignSpec);
export const self = json("alloco.dev/container/1/Self", SelfSpec.Created);
export const selfSpec = json(`${OCI_TYPES}/Spec`, SelfSpec.Spec);
export const process = json(`${OCI_TYPES}/Process`, Process);
export const resources = json(`${OCI_TYPES}/LinuxResources`, Resources);
