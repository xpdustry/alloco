/** The part of containerd's gRPC API (`containerd/api` v1.9 to v1.11, containerd 2.0 to 2.4) alloco calls. */
import type { Codec } from "./Protobuf.ts";
import * as Pb from "./Protobuf.ts";

const Empty = Pb.message("google.protobuf.Empty", {});
const Any = Pb.message("google.protobuf.Any", {
  type_url: Pb.string(1),
  value: Pb.bytes(2),
});
export type Any = typeof Any.schema.Type;
const Timestamp = Pb.message("google.protobuf.Timestamp", {
  seconds: Pb.int64(1),
  nanos: Pb.int32(2),
});
export type Timestamp = typeof Timestamp.schema.Type;
const FieldMask = Pb.message("google.protobuf.FieldMask", { paths: Pb.strings(1) });

const Mount = Pb.message("containerd.types.Mount", {
  type: Pb.string(1),
  source: Pb.string(2),
  target: Pb.string(3),
  options: Pb.strings(4),
});
export type Mount = typeof Mount.schema.Type;
const Descriptor = Pb.message("containerd.types.Descriptor", {
  media_type: Pb.string(1),
  digest: Pb.string(2),
  size: Pb.int64(3),
});
const Platform = Pb.message("containerd.types.Platform", {
  os: Pb.string(1),
  architecture: Pb.string(2),
  variant: Pb.string(3),
});

export interface Method<Request, Response> {
  readonly path: string;
  readonly request: Codec<Request>;
  readonly response: Codec<Response>;
}

const service =
  (name: string) =>
  <Request, Response>(
    method: string,
    request: Codec<Request>,
    response: Codec<Response>,
  ): Method<Request, Response> => ({ path: `/${name}/${method}`, request, response });

const VERSION = "containerd.services.version.v1";
const version = service(`${VERSION}.Version`);
export const Version = {
  Version: version(
    "Version",
    Empty,
    Pb.message(`${VERSION}.VersionResponse`, { version: Pb.string(1), revision: Pb.string(2) }),
  ),
};

const INTROSPECTION = "containerd.services.introspection.v1";
const introspection = service(`${INTROSPECTION}.Introspection`);
const Status = Pb.message("google.rpc.Status", { message: Pb.string(2) });
const Plugin = Pb.message(`${INTROSPECTION}.Plugin`, {
  type: Pb.string(1),
  id: Pb.string(2),
  exports: Pb.stringMap(5),
  init_err: Pb.embedded(7, Status),
});
export const Introspection = {
  Plugins: introspection(
    "Plugins",
    Pb.message(`${INTROSPECTION}.PluginsRequest`, { filters: Pb.strings(1) }),
    Pb.message(`${INTROSPECTION}.PluginsResponse`, { plugins: Pb.list(1, Plugin) }),
  ),
};

const LEASES = "containerd.services.leases.v1";
const leases = service(`${LEASES}.Leases`);
const Lease = Pb.message(`${LEASES}.Lease`, { id: Pb.string(1), labels: Pb.stringMap(3) });
export const Leases = {
  Create: leases(
    "Create",
    Pb.message(`${LEASES}.CreateRequest`, { id: Pb.string(1), labels: Pb.stringMap(3) }),
    Pb.message(`${LEASES}.CreateResponse`, { lease: Pb.embedded(1, Lease) }),
  ),
  Delete: leases(
    "Delete",
    Pb.message(`${LEASES}.DeleteRequest`, { id: Pb.string(1), sync: Pb.bool(2) }),
    Empty,
  ),
  List: leases(
    "List",
    Pb.message(`${LEASES}.ListRequest`, { filters: Pb.strings(1) }),
    Pb.message(`${LEASES}.ListResponse`, { leases: Pb.list(1, Lease) }),
  ),
};

