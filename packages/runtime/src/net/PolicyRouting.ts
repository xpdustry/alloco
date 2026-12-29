import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import { BRIDGE_PREFIX } from "./NetworkInterfaceNames.ts";

/** Set by alloco's `inet` table on packets of known containers. `nft flush ruleset` ends it. */
export const ROUTABLE_MARK = "0x10000000";

/** Keeps every other field `ip` prints: each is a selector or changes what the rule does. */
export const Rule = Schema.StructWithRest(
  Schema.Struct({
    priority: Schema.Int,
    src: Schema.optionalKey(Schema.String),
    table: Schema.optionalKey(Schema.String),
    iif: Schema.optionalKey(Schema.String),
    action: Schema.optionalKey(Schema.String),
    fwmask: Schema.optionalKey(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export type Rule = typeof Rule.Type;

const LOCAL_FIELDS: ReadonlySet<string> = new Set(["priority", "src", "table", "protocol"]);

/** The kernel's own rule for the host's addresses, not one that a selector narrows. */
const isLocalAt = (priority: number) => (rule: Rule) =>
  rule.priority === priority &&
  rule.table === "local" &&
  (rule.src ?? "all") === "all" &&
  Object.keys(rule).every((field) => LOCAL_FIELDS.has(field));

const gatedBridge = ({ priority, action, fwmask, iif = "" }: Rule) =>
  priority === 0 &&
  action === "blackhole" &&
  fwmask === ROUTABLE_MARK &&
  iif.startsWith(BRIDGE_PREFIX)
    ? [iif]
    : [];

// systemd-networkd deletes routing rules it did not make, except those with `protocol kernel`.
const add = (rule: string) => `rule add ${rule} protocol kernel`;
const gate = (bridge: string) => `pref 0 iif ${bridge} fwmark 0/${ROUTABLE_MARK} blackhole`;

/**
 * The `ip -batch` lines that take `rules` to one gate per bridge: a packet from a bridge without
 * the mark meets a blackhole before any routing table. The kernel starts with its `local` rule at
 * 0. It moves to 1 while there are gates, so that they cover the host's addresses too. Gates of
 * other installations, whose bridges do not start with `prefix`, stay.
 */
export const plan = (
  rules: ReadonlyArray<Rule>,
  bridges: ReadonlyArray<string>,
  prefix: string,
): ReadonlyArray<string> => {
  const gated = Arr.flatMap(rules, gatedBridge);
  const isGated = bridges.length > 0 || gated.some((bridge) => !bridge.startsWith(prefix));
  const [from, to] = isGated ? [0, 1] : [1, 0];
  const isMoving = rules.some(isLocalAt(from));
  return [
    ...Arr.map(Arr.difference(bridges, gated), (bridge) => add(gate(bridge))),
    ...(isMoving && !rules.some(isLocalAt(to)) ? [add(`pref ${to} lookup local`)] : []),
    ...(isMoving ? [`rule del pref ${from} lookup local`] : []),
    ...Arr.flatMap(gated, (bridge) =>
      bridge.startsWith(prefix) && !bridges.includes(bridge) ? [`rule del ${gate(bridge)}`] : [],
    ),
  ];
};
