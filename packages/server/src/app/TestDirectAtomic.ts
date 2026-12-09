/**
 * Random sequences of direct changes from two callers, some made to fail, against the fake node
 * and a model of what each command asks for. The model decides from the command alone whether a
 * change is refused, fails before it is saved, or is saved: one that fails before it is saved
 * leaves the server exactly as the model had it, its files and saved configuration both; one that
 * is saved (even when Docker then refuses its live limits) removes what it stopped managing, and
 * only that. "Restart needed" says exactly whether a restart makes another container, the sizes of
 * `/tmp` and `/dev/shm` aside, which follow the memory limit and are noted instead: checked at every
 * restart, and for every server before each run ends. An answered request did what it asked.
 */
import { Access, Catalog, type Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as FastCheck from "fast-check";

import type * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { as, inviteBob, type Sent, signIn } from "#api/TestHttp.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { booted, decodeAccepted, IMAGE, type Node, setUp, unitOf, volumeIn } from "./TestNode.ts";

/**
 * `ALLOCO_DIRECT_SEED` and `ALLOCO_DIRECT_RUNS` widen a run by hand (with vitest's `--testTimeout`);
 * the suite keeps it small. `ALLOCO_DIRECT_ONLY` (`3,17`) plays only those runs of the sample.
 */
const widened = Config.all({
  seed: Config.Int("ALLOCO_DIRECT_SEED").pipe(Config.withDefault(20_261_204)),
  runs: Config.Int("ALLOCO_DIRECT_RUNS").pipe(Config.withDefault(16)),
  only: Config.String("ALLOCO_DIRECT_ONLY").pipe(Config.withDefault("")),
});

const MISSING = "ghcr.io/acme/missing:1";
const KEPT = `
slug: kept
name: Kept
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["serve"]
  workingDir: /data
volumes:
  - name: world
    target: /data
managedFiles:
  - target: /data/eula.txt
    content: "eula=true"
install:
  - name: Download
    shell: { script: "echo installing" }
`;
const GAME_FILE = { path: "eula.txt", content: "eula=true" };
const NEW_FILE = { path: "new.conf", content: "from the broken revision" };
const APP_FILE = { path: "app.conf", content: "a=1" };
/**
 * Revisions 0 and 2 (the same runtime) manage `eula.txt`; 1 manages nothing; 3 names an image no
 * registry has, and would manage `new.conf` instead: no move to it is ever saved.
 */
const REVISIONS = [
  KEPT,
  KEPT.replace('managedFiles:\n  - target: /data/eula.txt\n    content: "eula=true"\n', ""),
  KEPT.replace("echo installing", "echo installing more"),
  KEPT.replace(IMAGE, MISSING)
    .replace(`/data/${GAME_FILE.path}`, `/data/${NEW_FILE.path}`)
    .replace(GAME_FILE.content, NEW_FILE.content),
];
const BROKEN = 3;
const VOLUMES = 3;
/** Every volume holds files of its own where servers may manage one. */
const PATHS = [GAME_FILE.path, NEW_FILE.path, APP_FILE.path, "keep.dat"];
const RESOURCE_FIELDS = ["CpuPeriod", "CpuQuota", "Memory", "MemorySwap", "PidsLimit", "NanoCpus"];
const VARIABLES = ["MODE", "REGION"];
const PORTS = [8080, 8081, 8082];
/** Host ports the organisation may publish, one new per published port. */
const HOST_PORTS = { from: 41_000, to: 41_999 };
const process = (image: string) => ({ image, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] });

type Fault = "none" | "pin" | "limits";
type Command =
  | { readonly tag: "create"; readonly game: boolean; readonly volume: number }
  | {
      readonly tag: "edit";
      readonly who: number;
      readonly target: number;
      /** 0 keeps the mount, 1 moves it to `volume`, 2 drops it (an app's only). */
      readonly mounts: number;
      readonly volume: number;
      /** A game's recipe revision, a working one: only `pin` asks for the broken one. */
      readonly recipe: number;
      readonly limits: boolean;
      readonly name: boolean;
      readonly fault: Fault;
      /** Restarts the server right after: what restart needed said of the change alone. */
      readonly restartAfter: boolean;
    }
  | { readonly tag: "unfile"; readonly target: number }
  | { readonly tag: "restart"; readonly target: number }
  | { readonly tag: "race"; readonly target: number }
  | { readonly tag: "delete"; readonly target: number }
  | {
      readonly tag: "variable";
      readonly target: number;
      /** The project's own, which a server's variable of the same key overrides. */
      readonly project: boolean;
      readonly key: number;
      readonly value: number;
      readonly restartAfter: boolean;
    }
  | {
      readonly tag: "port";
      readonly target: number;
      readonly port: number;
      readonly published: boolean;
      readonly restartAfter: boolean;
    };

