/**
 * Build an editable recipe from the server configuration without decrypting secrets.
 * List omitted settings in `leftOut`. Plain values can contain credentials too, so `copied`
 * names the fields to review before sharing the YAML.
 */
import { Access, type Catalog, type Ids, VariableValues } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Yaml from "yaml";

import type { Viewer } from "#access/Authorizer.ts";
import * as Environment from "#catalog/Environment.ts";
import { fetchUnit, selectPorts } from "#catalog/UnitRows.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid } from "#store/StoreErrors.ts";
import { recordedProcess } from "#units/UnitSpecs.ts";

import { recipeAt } from "./RecipeRevisions.ts";
import { checked } from "./Recipes.ts";

const GiB = 1024 * 1024 * 1024;

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63)
    .replace(/-+$/u, "") || "server";

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

const refused = (detail: string) => Invalid.make({ code: "invalid_unit", detail });

const domainsOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT count(*) AS count FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
      WHERE p.unit_id = ${unit}
    `.pipe(Rows.count),
  );

const filesOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT (SELECT count(*) FROM managed_file WHERE unit_id = ${unit})
        + (SELECT count(*) FROM key_patch WHERE unit_id = ${unit}) AS count
    `.pipe(Rows.count),
  );

const portOf = ({ containerPort, protocol, http, hostPort }: Catalog.UnitPort) => ({
  name: `port-${containerPort}${protocol === "udp" ? "-udp" : ""}`,
  containerPort,
  protocol,
  exposure: http ? "http" : hostPort === null ? "private" : "public",
});

const volumesOf = Effect.fn("RecipeDrafts.volumesOf")(function* (
  mounts: ReadonlyArray<Catalog.UnitMount>,
) {
  const volumes = new Map<string, { target: string; sizeGiB: number }>();
  for (const { volumeId, volumeName, target } of mounts) {
    const { capBytes } = yield* fetchVolume(volumeId);
    let name = slugOf(volumeName);
    while (volumes.has(name)) name = `${name.slice(0, 60)}-${volumes.size + 1}`;
    volumes.set(name, {
      target,
      sizeGiB: Math.min(4096, Math.max(1, Math.ceil(capBytes / GiB))),
    });
  }
  return Array.from(volumes, ([name, volume]) => ({ name, ...volume }));
});

