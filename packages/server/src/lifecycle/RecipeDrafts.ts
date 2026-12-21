/**
 * Build an editable recipe from the server configuration without decrypting secrets.
 * List omitted settings in `leftOut`. Plain values can contain credentials too, so `copied`
 * names the fields to review before sharing the YAML.
 */
import { Access, type Catalog, type Ids } from "@alloco/contract";
import { VariableValues } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Yaml from "yaml";

import type { Viewer } from "#access/Policy.ts";
import * as Environment from "#catalog/Environment.ts";
import { recipeAt } from "#catalog/RecipeRevisions.ts";
import { fetchUnit, selectPorts } from "#catalog/UnitRows.ts";
import * as Parser from "#recipe-format/Parser.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { recordedProcess } from "./UnitSpecs.ts";

const GiB = 1024 * 1024 * 1024;

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63)
    .replace(/-+$/u, "") || "server";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const refused = (detail: string) => Invalid.make({ code: "invalid_unit", detail });

const CountRow = Schema.Struct({ count: Schema.Int });

const domainsOf = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT count(*) AS count FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      WHERE p.unit_id = ${unit}
    `.pipe(Rows.oneOr(CountRow, () => refused("The server's domains could not be counted."))),
  );

const filesOf = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT (SELECT count(*) FROM managed_file WHERE unit_id = ${unit})
        + (SELECT count(*) FROM key_patch WHERE unit_id = ${unit}) AS count
    `.pipe(Rows.oneOr(CountRow, () => refused("The server's files could not be counted."))),
  );

const portsOf = (ports: ReadonlyArray<Catalog.UnitPort>) =>
  Arr.map(ports, (port) => ({
    name: `port-${port.containerPort}${port.protocol === "udp" ? "-udp" : ""}`,
    containerPort: port.containerPort,
    ...(port.protocol === "udp" ? { protocol: "udp" } : {}),
    exposure: port.http ? "http" : port.hostPort === null ? "private" : "public",
  }));

const volumesOf = Effect.fn("RecipeDrafts.volumesOf")(function* (
  mounts: ReadonlyArray<Catalog.UnitMount>,
) {
  const names = new Set<string>();
  return yield* Effect.forEach(
    mounts,
    Effect.fnUntraced(function* (mount) {
      const volume = yield* fetchVolume(mount.volumeId);
      let name = slugOf(mount.volumeName);
      while (names.has(name)) name = `${name.slice(0, 60)}-${names.size + 1}`;
      names.add(name);
      const sizeGiB = Math.min(4096, Math.max(1, Math.ceil(volume.capBytes / GiB)));
      return { name, target: mount.target, sizeGiB };
    }),
    { concurrency: 1 },
  );
});

/** The server's own variables: plain values as defaults, secrets as values each server sets. */
const variablesOf = (own: ReadonlyArray<Environment.Entry>) =>
  Object.fromEntries(
    Arr.map(own, ({ key, value }) =>
      value.kind === "secret"
        ? ([key, { secret: true, required: true }] as const)
        : ([key, { default: VariableValues.escape(value.value) }] as const),
    ),
  );

/** `path` as a recipe writes it: `/srv/` and `/srv/./data//` become `/srv` and `/srv/data`. */
const normalized = (path: string) => {
  const kept: Array<string> = [];
  for (const part of path.split("/")) {
    if (part === "..") kept.pop();
    else if (part !== "" && part !== ".") kept.push(part);
  }
  return `/${kept.join("/")}`;
};

// An empty command means the image's own, which a recipe says by leaving `cmd` out.
const commandOf = (process: Catalog.UnitProcess) =>
  process.cmd === null || process.cmd.length === 0 ? null : process.cmd;

