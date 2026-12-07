import * as Schema from "effect/Schema";

import { ContainerId, NetworkId } from "./Objects.ts";

const Labels = Schema.Record(Schema.String, Schema.String).pipe(Schema.NullOr, Schema.optionalKey);
const Strings = Schema.Array(Schema.String).pipe(Schema.NullOr, Schema.optionalKey);
const Count = Schema.Finite.pipe(Schema.optionalKey);

export const Refusal = Schema.Struct({ message: Schema.String });

export const Version = Schema.Struct({
  Version: Schema.String,
  ApiVersion: Schema.String,
});

export const Info = Schema.Struct({
  ServerVersion: Schema.String,
  CgroupDriver: Schema.String.pipe(Schema.optionalKey),
  CgroupVersion: Schema.String.pipe(Schema.optionalKey),
  SecurityOptions: Strings,
  LoggingDriver: Schema.String.pipe(Schema.optionalKey),
  DefaultAddressPools: Schema.Array(
    Schema.Struct({ Base: Schema.String, Size: Schema.Finite }),
  ).pipe(Schema.NullOr, Schema.optionalKey),
  NCPU: Count,
  MemTotal: Count,
});

export const Event = Schema.Struct({
  Type: Schema.String,
  Action: Schema.String,
  Actor: Schema.Struct({ ID: Schema.String, Attributes: Labels }),
  time: Schema.Finite,
  timeNano: Count,
});

export const Network = Schema.Struct({
  Id: NetworkId,
  Name: Schema.String,
  Created: Schema.String.pipe(Schema.optionalKey),
  Labels,
  EnableIPv6: Schema.Boolean.pipe(Schema.optionalKey),
  IPAM: Schema.Struct({
    Config: Schema.Array(Schema.Struct({ Subnet: Schema.String.pipe(Schema.optionalKey) })).pipe(
      Schema.NullOr,
      Schema.optionalKey,
    ),
  }).pipe(Schema.NullOr, Schema.optionalKey),
  Containers: Schema.Record(ContainerId, Schema.Unknown).pipe(Schema.NullOr, Schema.optionalKey),
});

export const CreatedContainer = Schema.Struct({ Id: ContainerId });
export const CreatedNetwork = Schema.Struct({ Id: NetworkId });

export const Volume = Schema.Struct({
  Name: Schema.String,
  Labels,
  Mountpoint: Schema.String.pipe(Schema.optionalKey),
  Options: Labels,
});

export const VolumeList = Schema.Struct({ Volumes: Volume.pipe(Schema.Array, Schema.NullOr) });

/** `GET /system/df?type=volume&verbose=true`; Docker reports `Size: -1` when unsized. */
export const VolumeUsage = Schema.Struct({
  VolumeUsage: Schema.Struct({
    Items: Schema.Array(
      Schema.Struct({
        Name: Schema.String,
        UsageData: Schema.Struct({ Size: Schema.Int }).pipe(Schema.NullOr, Schema.optionalKey),
      }),
    ).pipe(Schema.NullOr, Schema.optionalKey),
  }).pipe(Schema.NullOr, Schema.optionalKey),
});

export const ImageList = Schema.Array(
  Schema.Struct({
    Id: Schema.String,
    RepoTags: Strings,
    RepoDigests: Strings,
    Size: Schema.Finite.pipe(Schema.optionalKey),
  }),
);

export const Image = Schema.Struct({
  Id: Schema.String,
  RepoDigests: Strings,
  Config: Schema.Struct({
    User: Schema.String.pipe(Schema.optionalKey),
    Entrypoint: Strings,
    Cmd: Strings,
    Volumes: Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.NullOr, Schema.optionalKey),
  }).pipe(Schema.NullOr, Schema.optionalKey),
});

export const Progress = Schema.Struct({
  stream: Schema.String.pipe(Schema.optionalKey),
  error: Schema.String.pipe(Schema.optionalKey),
  errorDetail: Schema.Struct({ message: Schema.String.pipe(Schema.optionalKey) }).pipe(
    Schema.optionalKey,
  ),
});

export const ContainerInspect = Schema.Struct({
  Id: ContainerId,
  Name: Schema.String,
  Image: Schema.String,
  State: Schema.Struct({
    Status: Schema.String,
    Running: Schema.Boolean,
    Paused: Schema.Boolean,
    OOMKilled: Schema.Boolean,
    ExitCode: Schema.Finite,
    Pid: Schema.Finite,
    StartedAt: Schema.String,
    FinishedAt: Schema.String,
  }),
  Config: Schema.Struct({ Labels }),
  HostConfig: Schema.Struct({
    Memory: Count,
    MemorySwap: Count,
    CpuPeriod: Count,
    CpuQuota: Count,
    PidsLimit: Schema.NullOr(Schema.Finite).pipe(Schema.optionalKey),
    RestartPolicy: Schema.Struct({ Name: Schema.String }).pipe(Schema.NullOr, Schema.optionalKey),
  }),
  Mounts: Schema.Array(
    Schema.Struct({
      Type: Schema.String,
      Name: Schema.String.pipe(Schema.optionalKey),
      Source: Schema.String.pipe(Schema.optionalKey),
      Destination: Schema.String,
      RW: Schema.Boolean.pipe(Schema.optionalKey),
    }),
  ).pipe(Schema.NullOr, Schema.optionalKey),
  NetworkSettings: Schema.Struct({
    Networks: Schema.Record(
      Schema.String,
      Schema.Struct({ IPAddress: Schema.String.pipe(Schema.optionalKey), Aliases: Strings }),
    ).pipe(Schema.NullOr, Schema.optionalKey),
  }).pipe(Schema.NullOr, Schema.optionalKey),
});
export type ContainerInspect = typeof ContainerInspect.Type;

export const ContainerListItem = Schema.Struct({
  Id: ContainerId,
  Names: Strings,
  Image: Schema.String,
  State: Schema.String,
  Labels,
});

export const MountingListItem = Schema.Struct({
  ...ContainerListItem.fields,
  Mounts: Schema.Array(
    Schema.Struct({
      Type: Schema.String,
      Name: Schema.String.pipe(Schema.optionalKey),
      Source: Schema.String.pipe(Schema.optionalKey),
      RW: Schema.Boolean.pipe(Schema.optionalKey),
    }),
  ).pipe(Schema.NullOr, Schema.optionalKey),
});

/** Docker returns HTTP 200 even when a wait fails; check `Error` before trusting `StatusCode`. */
export const Waited = Schema.Struct({
  StatusCode: Schema.Finite,
  Error: Schema.Struct({ Message: Schema.String }).pipe(Schema.NullOr, Schema.optionalKey),
});

export const Stats = Schema.Struct({
  cpu_stats: Schema.Struct({
    cpu_usage: Schema.Struct({ total_usage: Schema.Finite }).pipe(Schema.optionalKey),
  }).pipe(Schema.optionalKey),
  memory_stats: Schema.Struct({ usage: Count }).pipe(Schema.optionalKey),
  pids_stats: Schema.Struct({ current: Count }).pipe(Schema.optionalKey),
  networks: Schema.Record(
    Schema.String,
    Schema.Struct({ rx_bytes: Schema.Finite, tx_bytes: Schema.Finite }),
  ).pipe(Schema.NullOr, Schema.optionalKey),
});

/** `X-Docker-Container-Path-Stat`, base64 JSON; `mode` is a Go `os.FileMode` (uint32). */
export const PathStat = Schema.Struct({
  name: Schema.String,
  size: Schema.Finite,
  mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff })),
  mtime: Schema.String,
  linkTarget: Schema.String,
});
