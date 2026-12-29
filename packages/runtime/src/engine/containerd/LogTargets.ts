/**
 * One file per server, build and gateway for log shippers, in Prometheus' `file_sd` format, which Grafana
 * Alloy reads with `discovery.file`. It names the log files and the server they belong to.
 */
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { Label, type Labels } from "../Labels.ts";
import type { Created } from "./ContainerExtensionCodecs.ts";
import * as JsonFile from "./JsonFile.ts";

const file = JsonFile.make(
  Schema.Array(
    Schema.Struct({
      targets: Schema.Array(Schema.String),
      labels: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);

interface Container {
  readonly id: string;
  readonly labels: Labels;
  readonly output: Created["output"];
}

/** `null` for workers, which live shortly and whose output can contain secrets. */
const labelsOf = ({ id, labels, output }: Container): Labels | null => {
  if (output === "streamed") return null;
  if (labels[Label.kind] === "gateway") {
    return {
      service_name: "alloco/gateway",
      kind: "gateway",
      project: "alloco",
      server: "gateway",
    };
  }
  if (labels[Label.kind] !== "server") return null;
  const organisation = labels[Label.organisationName];
  const project = labels[Label.projectName] ?? "unknown";
  const server = labels[Label.unitName] ?? id;
  const serverId = labels[Label.unit];
  return {
    service_name: `${organisation === undefined ? "" : `${organisation}/`}${project}/${server}`,
    kind: "server",
    ...(organisation === undefined ? {} : { organisation }),
    project,
    server,
    // Stays the same when someone renames the server.
    ...(serverId === undefined ? {} : { server_id: serverId }),
  };
};

/** Builds keep their own files: `BuildOutput` makes and removes them. */
export const isBuild = (name: string) => name.startsWith("bld_");

export const make = (fs: FileSystem.FileSystem, engineDir: string) => {
  const dir = `${engineDir}/log-targets`;
  const pathOf = (id: string) => `${dir}/${id}.json`;

  const writeLabels = (id: string, labels: Labels) => {
    const __path__ = `${engineDir}/logs/${id}/*.log`;
    return file.write(fs, pathOf(id), [{ targets: [id], labels: { __path__, ...labels } }]);
  };
  const write = (container: Container) => {
    const labels = labelsOf(container);
    return labels === null ? Effect.void : writeLabels(container.id, labels);
  };
  // Alloy only watches a directory that exists when it starts.
  const makeDir = fs.makeDirectory(dir, { recursive: true, mode: JsonFile.PRIVATE_DIR });

  return {
    write,
    writeBuild: ({
      id,
      organisation,
      project,
    }: Record<"id" | "organisation" | "project", string>) =>
      Effect.andThen(
        makeDir,
        writeLabels(id, {
          service_name: `${organisation}/${project}/build`,
          kind: "build",
          organisation,
          project,
          server: "build",
        }),
      ),
    remove: (id: string) => fs.remove(pathOf(id), { force: true }),
    /** Makes the files that a crash left out, and removes those of anything else. */
    repair: Effect.fnUntraced(function* (containers: ReadonlyArray<Container>) {
      yield* makeDir;
      const known = new Set(containers.map(({ id }) => `${id}.json`));
      const names = yield* JsonFile.names(fs, dir);
      yield* Effect.forEach(
        names.filter((name) => !known.has(name) && !isBuild(name)),
        (name) => fs.remove(`${dir}/${name}`, { force: true }),
        { concurrency: 1, discard: true },
      );
      yield* Effect.forEach(containers, write, { concurrency: 1, discard: true });
    }),
  };
};