/** The server's own variables: plain values as defaults, secrets as values each server sets. */
const variablesOf = (own: ReadonlyArray<Environment.Entry>) =>
  Object.fromEntries(
    Arr.map(own, ({ key, value }) => [
      key,
      value.kind === "secret"
        ? { secret: true, required: true }
        : { default: VariableValues.escape(value.value) },
    ]),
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

/** The lines whose condition holds. */
const linesOf = (lines: ReadonlyArray<readonly [boolean, string]>) =>
  Arr.flatMap(lines, ([holds, line]) => (holds ? [line] : []));

/** YAML leaves out what is undefined, which reads better than an empty list. */
const unlessEmpty = <A>(list: ReadonlyArray<A>) => (list.length === 0 ? undefined : list);

/** The icon of the recipe the server runs, if that recipe names one and still parses. */
const iconOf = (revision: Ids.RecipeRevisionId | null) =>
  revision === null
    ? Effect.undefined
    : Effect.map(
        Effect.option(recipeAt(revision)),
        (recipe) => Option.getOrUndefined(recipe)?.icon,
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
  const process = unit.config?.process ?? null;
  if (process === null) {
    return yield* refused("The server has no process to draft a recipe from yet.");
  }
  if (process.buildId !== null) {
    return yield* refused(
      "The server runs an image built on this node, which no other node has: push it to a registry and point the server at it first.",
    );
  }
  const { before, from } = yield* recordedProcess(unitId);
  const environment = yield* Environment.read(unitId);
  const ports = yield* selectPorts([unitId]);
  const domains = yield* domainsOf(unitId);
  const files = yield* filesOf(unitId);
  const { entrypoint, readiness, workingDir, stopGraceSeconds, tmpfs, capAdd } = process;
  // An empty command means the image's own, which a recipe says by leaving `cmd` out.
  const cmd = process.cmd?.length === 0 ? null : process.cmd;
  const mounts = unit.config?.mounts ?? [];
  const writable = Arr.filter(mounts, (mount) => !mount.readOnly);
  const shared = Arr.filter(mounts, (mount) => mount.readOnly);
  const fixed = before?.env ?? {};
  const hidden = Arr.filter(environment.own, ({ key }) => Object.hasOwn(fixed, key));
  const own = Arr.filter(environment.own, ({ key }) => !Object.hasOwn(fixed, key));
  const secrets = Arr.filter(own, ({ value }) => value.kind === "secret");
  const plain = Arr.filter(own, ({ value }) => value.kind !== "secret");
  const icon = yield* iconOf(from);
  const volumes = yield* volumesOf(writable);
  const yaml = Yaml.stringify({
    slug: slugOf(unit.name),
    name: unit.name,
    icon,
    kind: unit.kind,
    runtime: {
      image: process.image,
      user: process.user ?? process.runsAs,
      entrypoint: entrypoint ?? undefined,
      cmd: cmd ?? undefined,
      workingDir: workingDir === null ? undefined : normalized(workingDir),
      console: process.console || undefined,
      stopGraceSeconds: stopGraceSeconds ?? undefined,
      stopSignal: before?.stopSignal,
      ipv4Only: before?.ipv4Only,
      env: before?.env,
    },
    limits: unit.limits,
    ports: unlessEmpty(Arr.map(ports, portOf)),
    volumes: unlessEmpty(volumes),
    tmpfs: unlessEmpty(tmpfs),
    variables: own.length === 0 ? undefined : variablesOf(own),
    readiness: readiness.type === "running" ? undefined : readiness,
  });
  const leftOut = [
    ...Arr.map(
      secrets,
      ({ key }) => `The value of the secret ${key}: each server made from the recipe sets its own.`,
    ),
    ...Arr.map(
      hidden,
      ({ key }) => `The variable ${key}: its recipe's fixed value of that name runs in its place.`,
    ),
    ...linesOf([
      [
        environment.project.length > 0,
        `${plural(environment.project.length, "variable")} of the project.`,
      ],
    ]),
    ...Arr.flatMap(ports, ({ hostPort, containerPort, protocol }) =>
      hostPort === null
        ? []
        : [`Host port ${hostPort} of ${containerPort}/${protocol}: each server publishes its own.`],
    ),
    ...linesOf([
      [domains > 0, `${plural(domains, "domain")}.`],
      [writable.length > 0, "The volumes' contents: export a backup of each to move them."],
    ]),
    ...Arr.map(
      shared,
      ({ target }) => `The read-only mount at ${target}, another server's volume.`,
    ),
    ...linesOf([
      [files > 0, `${plural(files, "managed file")}.`],
      [unit.startsAfter.length > 0, "The servers it starts after."],
      [
        capAdd.length > 0,
        `Added capabilities (${Arr.join(capAdd, ", ")}): recipes cannot add them.`,
      ],
      [process.shmSizeBytes !== null, "The size of /dev/shm."],
      [
        unit.recipeId !== null,
        "Its recipe's install steps and console commands: start from that recipe instead.",
      ],
    ]),
  ];
  // Named only, never shown: each could hold something private.
  const copied = [
    ...Arr.map(plain, ({ key }) => `The value of ${key}, as its default.`),
    ...Arr.map(Object.keys(fixed), (key) => `The fixed value of ${key}.`),
    ...linesOf([
      [cmd !== null, "The command."],
      [entrypoint !== null, "The entrypoint."],
      [readiness.type === "http", "The readiness check's path."],
      [readiness.type === "console", "The readiness check's line."],
    ]),
  ];
  const draft: Catalog.RecipeDraft = { yaml, leftOut, copied, ...checked(yaml) };
  return draft;
});
