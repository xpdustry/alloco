/** Nodes of releases that ran on Docker: their `launch.json` has Docker's `binds` and `networkMode`. */
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

const DockerLaunch = Schema.fromJsonString(
  Schema.Struct({
    binds: Schema.Array(Schema.String),
    networkMode: Schema.String,
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
);
const decode = Schema.decodeUnknownOption(DockerLaunch);

export const isDockerLaunch = (text: string) => Option.isSome(decode(text));

/** How far Docker's `userns-remap` shifted the owners of the node's files, unless it is 0. */
export const ownerShiftOf = (text: string) =>
  decode(text).pipe(
    Option.flatMap(({ env }) => Option.fromUndefinedOr(env?.["ALLOCO_USERNS_OFFSET"])),
    Option.filter((offset) => Number(offset) !== 0),
  );

const OBSOLETE = new Set([
  "ALLOCO_CGROUP_ROOT",
  "ALLOCO_DOCKER_SOCKET",
  "ALLOCO_GATEWAY_SOCKET_DIR",
  "ALLOCO_MANAGED_DIR",
  "ALLOCO_USERNS_OFFSET",
]);

/** The env of a Docker node's `launch.json`, without the names only Docker nodes read. */
export const envOf = (text: string) =>
  Option.map(decode(text), ({ env = {} }) => Record.filter(env, (_, name) => !OBSOLETE.has(name)));

export const REINSTALL =
  "This node runs on Docker. This release requires containerd. Reinstall with install.sh.";

export const IMAGES_NOT_KEPT =
  "The images that this node built from Git stayed in Docker. Servers that use one cannot start until you build it again and deploy the new build.";

/** For where Docker cannot be asked which containers are this node's. */
export const REMOVE =
  "First stop every server in the panel, so that games save. Then stop and remove this node's Docker containers. install.sh prints the commands. If it prints none, find the containers with `docker ps -a --filter label=alloco.installation`, and check with `docker inspect` that they belong to this node.";