const index = FastCheck.nat({ max: 99 });
const COMMAND: FastCheck.Arbitrary<Command> = FastCheck.oneof(
  FastCheck.record({
    tag: FastCheck.constant("create" as const),
    game: FastCheck.boolean(),
    volume: index,
  }),
  {
    weight: 5,
    arbitrary: FastCheck.record({
      tag: FastCheck.constant("edit" as const),
      who: FastCheck.nat({ max: 1 }),
      target: index,
      mounts: FastCheck.nat({ max: 2 }),
      volume: index,
      recipe: FastCheck.nat({ max: BROKEN - 1 }),
      limits: FastCheck.boolean(),
      name: FastCheck.boolean(),
      fault: FastCheck.constantFrom<Fault>("none", "none", "pin", "limits"),
      restartAfter: FastCheck.boolean(),
    }),
  },
  FastCheck.record({ tag: FastCheck.constant("unfile" as const), target: index }),
  {
    weight: 2,
    arbitrary: FastCheck.record({ tag: FastCheck.constant("restart" as const), target: index }),
  },
  FastCheck.record({ tag: FastCheck.constant("race" as const), target: index }),
  FastCheck.record({ tag: FastCheck.constant("delete" as const), target: index }),
  {
    weight: 2,
    arbitrary: FastCheck.record({
      tag: FastCheck.constant("variable" as const),
      target: index,
      project: FastCheck.boolean(),
      key: FastCheck.nat({ max: VARIABLES.length - 1 }),
      value: FastCheck.nat({ max: 2 }),
      restartAfter: FastCheck.boolean(),
    }),
  },
  FastCheck.record({
    tag: FastCheck.constant("port" as const),
    target: index,
    port: FastCheck.nat({ max: PORTS.length - 1 }),
    published: FastCheck.boolean(),
    restartAfter: FastCheck.boolean(),
  }),
);
/** A run opens with a game and an app, so its other commands have something to change. */
const COMMANDS = FastCheck.array(COMMAND, { minLength: 3, maxLength: 9 }).map(
  (rest): ReadonlyArray<Command> => [
    { tag: "create", game: true, volume: 0 },
    { tag: "create", game: false, volume: 1 },
    ...rest,
  ],
);

type Of<Tag extends Command["tag"]> = Extract<Command, { readonly tag: Tag }>;

/** A server as the commands it was sent left it: what it saved, and what it runs. */
interface Server {
  readonly id: Ids.UnitId;
  readonly game: boolean;
  name: string;
  limits: Catalog.UnitLimits;
  volume: number | null;
  /** A game's saved recipe revision, as an index of `REVISIONS`. */
  revision: number;
  /** The `/data/app.conf` an app manages. */
  file: Runtime.ManagedFile | null;
  readonly ports: Set<number>;
  /** The container it last started with. */
  started: { readonly container: unknown } | null;
}

/** What an edit leaves when it is saved: the server as the model has it after. */
type Saved = Pick<Server, "name" | "limits" | "volume" | "revision">;

const keyOf = (volume: number, path: string) => `${volume}|${path}`;

/** The places `server` manages a file at, as `volume|path`. */
const placesOf = (server: Pick<Server, "game" | "volume" | "revision" | "file">) => {
  if (server.volume === null) return [];
  if (server.game) {
    if (server.revision === 1) return [];
    return [keyOf(server.volume, server.revision === BROKEN ? NEW_FILE.path : GAME_FILE.path)];
  }
  return server.file === null ? [] : [keyOf(server.volume, APP_FILE.path)];
};

const fileAt = Effect.fn("fileAt")(function* (path: string) {
  const entry = yield* (yield* FakeHostControl).entry(path);
  return entry?.type === "file" ? new TextDecoder().decode(entry.content) : null;
});

/**
 * A recipe run cannot quiesce a container that still mounts its volume after its server's saved
 * mounts moved away (it was not restarted): it waits on a person, who abandons it. Reported to
 * the lifecycle slice; any other wait fails the run.
 */
const UNQUIESCED = /is in use by container .* which this operation may not stop/u;

