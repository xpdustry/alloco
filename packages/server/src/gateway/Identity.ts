/**
 * Gateway ownership verification shared by `NodeHealth`, `CaddySync`, and `CaddyContainer`.
 * A gateway carrying another installation's container label or `admin.@id` config marker is
 * classified as `foreign` and never configured or removed.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Label, type Labels } from "#engine/Labels.ts";

export type Owner =
  | { readonly kind: "ours" }
  | { readonly kind: "unproven" }
  | { readonly kind: "foreign"; readonly installation: string | null };

const OURS: Owner = { kind: "ours" };
const UNPROVEN: Owner = { kind: "unproven" };

/** Where the node and the gateway container both see the admin socket's directory: short, for `sun_path`. */
export const SOCKET_DIR = "/run/alloco/gateway";

/** Per-installation admin socket path so side-by-side installations never share a Caddy socket. */
export const adminSocketOf = (installation: string, runDir: string = SOCKET_DIR) =>
  `${runDir}/${installation}.admin.sock`;

const PREFIX = "alloco.";

/** Caddy `admin.@id` marker embedded in every pushed config (preserved by Caddy's `/config/`). */
export const marker = (installation: string) => `${PREFIX}${installation}`;

const Running = Schema.Struct({
  admin: Schema.optionalKey(
    Schema.Struct({ "@id": Schema.optionalKey(Schema.String) }).pipe(Schema.NullOr),
  ),
});
const decodeRunning = Schema.decodeUnknownOption(Schema.fromJsonString(Running));

/** Only another installation's marker proves `foreign`; an empty or un-marked config is `unproven`. */
const ofConfig = (installation: string, running: string | null): Owner => {
  const id = Option.flatMap(Option.fromNullishOr(running), (text) =>
    Option.flatMap(decodeRunning(text), (config) => Option.fromNullishOr(config.admin?.["@id"])),
  );
  if (Option.isNone(id) || !id.value.startsWith(PREFIX)) return UNPROVEN;
  const named = id.value.slice(PREFIX.length);
  return named === installation ? OURS : { kind: "foreign", installation: named };
};

const ofContainer = (installation: string, labels: Labels): Owner => {
  const owner = labels[Label.installation];
  return owner === installation ? OURS : { kind: "foreign", installation: owner ?? null };
};

/** Combines container-label and running-config ownership checks (`foreign` > `unproven` > `ours`). */
export const whose = (
  installation: string,
  seen: { readonly labels?: Labels; readonly config?: string | null },
): Owner => {
  const verdicts = [
    ...(seen.labels === undefined ? [] : [ofContainer(installation, seen.labels)]),
    ...(seen.config === undefined ? [] : [ofConfig(installation, seen.config)]),
  ];
  return (
    verdicts.find((owner) => owner.kind === "foreign") ??
    verdicts.find((owner) => owner.kind === "unproven") ??
    OURS
  );
};

export const describe = (owner: Owner) =>
  owner.kind === "foreign" && owner.installation !== null
    ? `installation ${owner.installation}'s`
    : "another installation's";
