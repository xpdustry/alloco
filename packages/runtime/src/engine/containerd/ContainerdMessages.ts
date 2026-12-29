/** The part of containerd's gRPC API (`containerd/api` v1.9 to v1.11, containerd 2.0 to 2.4) alloco calls. */
import type { Codec } from "./Protobuf.ts";
import * as Pb from "./Protobuf.ts";

const Empty = Pb.message({});
const Timestamp = Pb.message({ seconds: Pb.int(1), nanos: Pb.int(2) });
export type Timestamp = typeof Timestamp.schema.Type;
const Mount = Pb.message({
  type: Pb.string(1),
  source: Pb.string(2),
  target: Pb.string(3),
  options: Pb.strings(4),
});
export type Mount = typeof Mount.schema.Type;
const Platform = Pb.message({ os: Pb.string(1), architecture: Pb.string(2) });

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
  ): Method<Request, Response> => ({
    path: `/containerd.services.${name}/${method}`,
    request,
    response,
  });

const Filters = Pb.message({ filters: Pb.strings(1) });

export const Version = service("version.v1.Version")(
  "Version",
  Empty,
  Pb.message({ version: Pb.string(1) }),
);

const Plugin = Pb.message({
  exports: Pb.stringMap(5),
  init_err: Pb.embedded(7, Pb.message({ message: Pb.string(2) })),
});
export const Plugins = service("introspection.v1.Introspection")(
  "Plugins",
  Filters,
  Pb.message({ plugins: Pb.list(1, Plugin) }),
);

const leases = service("leases.v1.Leases");
const Lease = Pb.message({ id: Pb.string(1), labels: Pb.stringMap(3) });
export const Leases = {
  Create: leases("Create", Lease, Empty),
  Delete: leases("Delete", Pb.message({ id: Pb.string(1) }), Empty),
};

const images = service("images.v1.Images");
const Target = Pb.message({ media_type: Pb.string(1), digest: Pb.string(2), size: Pb.int(3) });
const Image = Pb.message({ name: Pb.string(1), target: Pb.embedded(3, Target) });
export type Image = typeof Image.schema.Type;
export const Images = {
  List: images("List", Filters, Pb.message({ images: Pb.list(1, Image) })),
  Delete: images(
    "Delete",
    Pb.message({ name: Pb.string(1), sync: Pb.bool(2), target: Pb.embedded(3, Target) }),
    Empty,
  ),
};

export const ReadContent = service("content.v1.Content")(
  "Read",
  Pb.message({ digest: Pb.string(1), size: Pb.int(3) }),
  Pb.message({ data: Pb.bytes(2) }),
);

const snapshots = service("snapshots.v1.Snapshots");
const snapshotKey = { snapshotter: Pb.string(1), key: Pb.string(2) };
const SnapshotKey = Pb.message(snapshotKey);
const NewSnapshot = Pb.message({ ...snapshotKey, parent: Pb.string(3), labels: Pb.stringMap(4) });
const Mounts = Pb.message({ mounts: Pb.list(1, Mount) });
export const Snapshots = {
  Prepare: snapshots("Prepare", NewSnapshot, Mounts),
  View: snapshots("View", NewSnapshot, Mounts),
  Mounts: snapshots("Mounts", SnapshotKey, Mounts),
  Remove: snapshots("Remove", SnapshotKey, Empty),
};

const containers = service("containers.v1.Containers");
const Id = Pb.message({ id: Pb.string(1) });
const Container = Pb.message({
  id: Pb.string(1),
  labels: Pb.stringMap(2),
  image: Pb.string(3),
  runtime: Pb.embedded(4, Pb.message({ name: Pb.string(1), options: Pb.embedded(2, Pb.Any) })),
  spec: Pb.embedded(5, Pb.Any),
  snapshotter: Pb.string(6),
  snapshot_key: Pb.string(7),
  extensions: Pb.messageMap(10, Pb.Any),
});
export type Container = typeof Container.schema.Type;
const OneContainer = Pb.message({ container: Pb.embedded(1, Container) });
export const Containers = {
  Get: containers("Get", Id, OneContainer),
  ListStream: containers("ListStream", Filters, OneContainer),
  Create: containers("Create", OneContainer, OneContainer),
  Update: containers(
    "Update",
    Pb.message({
      container: Pb.embedded(1, Container),
      update_mask: Pb.embedded(2, Pb.message({ paths: Pb.strings(1) })),
    }),
    OneContainer,
  ),
  Delete: containers("Delete", Id, Empty),
};

export const TaskStatus = { created: 1, running: 2, stopped: 3, paused: 4, pausing: 5 } as const;