const IMAGES = "containerd.services.images.v1";
const images = service(`${IMAGES}.Images`);
const Image = Pb.message(`${IMAGES}.Image`, {
  name: Pb.string(1),
  labels: Pb.stringMap(2),
  target: Pb.embedded(3, Descriptor),
});
export type Image = typeof Image.schema.Type;
export const Images = {
  Get: images(
    "Get",
    Pb.message(`${IMAGES}.GetImageRequest`, { name: Pb.string(1) }),
    Pb.message(`${IMAGES}.GetImageResponse`, { image: Pb.embedded(1, Image) }),
  ),
  List: images(
    "List",
    Pb.message(`${IMAGES}.ListImagesRequest`, { filters: Pb.strings(1) }),
    Pb.message(`${IMAGES}.ListImagesResponse`, { images: Pb.list(1, Image) }),
  ),
  Delete: images(
    "Delete",
    Pb.message(`${IMAGES}.DeleteImageRequest`, { name: Pb.string(1), sync: Pb.bool(2) }),
    Empty,
  ),
};

const CONTENT = "containerd.services.content.v1";
const content = service(`${CONTENT}.Content`);
export const Content = {
  Read: content(
    "Read",
    Pb.message(`${CONTENT}.ReadContentRequest`, {
      digest: Pb.string(1),
      offset: Pb.int64(2),
      size: Pb.int64(3),
    }),
    Pb.message(`${CONTENT}.ReadContentResponse`, { offset: Pb.int64(1), data: Pb.bytes(2) }),
  ),
};

const SNAPSHOTS = "containerd.services.snapshots.v1";
const snapshots = service(`${SNAPSHOTS}.Snapshots`);
const NewSnapshot = Pb.message(`${SNAPSHOTS}.PrepareSnapshotRequest`, {
  snapshotter: Pb.string(1),
  key: Pb.string(2),
  parent: Pb.string(3),
  labels: Pb.stringMap(4),
});
const SnapshotKey = Pb.message(`${SNAPSHOTS}.MountsRequest`, {
  snapshotter: Pb.string(1),
  key: Pb.string(2),
});
const SnapshotMounts = Pb.message(`${SNAPSHOTS}.MountsResponse`, { mounts: Pb.list(1, Mount) });
export const Snapshots = {
  Prepare: snapshots("Prepare", NewSnapshot, SnapshotMounts),
  View: snapshots("View", NewSnapshot, SnapshotMounts),
  Mounts: snapshots("Mounts", SnapshotKey, SnapshotMounts),
  Remove: snapshots("Remove", SnapshotKey, Empty),
};

const CONTAINERS = "containerd.services.containers.v1";
const containers = service(`${CONTAINERS}.Containers`);
const Runtime = Pb.message(`${CONTAINERS}.Container.Runtime`, {
  name: Pb.string(1),
  options: Pb.embedded(2, Any),
});
const Container = Pb.message(`${CONTAINERS}.Container`, {
  id: Pb.string(1),
  labels: Pb.stringMap(2),
  image: Pb.string(3),
  runtime: Pb.embedded(4, Runtime),
  spec: Pb.embedded(5, Any),
  snapshotter: Pb.string(6),
  snapshot_key: Pb.string(7),
  extensions: Pb.messageMap(10, Any),
});
export type Container = typeof Container.schema.Type;
const ContainerAnswer = Pb.message(`${CONTAINERS}.GetContainerResponse`, {
  container: Pb.embedded(1, Container),
});
export const Containers = {
  Get: containers(
    "Get",
    Pb.message(`${CONTAINERS}.GetContainerRequest`, { id: Pb.string(1) }),
    ContainerAnswer,
  ),
  ListStream: containers(
    "ListStream",
    Pb.message(`${CONTAINERS}.ListContainersRequest`, { filters: Pb.strings(1) }),
    ContainerAnswer,
  ),
  Create: containers("Create", ContainerAnswer, ContainerAnswer),
  Update: containers(
    "Update",
    Pb.message(`${CONTAINERS}.UpdateContainerRequest`, {
      container: Pb.embedded(1, Container),
      update_mask: Pb.embedded(2, FieldMask),
    }),
    ContainerAnswer,
  ),
  Delete: containers(
    "Delete",
    Pb.message(`${CONTAINERS}.DeleteContainerRequest`, { id: Pb.string(1) }),
    Empty,
  ),
};

