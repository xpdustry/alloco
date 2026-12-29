/**
 * `launch.json`: how the node's container is started. The installer writes it, and an update only
 * once the new release was accepted. Every container of the node is made from it.
 */
import { BindMount, type ImageId, type SelfSpec } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PRIVATE_FILE } from "#store/Preflight.ts";

import { type Role, ticketOf } from "./UpdateRecord.ts";

export const FILE = "launch.json";
const MAX_BYTES = 1024 * 1024;

export const Settings = Schema.Struct({
  name: Schema.NonEmptyString,
  env: Schema.Record(Schema.String, Schema.String),
  mounts: Schema.Array(BindMount),
  /** Has the output of the node's containers. */
  logDir: Schema.NonEmptyString,
  labels: Schema.Record(Schema.String, Schema.String).pipe(Schema.optionalKey),
});
export type Settings = typeof Settings.Type;

const SettingsJson = Schema.fromJsonString(Settings);
export const decode = Schema.decodeUnknownEffect(SettingsJson);
export const encode = Schema.encodeEffect(SettingsJson);

export const readText = Effect.fn("Launch.readText")(function* (dataDir: string) {
  const host = yield* Host;
  const found = yield* host.readFile(dataDir, FILE, { maxBytes: MAX_BYTES });
  return Option.map(found, ({ content }) => new TextDecoder().decode(content));
});

export const read = Effect.fn("Launch.read")(function* (dataDir: string) {
  const text = yield* readText(dataDir);
  return Option.isNone(text) ? Option.none<Settings>() : yield* Effect.asSome(decode(text.value));
});

export const write = Effect.fn("Launch.write")(function* (dataDir: string, settings: Settings) {
  const host = yield* Host;
  const text = yield* encode(settings);
  yield* host.writeFileAt(dataDir, FILE, new TextEncoder().encode(`${text}\n`), {
    mode: PRIVATE_FILE,
  });
});

/** Container label carrying the update ticket so reruns identify updater-owned containers. */
export const UPDATE_LABEL = "alloco.update";

export interface NodeImage<Id extends string = ImageId> {
  readonly id: Id;
  readonly digest: string | undefined;
}

/** The node's container, from these arguments alone: no step of an update needs the old one. */
export const nodeSpec = <Id extends string = ImageId>(
  settings: Settings,
  image: NodeImage<Id>,
  update?: { readonly updateId: string; readonly role: Role },
): Omit<SelfSpec, "image"> & { readonly image: Id } => {
  const ticket = update === undefined ? undefined : ticketOf(update.updateId, update.role);
  return {
    name: settings.name,
    image: image.id,
    env: {
      ...settings.env,
      // Identifies the node container itself so foreign-writer volume checks exclude it.
      ALLOCO_NODE_CONTAINER: settings.name,
      // Pins contained archive workers to the node's own image.
      ALLOCO_IMAGE: image.id,
      ...(image.digest === undefined ? {} : { ALLOCO_IMAGE_DIGEST: image.digest }),
      ...(ticket === undefined ? {} : { ALLOCO_UPDATE_ID: ticket }),
    },
    mounts: settings.mounts,
    logDir: settings.logDir,
    labels: { ...settings.labels, ...(ticket === undefined ? {} : { [UPDATE_LABEL]: ticket }) },
    restartPolicy: "always",
  };
};

export const baseUrlOf = ({ env }: Pick<Settings, "env">) =>
  `http://127.0.0.1:${env["ALLOCO_PORT"] ?? "4180"}`;

/** The output of the last release that failed in an update, beside the nodes' logs. */
export const failedLogOf = ({ logDir }: Settings) => `${logDir}/alloco-failed.log`;