const tasks = service("tasks.v1.Tasks");
const Process = Pb.message({
  id: Pb.string(2),
  pid: Pb.int(3),
  status: Pb.int(4),
  exit_status: Pb.int(9),
  exited_at: Pb.embedded(10, Timestamp),
});
const TaskKey = Pb.message({ container_id: Pb.string(1) });
const ProcessKey = Pb.message({ container_id: Pb.string(1), exec_id: Pb.string(2) });
export const Tasks = {
  Create: tasks(
    "Create",
    Pb.message({
      container_id: Pb.string(1),
      rootfs: Pb.list(3, Mount),
      stdin: Pb.string(4),
      stdout: Pb.string(5),
      stderr: Pb.string(6),
    }),
    Pb.message({ pid: Pb.int(2) }),
  ),
  Start: tasks("Start", ProcessKey, Pb.message({ pid: Pb.int(1) })),
  Delete: tasks("Delete", TaskKey, Empty),
  DeleteProcess: tasks("DeleteProcess", ProcessKey, Empty),
  Get: tasks("Get", ProcessKey, Pb.message({ process: Pb.embedded(1, Process) })),
  Kill: tasks(
    "Kill",
    Pb.message({ container_id: Pb.string(1), exec_id: Pb.string(2), signal: Pb.int(3) }),
    Empty,
  ),
  Exec: tasks(
    "Exec",
    Pb.message({
      container_id: Pb.string(1),
      stdout: Pb.string(3),
      stderr: Pb.string(4),
      spec: Pb.embedded(6, Pb.Any),
      exec_id: Pb.string(7),
    }),
    Empty,
  ),
  Resume: tasks("Resume", TaskKey, Empty),
  Update: tasks(
    "Update",
    Pb.message({ container_id: Pb.string(1), resources: Pb.embedded(2, Pb.Any) }),
    Empty,
  ),
  Wait: tasks("Wait", ProcessKey, Pb.message({ exit_status: Pb.int(1) })),
};

const events = service("events.v1.Events");
const Envelope = Pb.message({
  timestamp: Pb.embedded(1, Timestamp),
  topic: Pb.string(3),
  event: Pb.embedded(4, Pb.Any),
});
export type Envelope = typeof Envelope.schema.Type;
export const Events = {
  Publish: events(
    "Publish",
    Pb.message({ topic: Pb.string(1), event: Pb.embedded(2, Pb.Any) }),
    Empty,
  ),
  Subscribe: events("Subscribe", Filters, Envelope),
};
/** Any event of a container or a task. Only an exit has more than the first field. */
/** Of a container or a task: all have its ID first. */
export const ContainerEvent = Pb.message({ container_id: Pb.string(1) });
export const TaskExit = Pb.message({
  container_id: Pb.string(1),
  id: Pb.string(2),
  exit_status: Pb.int(4),
  exited_at: Pb.embedded(5, Timestamp),
});

export const Stream = service("streaming.v1.Streaming")("Stream", Pb.Any, Pb.Any);
export const StreamInit = Pb.packable("containerd.services.streaming.v1.StreamInit", {
  id: Pb.string(1),
});
export const Transfer = service("transfer.v1.Transfer")(
  "Transfer",
  Pb.message({ source: Pb.embedded(1, Pb.Any), destination: Pb.embedded(2, Pb.Any) }),
  Empty,
);

const TRANSFER = "containerd.types.transfer";
export const OCIRegistry = Pb.packable(`${TRANSFER}.OCIRegistry`, {
  reference: Pb.string(1),
  resolver: Pb.embedded(2, Pb.message({ auth_stream: Pb.string(1), host_dir: Pb.string(3) })),
});
export const ImageStore = Pb.packable(`${TRANSFER}.ImageStore`, {
  name: Pb.string(1),
  platforms: Pb.list(3, Platform),
  extra_references: Pb.list(6, Pb.message({ name: Pb.string(1), is_prefix: Pb.bool(2) })),
  unpacks: Pb.list(
    10,
    Pb.message({ platform: Pb.embedded(1, Platform), snapshotter: Pb.string(2) }),
  ),
});
export const ImageImportStream = Pb.packable(`${TRANSFER}.ImageImportStream`, {
  stream: Pb.string(1),
});
export const Data = Pb.packable(`${TRANSFER}.Data`, { data: Pb.bytes(1) });
export const WindowUpdate = Pb.message({ update: Pb.int(1) });
export const AuthRequest = Pb.message({ host: Pb.string(1) });
export const AuthResponse = Pb.packable(`${TRANSFER}.AuthResponse`, {
  /** 1 for a user name and password. */
  authType: Pb.int(1),
  secret: Pb.string(2),
  username: Pb.string(3),
});

export const RuncOptions = Pb.packable("containerd.runc.v1.Options", {
  io_uid: Pb.int(4),
  io_gid: Pb.int(5),
});
