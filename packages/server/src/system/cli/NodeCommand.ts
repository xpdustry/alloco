import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as KnownSecrets from "@alloco/runtime/engine/KnownSecrets.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import { logsCommand } from "../DoctorNode.ts";
import * as NodeEngine from "../NodeEngine.ts";
import * as Recovery from "../Recovery.ts";
import { UPDATER_LABEL } from "../SelfUpdate.ts";
import { OfflineFailed } from "./Failure.ts";
import { container, dataDir, engineDir, socket, valued } from "./Flags.ts";
import type { Platform } from "./UpdateCommand.ts";

const STOP_SECONDS = 30;

const refuse = (detail: string) => Effect.fail(OfflineFailed.make({ detail }));

const find = Effect.fn("NodeCommand.find")(function* (name: string) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(name);
  return Option.isSome(found)
    ? found.value
    : yield* refuse(`No container is named ${name}. Run \`alloco node list\` to see alloco's own.`);
});

const start = Effect.fn("NodeCommand.start")(function* (name: string) {
  const containers = yield* SelfContainers;
  const { id, labels } = yield* find(name);
  if (labels[UPDATER_LABEL] !== undefined) {
    return yield* refuse(
      `${name} runs once per update. Run \`alloco update status\` for the command that resumes it.`,
    );
  }
  yield* containers.setRestartPolicy(id, "always");
  yield* containers.start(id);
  yield* Console.log(`${name} runs, and restarts after a crash or a reboot`);
});

const stop = Effect.fn("NodeCommand.stop")(function* (name: string) {
  const containers = yield* SelfContainers;
  const { id } = yield* find(name);
  yield* containers.stop(id, { timeoutSeconds: STOP_SECONDS });
  yield* Console.log(`${name} is stopped, and stays so until \`alloco node start ${name}\``);
});

const remove = Effect.fn("NodeCommand.remove")(function* (name: string) {
  const containers = yield* SelfContainers;
  const { id, running } = yield* find(name);
  if (running)
    return yield* refuse(`${name} runs. Stop it first with \`alloco node stop ${name}\`.`);
  yield* containers.remove(id);
  yield* Console.log(`${name} is removed`);
});

const rename = Effect.fn("NodeCommand.rename")(function* (name: string, to: string) {
  const containers = yield* SelfContainers;
  const { id } = yield* find(name);
  yield* containers.rename(id, to);
  yield* Console.log(`${name} is now ${to}`);
});

const list = Effect.gen(function* () {
  const containers = yield* SelfContainers;
  for (const { name, running, restarting, image, logPath } of yield* containers.list) {
    const state = restarting ? "restarting" : running ? "running" : "stopped";
    yield* Console.log(`${name}  ${state}  ${image}  ${logPath}`);
  }
});

const GATEWAY = "gateway";

/** The log of this node's gateway. Another installation's is in an engine directory of its own. */
const gatewayLog = Effect.fn("NodeCommand.gatewayLog")(function* (directory: string) {
  const containers = yield* SelfContainers;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* containers.gatewayLogs(directory);
  const own = yield* Effect.filter(paths, fs.exists, { concurrency: 1 });
  return own[0] ?? (yield* refuse(`No gateway of this node has written a log in ${directory}.`));
});

const logPathOf = Effect.fn("NodeCommand.logPathOf")(function* (name: string, directory: string) {
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(name);
  if (Option.isSome(found)) return found.value.logPath;
  return yield* name === GATEWAY
    ? gatewayLog(directory)
    : Effect.map(find(name), ({ logPath }) => logPath);
});

const logs = Effect.fn("NodeCommand.logs")(function* (
  name: string,
  directory: string,
  tail: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const logPath = yield* logPathOf(name, directory);
  const containers = yield* SelfContainers;
  const found = yield* containers.inspect(name);
  if (Option.isSome(found) && found.value.labels[UPDATER_LABEL] === undefined) {
    yield* Console.error(`Warnings and errors only. For everything: ${logsCommand}`);
  }
  const text = (yield* fs.exists(logPath)) ? yield* fs.readFileString(logPath) : "";
  if (text === "") return yield* Console.error(`${name} has not written any output yet.`);
  const lines = Str.split(Str.trimEnd(text), "\n");
  yield* Console.error(`last lines of ${logPath}`);
  for (const line of Arr.takeRight(lines, tail)) yield* Console.log(line);
});