/** How the operation an answer started ended: `none` when it started none, `refused` for a 4xx. */
const outcomeOf = Effect.fn("outcomeOf")(function* (
  sent: Sent,
  label: string,
  admin: PrincipalLoader.Principal,
) {
  assert.isBelow(sent.status, 500, `${label}: ${Formatter.format(sent.json)}`);
  if (sent.status >= 400) return "refused";
  const operationId =
    sent.status === 202
      ? (yield* decodeAccepted(sent.json)).operationId
      : (yield* as(Catalog.UnitChange)(sent.json)).operationId;
  if (operationId === null) return "none";
  const operationRunner = yield* OperationRunner;
  const ended = yield* operationRunner.awaitOperation(operationId);
  if (ended.state !== "needs_attention" || !UNQUIESCED.test(ended.error ?? "")) return ended.state;
  yield* operationRunner.recover(admin, operationId, "abandon").pipe(Effect.orDie);
  const abandoned = yield* operationRunner.awaitOperation(operationId);
  assert.notStrictEqual(abandoned.state, "needs_attention");
  return "abandoned";
});

/** The sample's runs split into rows of consecutive runs, each row on a node of its own. */
const ROWS = 8;

/** Every `of`th row from row `index + 1`: a property test file runs one such shard. */
export const suite = (shard: { readonly index: number; readonly of: number }) =>
  layer(TestStore.platform, { buildPerTest: true })("direct changes, at random", (it) => {
    it.effect.each(Arr.filter(Arr.range(1, ROWS), (row) => (row - 1) % shard.of === shard.index))(
      "save whole or not at all, leave what they dropped, and say when to restart (part %i)",
      (row) =>
        booted(
          Effect.gen(function* () {
            const { seed, runs, only } = yield* widened;
            const node = yield* setUp();
            yield* TestAccess.setBudget(node.admin, node.org, Access.UNLIMITED_BUDGET);
            yield* inviteBob(
              node.send,
              node.cookie,
              Access.orgScope(node.org),
              Access.OWNER_ROLE_ID,
            );
            const bob: Node = { ...node, cookie: yield* signIn(node.send, "bob") };
            const callers = [node, bob];
            const control = yield* FakeEngine.FakeEngineControl;
            const host = yield* FakeHostControl;
            const readDb = yield* ReadDb;
            const send = (
              caller: Node,
              path: string,
              method: "GET" | "POST" | "PATCH" | "DELETE",
              json?: unknown,
            ) =>
              caller.send(path, {
                method,
                cookie: caller.cookie,
                ...(json === undefined ? {} : { json }),
              });
            const ranged = yield* send(node, `/v1/orgs/${node.org}/port-ranges`, "POST", {
              fromPort: HOST_PORTS.from,
              toPort: HOST_PORTS.to,
            });
            assert.strictEqual(ranged.status, 201, Formatter.format(ranged.json));
            const recipe = yield* send(node, "/v1/recipes", "POST", {
              slug: "kept",
              name: "Kept",
              yaml: KEPT,
            }).pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
            const revisions: Array<Ids.RecipeRevisionId> = [recipe.latestRevision.id];
            let read = recipe.revision;
            for (const yaml of REVISIONS.slice(1)) {
              const sent = yield* send(node, `/v1/recipes/${recipe.id}`, "PATCH", {
                yaml,
                revision: read,
              });
              const next = yield* as(Catalog.Recipe)(sent.json);
              revisions.push(next.latestRevision.id);
              read = next.revision;
            }
            // One project for every run: each takes back its servers and volumes, so its network and
            // addresses serve the next, however many runs there are.
            const project = yield* send(node, `/v1/orgs/${node.org}/projects`, "POST", {
              name: "direct",
            }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
            let names = 0;
            let hostPorts = 0;
            const named = (prefix: string) => `${prefix}-${(names += 1)}`;

            /** Sets `key` in `scope` to `value`, at the revision it holds now. */
            const variable = Effect.fn("variable")(function* (
              scope: string,
              key: string,
              value: string,
            ) {
              const listed = yield* send(node, `/v1/${scope}/variables`, "GET");
              const current = yield* as(Catalog.VariableList)(listed.json);
              const found = Arr.findFirst(current.variables, (one) => one.key === key);
              const revision = found._tag === "Some" ? found.value.revision : null;
              const sent = yield* send(node, `/v1/${scope}/variables`, "POST", {
                edits: [{ op: "set", key, kind: "value", value, revision }],
              });
              assert.strictEqual(sent.status, 200, Formatter.format(sent.json));
            });

            const play = Effect.fn("play")(function* (
              commands: ReadonlyArray<Command>,
              run: number,
            ) {
              const volumes: Array<{ readonly id: Ids.VolumeId; readonly directory: string }> = [];
              for (let at = 0; at < VOLUMES; at += 1) {
                const volume = yield* volumeIn(node, project.id, `run-${run}-${at}`);
                const record = yield* readDb.read(VolumeRows.fetchVolume(volume.id));
                const directory = record.allocation?.directory ?? "";
                for (const path of PATHS) {
                  const owner = { uid: hostUid(1000), gid: hostGid(1000) };
                  const content = new TextEncoder().encode(`own ${at}`);
                  yield* host.addFile(`${directory}/${path}`, content, owner);
                }
                volumes.push({ id: volume.id, directory });
              }
              const servers: Array<Server> = [];
              /** The places a server created this step claimed, whatever became of it. */
              const claimed = new Set<string>();
              const pick = <A>(items: ReadonlyArray<A>, at: number) =>
                items.length === 0 ? undefined : items[at % items.length];
              const pathOf = (key: string) => {
                const [at = "", path = ""] = key.split("|");
                return `${volumes[Number(at)]?.directory}/${path}`;
              };
              const managed = (except?: Server) =>
                new Set(
                  Arr.flatMap(
                    Arr.filter(servers, (one) => one !== except),
                    placesOf,
                  ),
                );
              const contentOf = (key: string) => fileAt(pathOf(key));
              const contentsOf = (keys: ReadonlyArray<string>) =>
                Effect.forEach(keys, contentOf, { concurrency: 1 });
              const KEYS = Arr.flatMap(Arr.range(0, VOLUMES - 1), (at) =>
                Arr.map(PATHS, (path) => keyOf(at, path)),
              );
              const files = () =>
                Effect.map(contentsOf(KEYS), (found) => new Map(Arr.zip(KEYS, found)));
              const expectAt = Effect.fn("expectAt")(function* (
                key: string,
                expected: string | null,
                message: string,
              ) {
                const found = yield* contentOf(key);
                assert.strictEqual(found, expected, message);
              });
              const containerOf = Effect.fn("containerOf")(function* (server: Server) {
                const [row] =
                  yield* TestAccess.select`SELECT applied_container_id FROM unit WHERE id = ${server.id}`;
                return row?.[0] ?? null;
              });
              /**
               * What `server`'s container was made of, but its limits and what is sized from them; those
               * sizes; and the limits it runs.
               */
              const madeOf = Effect.fn("madeOf")(function* (server: Server) {
                const id = yield* containerOf(server);
                const created = yield* control.created;
                const made = Arr.findFirst(created, (one) => one.id === id);
                if (made._tag === "None") return null;
                const { Labels: _labels, HostConfig, ...rest } = made.value.body;
                const shape = Object.fromEntries(
                  Object.entries(HostConfig).filter(
                    ([field]) =>
                      !RESOURCE_FIELDS.includes(field) && field !== "Tmpfs" && field !== "ShmSize",
                  ),
                );
                const binds = Arr.filter(HostConfig.Mounts, (mount) => mount.Type === "bind");
                const sources = yield* Effect.forEach(binds, (mount) => fileAt(mount.Source), {
                  concurrency: 1,
                });
                const inVolumes = yield* contentsOf(placesOf(server));
                const resources = yield* control.resourcesOf(made.value.id);
                return {
                  container: id,
                  made: canonicalJson({ rest, shape, sources, inVolumes }),
                  tmp: canonicalJson([HostConfig.Tmpfs, HostConfig.ShmSize ?? null]),
                  runs: canonicalJson(resources),
                };
              });
              /** Every place's content as the step under way found it. */
              let found: ReadonlyMap<string, string | null> = new Map();
              /** Once `server` started: what it manages is in its volume, and which container runs. */
              const remember = Effect.fn("remember")(function* (server: Server, label: string) {
                yield* TestLifecycle.started(server.id);
                const expected = server.game ? GAME_FILE.content : APP_FILE.content;
                for (const key of placesOf(server)) {
                  yield* expectAt(key, expected, `${label}: ${key} not written`);
                }
                const container = yield* containerOf(server);
                server.started = container === null ? null : { container };
              });
              /**
               * `keys`, which a server stopped managing, hold what they held before the step, unless
               * another manages one now: alloco stops writing a plain file, and never removes it.
               */
              const leftAlone = Effect.fn("leftAlone")(function* (
                label: string,
                keys: ReadonlyArray<string>,
              ) {
                const now = managed();
                for (const key of keys) {
                  if (now.has(key)) continue;
                  yield* expectAt(key, found.get(key) ?? null, `${label}: ${key} touched`);
                }
              });
              /** The server reads as the model has it: name, limits, mounts and recipe revision. */
              const expectSaved = Effect.fn("expectSaved")(function* (
                server: Server,
                label: string,
              ) {
                const unit = yield* unitOf(node, server.id);
                assert.strictEqual(unit.name, server.name, `${label}: name`);
                assert.deepStrictEqual(unit.limits, server.limits, `${label}: limits`);
                const volume = server.volume === null ? undefined : volumes[server.volume];
                const mounted = Arr.map(unit.config?.mounts ?? [], (mount) => mount.volumeId);
                assert.deepStrictEqual(mounted, volume === undefined ? [] : [volume.id], label);
                if (server.game) {
                  const pinned = unit.config?.pinnedRecipeRevisionId;
                  assert.strictEqual(pinned, revisions[server.revision], `${label}: revision`);
                }
              });

              const created = Effect.fn("created")(function* (
                command: Of<"create">,
                label: string,
              ) {
                const at = command.volume % VOLUMES;
                const mounts = [{ volumeId: volumes[at]?.id, target: "/data" }];
                const place = keyOf(at, command.game ? GAME_FILE.path : APP_FILE.path);
                // A place is one server's: a second claim is refused.
                const clash = managed().has(place);
                const name = named(command.game ? "game" : "app");
                const sent = yield* send(
                  node,
                  `/v1/projects/${project.id}/units`,
                  "POST",
                  command.game
                    ? { name, kind: "game", recipeRevisionId: revisions[0], mounts, start: true }
                    : {
                        name,
                        kind: "app",
                        limits: { cpuMillis: 500, memoryMiB: 128, pidsLimit: 256 },
                        process: process(IMAGE),
                        mounts,
                        // Its own, which a project variable of the same key cannot reach.
                        variables: [{ key: VARIABLES[0], kind: "value", value: "own" }],
                        start: false,
                      },
                );
                if (command.game && clash) {
                  assert.strictEqual(sent.status, 409, `${label}: ${Formatter.format(sent.json)}`);
                  return "refused";
                }
                assert.isBelow(sent.status, 400, `${label}: ${Formatter.format(sent.json)}`);
                const outcome = yield* outcomeOf(sent, label, node.admin);
                const change = yield* as(Catalog.UnitChange)(sent.json);
                const made: Server = {
                  id: change.unit.id,
                  game: command.game,
                  name,
                  limits: change.unit.limits,
                  volume: at,
                  revision: 0,
                  file: null,
                  ports: new Set(),
                  started: null,
                };
                claimed.add(place);
                if (outcome === "abandoned") {
                  // Its setup never completed: its delete takes what it made.
                  const gone = yield* send(node, `/v1/units/${made.id}`, "DELETE");
                  const deleted = yield* outcomeOf(gone, label, node.admin);
                  assert.strictEqual(deleted, "done", label);
                  yield* leftAlone(label, [place]);
                  return outcome;
                }
                assert.include(["done", "none"], outcome, label);
                servers.push(made);
                if (!command.game) {
                  const file = yield* send(node, `/v1/units/${made.id}/managed-files`, "POST", {
                    target: `/data/${APP_FILE.path}`,
                    content: APP_FILE.content,
                  });
                  assert.strictEqual(file.status, clash ? 409 : 201, Formatter.format(file.json));
                  if (!clash) made.file = yield* as(Runtime.ManagedFile)(file.json);
                  const start = yield* send(node, `/v1/units/${made.id}/actions/start`, "POST");
                  assert.strictEqual(
                    start.status,
                    200,
                    `${label}: ${Formatter.format(start.json)}`,
                  );
                }
                yield* remember(made, label);
                return outcome;
              });

              /** The mount an edit asks for: `undefined` to keep it, else the volume it moves to. */
              const mountOf = (server: Server, command: Of<"edit">) => {
                const mounts = server.game && command.mounts === 2 ? 0 : command.mounts;
                if (mounts === 0) return undefined;
                return mounts === 1 ? command.volume % VOLUMES : null;
              };

              /** The limits an edit asks for, if any: memory sizes `/tmp` too, never changed live. */
              const limitsOf = (command: Of<"edit">, limits: Catalog.UnitLimits) =>
                command.limits || command.fault === "limits"
                  ? {
                      ...limits,
                      cpuMillis: limits.cpuMillis === 500 ? 750 : 500,
                      memoryMiB: command.volume % 3 === 0 ? 512 : limits.memoryMiB,
                    }
                  : undefined;

              /** What an edit asks of `server`, and the server it leaves if it is saved. */
              const editOf = (server: Server, command: Of<"edit">, unit: Catalog.Unit) => {
                const next: Saved = { ...server };
                const json: Record<string, unknown> = { revision: unit.revision };
                const mount = mountOf(server, command);
                if (mount !== undefined) {
                  next.volume = mount;
                  const volume = mount === null ? undefined : volumes[mount];
                  json["mounts"] =
                    volume === undefined ? [] : [{ volumeId: volume.id, target: "/data" }];
                }
                const pin = command.fault === "pin";
                next.revision = server.game ? (pin ? BROKEN : command.recipe) : server.revision;
                if (server.game) json["recipeRevisionId"] = revisions[next.revision];
                else json["process"] = process(pin ? MISSING : IMAGE);
                const limits = limitsOf(command, unit.limits);
                if (limits !== undefined) {
                  next.limits = limits;
                  json["limits"] = limits;
                }
                if (command.name) {
                  next.name = named("renamed");
                  json["name"] = next.name;
                }
                return { json, next };
              };

              const edited = Effect.fn("edited")(function* (command: Of<"edit">, label: string) {
                const server = pick(servers, command.target);
                if (server === undefined) return "skipped";
                const unit = yield* unitOf(node, server.id);
                const { json, next } = editOf(server, command, unit);
                const after = placesOf({ ...server, ...next });
                // Decided from the command alone: a place another server manages refuses it, an
                // image that cannot be pinned fails it before anything is saved, and limits Docker
                // refuses fail it after it is saved (every server runs, so Docker is asked for them).
                const clash = Arr.some(after, (key) => managed(server).has(key));
                const fault = clash ? "none" : command.fault;
                if (fault === "limits") yield* control.failNext("update container");
                const caller = callers[command.who] ?? node;
                const sent = yield* send(caller, `/v1/units/${server.id}`, "PATCH", json);
                const outcome = yield* outcomeOf(sent, label, node.admin);
                // The refusal read as a lost engine: it answers again.
                if (fault !== "none") yield* TestLifecycle.engineUp(false);
                assert.strictEqual(sent.status, clash ? 409 : 200, Formatter.format(sent.json));
                if (clash) assert.strictEqual(outcome, "refused", label);
                else if (fault === "none") assert.include(["done", "none"], outcome, label);
                else assert.strictEqual(outcome, "failed", label);
                if (!clash && fault !== "pin") {
                  const dropped = Arr.filter(placesOf(server), (key) => !after.includes(key));
                  Object.assign(server, next);
                  yield* leftAlone(label, dropped);
                }
                // Saved as asked, or exactly as it was.
                yield* expectSaved(server, label);
                // Saved, even though its operation failed applying the limits afterwards.
                return fault === "limits" ? "saved" : outcome;
              });

              const unfiled = Effect.fn("unfiled")(function* (
                command: Of<"unfile">,
                label: string,
              ) {
                const server = pick(
                  Arr.filter(servers, (one) => one.file !== null),
                  command.target,
                );
                if (server?.file === null || server === undefined) return "skipped";
                const { id, revision } = server.file;
                const path = `/v1/units/${server.id}/managed-files/${id}?revision=${revision}`;
                const sent = yield* send(node, path, "DELETE");
                assert.isBelow(sent.status, 300, `${label}: ${Formatter.format(sent.json)}`);
                const dropped = placesOf(server);
                server.file = null;
                yield* leftAlone(label, dropped);
                return "done";
              });

              /** Restarts `server`: "restart needed" said exactly whether it made another container. */
              const restart = Effect.fn("restart")(function* (server: Server, label: string) {
                if (server.started === null) return "skipped";
                const read = yield* unitOf(node, server.id);
                const said = read.config?.pendingRestart;
                const noted = (read.config?.restartNotes.length ?? 0) > 0;
                // What runs now, files in its volumes as they lie now: a managed file dropped since its
                // start stays as it lies, and a restart writes nothing back.
                const was = yield* madeOf(server);
                const sent = yield* send(node, `/v1/units/${server.id}/actions/restart`, "POST");
                assert.strictEqual(sent.status, 200, `${label}: ${Formatter.format(sent.json)}`);
                yield* remember(server, label);
                const now = yield* madeOf(server);
                const limits = was?.runs !== now?.runs;
                const differs = was?.made !== now?.made || limits;
                assert.strictEqual(said, differs, `${label}: restart needed said ${String(said)}`);
                // Limits still to apply already ask for the restart that resizes them.
                const stale = !limits && was?.tmp !== now?.tmp;
                assert.strictEqual(
                  noted,
                  stale,
                  `${label}: a stale /tmp was noted: ${String(noted)}`,
                );
                const after = yield* unitOf(node, server.id);
                assert.isFalse(after.config?.pendingRestart, label);
                return "done";
              });

              const restarted = (command: Of<"restart">, label: string) => {
                const server = pick(servers, command.target);
                return server === undefined ? Effect.succeed("skipped") : restart(server, label);
              };

              const raced = Effect.fn("raced")(function* (command: Of<"race">, label: string) {
                const server = pick(servers, command.target);
                if (server === undefined) return "skipped";
                const unit = yield* unitOf(node, server.id);
                // Two callers, two different requests that both start an operation.
                const asks = [
                  {
                    revision: unit.revision,
                    name: named("raced"),
                    limits: { ...unit.limits, cpuMillis: unit.limits.cpuMillis + 250 },
                  },
                  {
                    revision: unit.revision,
                    limits: { ...unit.limits, pidsLimit: unit.limits.pidsLimit + 1 },
                  },
                ];
                const answers = yield* Effect.forEach(
                  asks,
                  (json, at) => send(callers[at] ?? node, `/v1/units/${server.id}`, "PATCH", json),
                  { concurrency: 2 },
                );
                const operations: Array<Ids.OperationId> = [];
                for (const answer of answers) {
                  assert.include([200, 409], answer.status, Formatter.format(answer.json));
                  if (answer.status !== 200) continue;
                  const change = yield* as(Catalog.UnitChange)(answer.json);
                  if (change.operationId !== null) operations.push(change.operationId);
                  const outcome = yield* outcomeOf(answer, label, node.admin);
                  assert.include(["done", "none"], outcome, label);
                }
                // Each answered request started its own operation and saved what it asked.
                assert.strictEqual(Arr.dedupe(operations).length, operations.length, label);
                const after = yield* unitOf(node, server.id);
                if (answers[0]?.status === 200)
                  assert.strictEqual(after.name, asks[0]?.name, label);
                const kept = Arr.filter(
                  Arr.map(asks, (ask) => canonicalJson(ask.limits)),
                  (_, at) => answers[at]?.status === 200,
                );
                if (kept.length > 0) assert.include(kept, canonicalJson(after.limits), label);
                // Which one won is the race's to decide: the model takes what was saved.
                server.name = after.name;
                server.limits = after.limits;
                return "done";
              });

              const deleted = Effect.fn("deleted")(function* (
                command: Of<"delete">,
                label: string,
              ) {
                const server = pick(servers, command.target);
                if (server === undefined) return "skipped";
                const sent = yield* send(node, `/v1/units/${server.id}`, "DELETE");
                const outcome = yield* outcomeOf(sent, label, node.admin);
                assert.strictEqual(outcome, "done", label);
                servers.splice(servers.indexOf(server), 1);
                yield* leftAlone(label, placesOf(server));
                return outcome;
              });

              const varied = Effect.fn("varied")(function* (
                command: Of<"variable">,
                label: string,
              ) {
                const key = VARIABLES[command.key] ?? "MODE";
                const value = `v${command.value}`;
                if (command.project) {
                  yield* variable(`projects/${project.id}`, key, value);
                  return "done";
                }
                const server = pick(servers, command.target);
                if (server === undefined) return "skipped";
                yield* variable(`units/${server.id}`, key, value);
                yield* expectSaved(server, label);
                return "done";
              });

              const ported = Effect.fn("ported")(function* (command: Of<"port">, label: string) {
                const server = pick(servers, command.target);
                if (server === undefined) return "skipped";
                const containerPort = PORTS[command.port] ?? 8080;
                const taken = server.ports.has(containerPort);
                const hostPort = HOST_PORTS.from + (hostPorts % (HOST_PORTS.to - HOST_PORTS.from));
                if (command.published && !taken) hostPorts += 1;
                const sent = yield* send(node, `/v1/units/${server.id}/ports`, "POST", {
                  containerPort,
                  protocol: "tcp",
                  ...(command.published ? { hostPort } : {}),
                });
                assert.strictEqual(sent.status, taken ? 409 : 201, `${label}: ${sent.status}`);
                server.ports.add(containerPort);
                return taken ? "refused" : "done";
              });

              const step = (command: Command, label: string) => {
                switch (command.tag) {
                  case "create":
                    return created(command, label);
                  case "edit":
                    return edited(command, label);
                  case "unfile":
                    return unfiled(command, label);
                  case "restart":
                    return restarted(command, label);
                  case "race":
                    return raced(command, label);
                  case "delete":
                    return deleted(command, label);
                  case "variable":
                    return varied(command, label);
                  case "port":
                    return ported(command, label);
                }
              };

              /** No file changed but where a server manages one, before or after, or one it dropped. */
              const expectTouched = Effect.fn("expectTouched")(function* (
                before: ReadonlyMap<string, string | null>,
                allowed: ReadonlySet<string>,
                outcome: string,
                label: string,
              ) {
                const after = yield* files();
                for (const [key, was] of before) {
                  if (after.get(key) === was) continue;
                  const touched = allowed.has(key) || managed().has(key) || claimed.has(key);
                  assert.isTrue(touched, `${label}: ${key} changed`);
                  // A change that failed destroyed nothing.
                  assert.notInclude(["failed", "refused"], outcome, `${label}: ${key} changed`);
                }
              });

              const checked = Effect.fn("checked")(function* (next: Command, at: number) {
                const label = `run ${run} step ${at} ${canonicalJson(next)}`;
                const before = yield* files();
                found = before;
                claimed.clear();
                const allowed = managed();
                const containers = yield* Effect.forEach(servers, containerOf, { concurrency: 1 });
                const outcome = yield* step(next, label);
                yield* expectTouched(before, allowed, outcome, label);
                if (outcome === "failed" || outcome === "refused") {
                  const now = yield* Effect.forEach(
                    servers.slice(0, containers.length),
                    containerOf,
                    {
                      concurrency: 1,
                    },
                  );
                  assert.deepStrictEqual(now, containers, `${label}: a server moved`);
                }
                if ("restartAfter" in next && next.restartAfter) {
                  const server = pick(servers, next.target);
                  if (server !== undefined) yield* restart(server, `${label}, then restarted`);
                }
                // A recipe run restarts the other writers of its volume: they started again.
                for (const server of servers) {
                  const container = yield* containerOf(server);
                  if (server.started !== null && server.started.container !== container) {
                    yield* remember(server, label);
                  }
                }
                const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
                assert.deepStrictEqual(locks, [], `${label}: locks held once settled`);
              });

              for (const [at, command] of commands.entries()) yield* checked(command, at);
              // Every server restarted once: what restart needed said of each is checked.
              for (const server of servers) yield* restart(server, `run ${run} closing restart`);
              // Everything goes at the end: what the servers managed with them, then their volumes.
              for (let at = commands.length; servers.length > 0; at += 1) {
                yield* checked({ tag: "delete", target: 0 }, at);
              }
              const removals =
                yield* TestAccess.select`SELECT volume_id, rel_path FROM file_redaction`;
              const ours = Arr.filter(removals, ([volume]) =>
                Arr.some(volumes, (one) => one.id === volume),
              );
              assert.deepStrictEqual(ours, [], `run ${run}: removals left`);
              for (const volume of volumes) {
                const gone = yield* send(node, `/v1/volumes/${volume.id}`, "DELETE");
                assert.strictEqual(gone.status, 204, `run ${run}: ${Formatter.format(gone.json)}`);
              }
            });

            // Sampled, not shrunk: runs share one node, so a failed run's leftovers would mislead the
            // shrinker. A failure names its run, step and command, and the run's commands; the seed
            // replays it.
            const sampled = FastCheck.sample(COMMANDS, { seed, numRuns: runs });
            const chosen = Arr.map(only === "" ? [] : only.split(","), Number);
            const perRow = Math.ceil(runs / ROWS);
            for (const [at, commands] of sampled.entries()) {
              if (Math.floor(at / perRow) + 1 !== row) continue;
              if (chosen.length > 0 && !chosen.includes(at + 1)) continue;
              yield* play(commands, at + 1).pipe(
                Effect.catchCause((cause) =>
                  Effect.die(
                    new Error(`seed ${seed} run ${at + 1}: ${canonicalJson(commands)}`, {
                      cause: Cause.squash(cause),
                    }),
                  ),
                ),
              );
            }
          }),
        ),
    );
  });