export const TaskStatus = {
  created: 1,
  running: 2,
  stopped: 3,
  paused: 4,
  pausing: 5,
} as const;

const TASKS = "containerd.services.tasks.v1";
const tasks = service(`${TASKS}.Tasks`);
const Process = Pb.message("containerd.v1.types.Process", {
  id: Pb.string(2),
  pid: Pb.uint32(3),
  status: Pb.int32(4),
  exit_status: Pb.uint32(9),
  exited_at: Pb.embedded(10, Timestamp),
});
export type Process = typeof Process.schema.Type;
const ProcessKey = Pb.message(`${TASKS}.ProcessRequest`, {
  container_id: Pb.string(1),
  exec_id: Pb.string(2),
});
const TaskKey = Pb.message(`${TASKS}.TaskRequest`, { container_id: Pb.string(1) });
export const Tasks = {
  Create: tasks(
    "Create",
    Pb.message(`${TASKS}.CreateTaskRequest`, {
      container_id: Pb.string(1),
      rootfs: Pb.list(3, Mount),
      stdin: Pb.string(4),
      stdout: Pb.string(5),
      stderr: Pb.string(6),
      terminal: Pb.bool(7),
    }),
    Pb.message(`${TASKS}.CreateTaskResponse`, { container_id: Pb.string(1), pid: Pb.uint32(2) }),
  ),
  Start: tasks("Start", ProcessKey, Pb.message(`${TASKS}.StartResponse`, { pid: Pb.uint32(1) })),
  Delete: tasks(
    "Delete",
    TaskKey,
    Pb.message(`${TASKS}.DeleteResponse`, { id: Pb.string(1), exit_status: Pb.uint32(3) }),
  ),
  DeleteProcess: tasks(
    "DeleteProcess",
    ProcessKey,
    Pb.message(`${TASKS}.DeleteProcessResponse`, { id: Pb.string(1), exit_status: Pb.uint32(3) }),
  ),
  Get: tasks(
    "Get",
    ProcessKey,
    Pb.message(`${TASKS}.GetResponse`, { process: Pb.embedded(1, Process) }),
  ),
  List: tasks(
    "List",
    Pb.message(`${TASKS}.ListTasksRequest`, { filter: Pb.string(1) }),
    Pb.message(`${TASKS}.ListTasksResponse`, { tasks: Pb.list(1, Process) }),
  ),
  Kill: tasks(
    "Kill",
    Pb.message(`${TASKS}.KillRequest`, {
      container_id: Pb.string(1),
      exec_id: Pb.string(2),
      signal: Pb.uint32(3),
      all: Pb.bool(4),
    }),
    Empty,
  ),
  Exec: tasks(
    "Exec",
    Pb.message(`${TASKS}.ExecProcessRequest`, {
      container_id: Pb.string(1),
      stdin: Pb.string(2),
      stdout: Pb.string(3),
      stderr: Pb.string(4),
      terminal: Pb.bool(5),
      spec: Pb.embedded(6, Any),
      exec_id: Pb.string(7),
    }),
    Empty,
  ),
  CloseIO: tasks(
    "CloseIO",
    Pb.message(`${TASKS}.CloseIORequest`, {
      container_id: Pb.string(1),
      exec_id: Pb.string(2),
      stdin: Pb.bool(3),
    }),
    Empty,
  ),
  Pause: tasks("Pause", TaskKey, Empty),
  Resume: tasks("Resume", TaskKey, Empty),
  Update: tasks(
    "Update",
    Pb.message(`${TASKS}.UpdateTaskRequest`, {
      container_id: Pb.string(1),
      resources: Pb.embedded(2, Any),
    }),
    Empty,
  ),
  Wait: tasks(
    "Wait",
    ProcessKey,
    Pb.message(`${TASKS}.WaitResponse`, {
      exit_status: Pb.uint32(1),
      exited_at: Pb.embedded(2, Timestamp),
    }),
  ),
};

