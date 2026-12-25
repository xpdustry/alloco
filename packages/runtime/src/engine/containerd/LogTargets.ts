/**
 * One file per container or build for log shippers, in Prometheus' `file_sd` format, which Grafana Alloy
 * reads with `discovery.file`. It names the log files and the server they belong to.
 */
import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Label, type Labels } from "../Labels.ts";
import * as JsonFile from "./JsonFile.ts";

const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });

const file = JsonFile.make(
  Schema.Array(
    Schema.Struct({
      targets: Schema.Array(Schema.String),
      labels: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);

interface Target {
  readonly id: string;
  readonly kind: "server" | "gateway" | "build";
  readonly organisation?: string | undefined;
  readonly project: string;
  readonly server: string;
  /** Stays the same when someone renames the server. */
  readonly serverId?: string | undefined;
}

/** None for short-lived workers: a builder's own log can contain secrets. */
export const ofContainer = (id: string, labels: Labels): Option.Option<Target> => {
  const kind = labels[Label.kind];
  if (kind === "gateway") {
    return Option.some({ id, kind, project: "alloco", server: "gateway" });
  }
  if (kind !== "server") return Option.none();
  return Option.some({
    id,
    kind,
    organisation: labels[Label.organisationName],
    project: labels[Label.projectName] ?? "unknown",
    server: labels[Label.unitName] ?? id,
    serverId: labels[Label.unit],
  });
};

/** Files named after a container's ID. Builds have their own files here. */
const OF_CONTAINER = /^[0-9a-f]{64}\.json/u;

export const make = (dependencies: {
  readonly fs: FileSystem.FileSystem;
  readonly engineDir: string;
}) => {
  const { fs, engineDir } = dependencies;
  const dir = `${engineDir}/log-targets`;
  const pathOf = (id: string) => `${dir}/${id}.json`;

  const write = Effect.fnUntraced(function* (target: Target) {
    const { id, kind, organisation, project, server, serverId } = target;
    yield* file.write(fs, pathOf(id), [
      {
        targets: [id],
        labels: {
          __path__: `${engineDir}/logs/${id}/*.log`,
          service_name: Arr.join(
            [...(organisation === undefined ? [] : [organisation]), project, server],
            "/",
          ),
          kind,
          ...(organisation === undefined ? {} : { organisation }),
          project,
          server,
          ...(serverId === undefined ? {} : { server_id: serverId }),
        },
      },
    ]);
  });

  return {
    dir,
    /** Alloy only watches a directory that exists when it starts. */
    prepare: fs.makeDirectory(dir, { recursive: true, mode: PRIVATE_DIR }),
    write,
    remove: (id: string) => fs.remove(pathOf(id), { force: true }),
    /** Repairs what a crash left. A container made meanwhile is in neither list, and keeps its file. */
    reconcile: Effect.fnUntraced(function* <E, R>(
      logged: Effect.Effect<ReadonlyArray<Target>, E, R>,
    ) {
      const names = yield* JsonFile.names(fs, dir);
      const files = Arr.filter(names, (name) => OF_CONTAINER.test(name));
      const targets = yield* logged;
      const wanted = new Set(Arr.map(targets, ({ id }) => `${id}.json`));
      yield* Effect.forEach(
        Arr.filter(files, (name) => !wanted.has(name)),
        (name) => fs.remove(`${dir}/${name}`, { force: true }),
        { concurrency: 1, discard: true },
      );
      yield* Effect.forEach(
        Arr.filter(targets, ({ id }) => !files.includes(`${id}.json`)),
        write,
        { concurrency: 1, discard: true },
      );
    }),
  };
};