const runtimeOf = (
  process: Catalog.UnitProcess,
  recorded: {
    readonly stopSignal?: string;
    readonly ipv4Only?: true;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
) => ({
  image: process.image,
  user: process.user ?? process.runsAs,
  ...(process.entrypoint === null ? {} : { entrypoint: process.entrypoint }),
  ...(commandOf(process) === null ? {} : { cmd: commandOf(process) }),
  ...(process.workingDir === null ? {} : { workingDir: normalized(process.workingDir) }),
  ...(process.console ? { console: true } : {}),
  ...(process.stopGraceSeconds === null ? {} : { stopGraceSeconds: process.stopGraceSeconds }),
  ...(recorded.stopSignal === undefined ? {} : { stopSignal: recorded.stopSignal }),
  ...(recorded.ipv4Only === true ? { ipv4Only: true } : {}),
  ...(recorded.env === undefined ? {} : { env: recorded.env }),
});

/** What a server holds that the draft does not, in the words `leftOut` uses. */
interface Held {
  readonly unit: Catalog.Unit;
  readonly process: Catalog.UnitProcess;
  readonly environment: Environment.Environment;
  /** The server's own variables a fixed value of the same name hides. */
  readonly hidden: ReadonlyArray<Environment.Entry>;
  readonly ports: ReadonlyArray<Catalog.UnitPort>;
  readonly mounts: ReadonlyArray<Catalog.UnitMount>;
  readonly domains: number;
  readonly files: number;
}

const unless = (empty: boolean, line: string): ReadonlyArray<string> => (empty ? [] : [line]);

/** What the draft copies as written that could hold something private: names, never values. */
const copiedOf = (
  process: Catalog.UnitProcess,
  own: ReadonlyArray<Environment.Entry>,
  fixed: Readonly<Record<string, string>>,
) => [
  ...Arr.filterMap(own, ({ key, value }) =>
    value.kind === "secret"
      ? Result.failVoid
      : Result.succeed(`The value of ${key}, as its default.`),
  ),
  ...Arr.map(Object.keys(fixed), (key) => `The fixed value of ${key}.`),
  ...unless(commandOf(process) === null, "The command."),
  ...unless(process.entrypoint === null, "The entrypoint."),
  ...unless(process.readiness.type !== "http", "The readiness check's path."),
  ...unless(process.readiness.type !== "console", "The readiness check's line."),
];

const leftOutOf = ({ unit, process, environment, hidden, ports, mounts, domains, files }: Held) => [
  ...Arr.filterMap(environment.own, ({ key, value }) =>
    value.kind === "secret" && !Arr.some(hidden, (entry) => entry.key === key)
      ? Result.succeed(
          `The value of the secret ${key}: each server made from the recipe sets its own.`,
        )
      : Result.failVoid,
  ),
  ...Arr.map(
    hidden,
    ({ key }) => `The variable ${key}: its recipe's fixed value of that name runs in its place.`,
  ),
  ...unless(
    environment.project.length === 0,
    `${plural(environment.project.length, "variable", "variables")} of the project.`,
  ),
  ...Arr.filterMap(ports, (port) =>
    port.hostPort === null
      ? Result.failVoid
      : Result.succeed(
          `Host port ${port.hostPort} of ${port.containerPort}/${port.protocol}: each server publishes its own.`,
        ),
  ),
  ...unless(domains === 0, `${plural(domains, "domain", "domains")}.`),
  ...unless(
    !Arr.some(mounts, (mount) => !mount.readOnly),
    "The volumes' contents: export a backup of each to move them.",
  ),
  ...Arr.filterMap(mounts, (mount) =>
    mount.readOnly
      ? Result.succeed(`The read-only mount at ${mount.target}, another server's volume.`)
      : Result.failVoid,
  ),
  ...unless(files === 0, `${plural(files, "managed file", "managed files")}.`),
  ...unless(unit.startsAfter.length === 0, "The servers it starts after."),
  ...unless(
    process.capAdd.length === 0,
    `Added capabilities (${Arr.join(process.capAdd, ", ")}): recipes cannot add them.`,
  ),
  ...unless(process.shmSizeBytes === null, "The size of /dev/shm."),
  ...unless(
    unit.recipeId === null,
    "Its recipe's install steps and console commands: start from that recipe instead.",
  ),
];

/** The server's process, refused when it has none yet or runs a build of this node. */
const processOf = (unit: Catalog.Unit) => {
  const process = unit.config?.process ?? null;
  if (process === null) {
    return Effect.fail(refused("The server has no process to draft a recipe from yet."));
  }
  return process.buildId === null
    ? Effect.succeed(process)
    : Effect.fail(
        refused(
          "The server runs an image built on this node, which no other node has: push it to a registry and point the server at it first.",
        ),
      );
};

/** The icon of the recipe the server runs, if that recipe names one and still parses. */
const iconOf = (revision: Ids.RecipeRevisionId | null) =>
  revision === null
    ? Effect.void
    : recipeAt(revision).pipe(
        Effect.map((recipe) => recipe.icon),
        Effect.catchTags({ RecipeInvalid: () => Effect.void }),
      );

/**
 * A draft recipe from `unit`, for a viewer who may read its configuration. Refuses a server that
 * runs a build of this node: its image exists nowhere else.
 */
export const draftOf = Effect.fn("RecipeDrafts.draftOf")(function* (
  viewer: Viewer,
  unitId: Ids.UnitId,
) {
  yield* viewer.require("power.read", { unit: unitId });
  yield* viewer.require("config.read", { scope: Access.unitScope(unitId) });
  const { unit } = yield* fetchUnit(unitId);
  const process = yield* processOf(unit);
  const { before, from } = yield* recordedProcess(unitId);
  const icon = yield* iconOf(from);
  const environment = yield* Environment.read(unitId);
  const ports = yield* selectPorts(unitId);
  const mounts = unit.config?.mounts ?? [];
  const writable = Arr.filter(mounts, (mount) => !mount.readOnly);
  const volumes = yield* volumesOf(writable);
  const domains = yield* domainsOf(unitId);
  const files = yield* filesOf(unitId);
  const fixed = before?.env ?? {};
  const hidden = Arr.filter(environment.own, (entry) => Object.hasOwn(fixed, entry.key));
  const own = Arr.filter(environment.own, (entry) => !Object.hasOwn(fixed, entry.key));
  const recipe = {
    slug: slugOf(unit.name),
    name: unit.name,
    ...(icon === undefined ? {} : { icon }),
    kind: unit.kind,
    runtime: runtimeOf(process, before ?? undefined),
    limits: unit.limits,
    ...(ports.length === 0 ? {} : { ports: portsOf(ports) }),
    ...(volumes.length === 0 ? {} : { volumes }),
    ...(process.tmpfs.length === 0 ? {} : { tmpfs: process.tmpfs }),
    ...(own.length === 0 ? {} : { variables: variablesOf(own) }),
    ...(process.readiness.type === "running" ? {} : { readiness: process.readiness }),
  };
  const held: Held = {
    unit,
    process,
    environment,
    hidden,
    ports,
    mounts,
    domains: domains.count,
    files: files.count,
  };
  const yaml = Yaml.stringify(recipe);
  const draft: Catalog.RecipeDraft = {
    yaml,
    leftOut: leftOutOf(held),
    copied: copiedOf(process, own, fixed),
    problems: Parser.problemsOf(yaml),
  };
  return draft;
});