const NETWORK_TOOLS = ["ip", "nft", "conntrack"] as const;

/** The node's image has them, but this runs on the host. */
const requireNetworkTools = Effect.suspend(() => {
  const missing = NETWORK_TOOLS.filter((tool) => Bun.which(tool) === null);
  return missing.length === 0
    ? Effect.void
    : refuse(`Install ${missing.join(", ")} on this host first. Removing networks needs them.`);
});

const clear = Effect.fn("NodeCommand.clear")(function* () {
  const engine = yield* Engine;
  const gone = { EngineNotFound: () => Effect.void } as const;
  const containers = yield* engine.listContainers();
  yield* Effect.forEach(
    containers,
    ({ id }) => engine.removeContainer(id, { force: true }).pipe(Effect.catchTags(gone)),
    { concurrency: 8, discard: true },
  );
  const networks = yield* engine.listNetworks({ [Label.installation]: engine.installation });
  yield* Effect.forEach(
    networks,
    ({ id }) => engine.removeNetwork(id).pipe(Effect.catchTags(gone)),
    { concurrency: 1, discard: true },
  );
  yield* Console.log(
    `removed ${containers.length} container(s) and ${networks.length} network(s). Volumes stay.`,
  );
});

export const nodeCommand = (platform: Platform) => {
  const onHost = <A, E, R>(socketPath: string, effect: Effect.Effect<A, E, R>) =>
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
    Effect.provide(effect, platform(socketPath));
  return Command.make("node").pipe(
    Command.withDescription(`Manage alloco's own containers on this host.`),
    Command.withSubcommands([
      Command.make("list", { socket }, (args) => onHost(args.socket, list)).pipe(
        Command.withDescription("List alloco's own containers"),
      ),
      Command.make("start", { container, socket }, (args) =>
        onHost(args.socket, start(args.container)),
      ).pipe(Command.withDescription("Start the node, and restart it after a crash or a reboot")),
      Command.make("stop", { container, socket }, (args) =>
        onHost(args.socket, stop(args.container)),
      ).pipe(Command.withDescription("Stop the node until it is started again")),
      Command.make("remove", { container, socket }, (args) =>
        onHost(args.socket, remove(args.container)),
      ).pipe(Command.withDescription("Remove a stopped container and its log")),
      Command.make("rename", { container, to: Argument.String("name"), socket }, (args) =>
        onHost(args.socket, rename(args.container, args.to)),
      ).pipe(Command.withDescription("Rename a container")),
      Command.make(
        "logs",
        {
          container,
          engineDir,
          tail: Flag.Int("tail").pipe(
            Flag.withDescription("Only the last N lines (default: 200)"),
            Flag.withMetavar("N"),
            Flag.withDefault(200),
          ),
          socket,
        },
        (args) => onHost(args.socket, logs(args.container, args.engineDir, args.tail)),
      ).pipe(
        Command.withDescription(
          `Print a container's output. The node prints warnings and errors there, and why it did not start. \`${logsCommand}\` has its whole log. \`${GATEWAY}\` is the container that serves the node's domains.`,
        ),
      ),
      Command.make(
        "clear",
        {
          dataDir,
          installation: valued("installation", "ID", "The installation that made them"),
          socket,
        },
        (args) =>
          Effect.scoped(Effect.andThen(Recovery.holdStore(args.dataDir), clear())).pipe(
            // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the installation is a flag.
            Effect.provide(
              NodeEngine.layer(args.installation, {
                socketPath: args.socket,
                onlyRemoves: true,
              }).pipe(Layer.provide(KnownSecrets.layerNone)),
            ),
            // First, as the engine itself runs these tools when it starts.
            (cleared) => Effect.andThen(requireNetworkTools, cleared),
            (effect) => onHost(args.socket, effect),
          ),
      ).pipe(
        Command.withDescription(
          "Remove every server, gateway and helper container of an installation, and its networks. Volumes stay. The node must be stopped.",
        ),
      ),
    ]),
  );
};
