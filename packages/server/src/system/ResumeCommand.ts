/**
 * Spells out `alloco update resume` as a command the host can run as is. The host itself may hold
 * no `alloco`, and the node's container cannot replace itself, so it is a one-off container of the
 * update's own image, mounting what `launch.json` mounts.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { shellQuote } from "./InstallSettings.ts";
import { DATA_MOUNT, LAUNCH_FILE, readSettings, updaterMounts } from "./UpdateParts.ts";
import type { LaunchSettings, UpdateRecord } from "./UpdateRecord.ts";

/** What to call it when `launch.json` cannot say how to run it. */
const BARE = "alloco update resume";

/**
 * Mounts the data directory where the update first saw it: `update.json` names its settings file
 * by that path. `undefined` when `launch.json` binds no data directory or Docker socket.
 */
const dockerRun = (settings: LaunchSettings, record: UpdateRecord, dataDir: string) => {
  const mounts = updaterMounts(settings);
  if (typeof mounts === "string") return undefined;
  const [source = "", , ...options] = mounts.data.split(":");
  return [
    "docker run --rm --network host",
    ...(settings.usernsMode === undefined ? [] : [`--userns ${shellQuote(settings.usernsMode)}`]),
    `-v ${shellQuote([source, dataDir, ...options].join(":"))}`,
    `-v ${shellQuote(mounts.docker)}`,
    `-e ${shellQuote(`ALLOCO_DOCKER_SOCKET=${mounts.socket}`)}`,
    shellQuote(record.to.image),
    `${BARE} --data-dir ${shellQuote(dataDir)}`,
  ].join(" ");
};

/** The command that resumes `record`, read from the `launch.json` in `dataDir`; never fails. */
export const of = Effect.fn("ResumeCommand.of")(function* (dataDir: string, record: UpdateRecord) {
  const path = yield* Path.Path;
  const settings = yield* Effect.option(readSettings(path.join(dataDir, LAUNCH_FILE)));
  const seenAt =
    path.basename(record.settingsFile) === LAUNCH_FILE
      ? path.dirname(record.settingsFile)
      : DATA_MOUNT;
  return Option.match(settings, {
    onNone: () => BARE,
    onSome: (launch) => dockerRun(launch, record, seenAt) ?? BARE,
  });
});