const EVENTS = "containerd.services.events.v1";
const events = service(`${EVENTS}.Events`);
const Envelope = Pb.message("containerd.types.Envelope", {
  timestamp: Pb.embedded(1, Timestamp),
  namespace: Pb.string(2),
  topic: Pb.string(3),
  event: Pb.embedded(4, Any),
});
export type Envelope = typeof Envelope.schema.Type;
export const Events = {
  Publish: events(
    "Publish",
    Pb.message(`${EVENTS}.PublishRequest`, { topic: Pb.string(1), event: Pb.embedded(2, Any) }),
    Empty,
  ),
  Subscribe: events(
    "Subscribe",
    Pb.message(`${EVENTS}.SubscribeRequest`, { filters: Pb.strings(1) }),
    Envelope,
  ),
};
export const TaskEvent = Pb.message("containerd.events.TaskEvent", {
  container_id: Pb.string(1),
});
export const TaskExit = Pb.message("containerd.events.TaskExit", {
  container_id: Pb.string(1),
  id: Pb.string(2),
  pid: Pb.uint32(3),
  exit_status: Pb.uint32(4),
  exited_at: Pb.embedded(5, Timestamp),
});

const STREAMING = "containerd.services.streaming.v1";
export const Streaming = { Stream: service(`${STREAMING}.Streaming`)("Stream", Any, Any) };
export const StreamInit = Pb.message(`${STREAMING}.StreamInit`, { id: Pb.string(1) });

const TRANSFER = "containerd.services.transfer.v1";
export const Transfer = {
  Transfer: service(`${TRANSFER}.Transfer`)(
    "Transfer",
    Pb.message(`${TRANSFER}.TransferRequest`, {
      source: Pb.embedded(1, Any),
      destination: Pb.embedded(2, Any),
    }),
    Empty,
  ),
};

const TRANSFERRED = "containerd.types.transfer";
export const OCIRegistry = Pb.message(`${TRANSFERRED}.OCIRegistry`, {
  reference: Pb.string(1),
  resolver: Pb.embedded(
    2,
    Pb.message(`${TRANSFERRED}.RegistryResolver`, {
      auth_stream: Pb.string(1),
      host_dir: Pb.string(3),
    }),
  ),
});
export const ImageStore = Pb.message(`${TRANSFERRED}.ImageStore`, {
  name: Pb.string(1),
  labels: Pb.stringMap(2),
  platforms: Pb.list(3, Platform),
  extra_references: Pb.list(
    6,
    Pb.message(`${TRANSFERRED}.ImageReference`, { name: Pb.string(1), is_prefix: Pb.bool(2) }),
  ),
  unpacks: Pb.list(
    10,
    Pb.message(`${TRANSFERRED}.UnpackConfiguration`, {
      platform: Pb.embedded(1, Platform),
      snapshotter: Pb.string(2),
    }),
  ),
});
export const ImageImportStream = Pb.message(`${TRANSFERRED}.ImageImportStream`, {
  stream: Pb.string(1),
  media_type: Pb.string(2),
});
export const Data = Pb.message(`${TRANSFERRED}.Data`, { data: Pb.bytes(1) });
export const WindowUpdate = Pb.message(`${TRANSFERRED}.WindowUpdate`, { update: Pb.int32(1) });
export const AuthRequest = Pb.message(`${TRANSFERRED}.AuthRequest`, {
  host: Pb.string(1),
  reference: Pb.string(2),
  wwwauthenticate: Pb.strings(3),
});
export const AUTH_CREDENTIALS = 1;
export const AuthResponse = Pb.message(`${TRANSFERRED}.AuthResponse`, {
  authType: Pb.int32(1),
  secret: Pb.string(2),
  username: Pb.string(3),
});

export const RuncOptions = Pb.message("containerd.runc.v1.Options", {
  io_uid: Pb.uint32(4),
  io_gid: Pb.uint32(5),
});
