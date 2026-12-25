import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { LocalRuleAmbiguous } from "./NetworkErrors.ts";
import { BRIDGE_PREFIX } from "./NetworkInterfaceNames.ts";

/** Set by alloco's `inet` table on packets of known containers. `nft flush ruleset` ends it. */
export const ROUTABLE_MARK = "0x10000000";

const GATE = 0;
/** The kernel starts with its `local` rule at 0. Here, the gate also covers the host's addresses. */
const LOCAL = 1;

const KnownFields = Schema.Struct({
  priority: Schema.Int,
  src: Schema.optionalKey(Schema.String),
  table: Schema.optionalKey(Schema.String),
  iif: Schema.optionalKey(Schema.String),
  action: Schema.optionalKey(Schema.String),
  fwmark: Schema.optionalKey(Schema.String),
  fwmask: Schema.optionalKey(Schema.String),
});

/** Keeps every other field `ip` prints: each is a selector or changes what the rule does. */
export const Rule = Schema.StructWithRest(KnownFields, [
  Schema.Record(Schema.String, Schema.Unknown),
]);
export type Rule = typeof Rule.Type;

const HOST_LOCAL_FIELDS: ReadonlySet<string> = new Set(["priority", "src", "table", "protocol"]);

const isHostLocal = (rule: Rule) =>
  rule.table === "local" &&
  (rule.src === undefined || rule.src === "all") &&
  Object.keys(rule).every((field) => HOST_LOCAL_FIELDS.has(field));

const GATE_FIELDS: ReadonlySet<string> = new Set([
  "priority",
  "src",
  "iif",
  "iif_detached",
  "fwmark",
  "fwmask",
  "action",
  "protocol",
]);

const ZERO_MARK = /^(?:0|0x0+)$/iu;

const isGate = (rule: Rule) =>
  Object.keys(rule).every((field) => GATE_FIELDS.has(field)) &&
  (rule.src === undefined || rule.src === "all") &&
  rule.priority === GATE &&
  rule.action === "blackhole" &&
  (rule.fwmark === undefined || ZERO_MARK.test(rule.fwmark)) &&
  rule.fwmask === ROUTABLE_MARK &&
  rule.iif?.startsWith(BRIDGE_PREFIX) === true;

// systemd-networkd deletes routing rules it did not make, except those with `protocol kernel`.
const add = (rule: string) => `rule add ${rule} protocol kernel`;
const del = (rule: string) => `rule del ${rule}`;
const local = (priority: number) => `pref ${priority} lookup local`;
const gate = (bridge: string) => `pref ${GATE} iif ${bridge} fwmark 0/${ROUTABLE_MARK} blackhole`;

const hostLocalAt = (rules: ReadonlyArray<Rule>, priority: number) =>
  rules.some((rule) => rule.priority === priority && isHostLocal(rule));

/** `ip rule del` without selectors removes the first match, which can be a rule that has some. */
const isAmbiguousAt = (rules: ReadonlyArray<Rule>, priority: number) =>
  rules.some((rule) => rule.priority === priority && rule.table === "local" && !isHostLocal(rule));

const addLocal = (rules: ReadonlyArray<Rule>, from: number, to: number) =>
  !hostLocalAt(rules, to) && (hostLocalAt(rules, from) || !rules.some(isHostLocal))
    ? [add(local(to))]
    : [];

/**
 * The `ip -batch` lines that take `rules` to one gate per bridge: a packet from a bridge without
 * the mark meets a blackhole before any routing table. A `local` rule stays in place throughout.
 * Gates of other installations, whose bridges do not start with `prefix`, stay.
 */
export const plan = (
  rules: ReadonlyArray<Rule>,
  bridges: ReadonlyArray<string>,
  prefix: string,
): Result.Result<ReadonlyArray<string>, LocalRuleAmbiguous> => {
  const all = Arr.flatMap(rules, (rule) =>
    isGate(rule) && rule.iif !== undefined ? [rule.iif] : [],
  );
  const gated = Arr.filter(all, Str.startsWith(prefix));
  const ungate = Arr.flatMap(gated, (bridge) =>
    bridges.includes(bridge) ? [] : [del(gate(bridge))],
  );
  if (bridges.length === 0 && gated.length < all.length) return Result.succeed(ungate);
  if (bridges.length === 0) {
    // A second `local` rule changes nothing, so one that cannot be removed safely may stay.
    const removable = hostLocalAt(rules, LOCAL) && !isAmbiguousAt(rules, LOCAL);
    return Result.succeed([
      ...addLocal(rules, LOCAL, GATE),
      ...(removable ? [del(local(LOCAL))] : []),
      ...ungate,
    ]);
  }
  const inFront = hostLocalAt(rules, GATE);
  if (inFront && isAmbiguousAt(rules, GATE)) {
    return Result.fail(LocalRuleAmbiguous.make({ priority: GATE }));
  }
  const missing = Arr.filter(bridges, (bridge) => !gated.includes(bridge));
  return Result.succeed([
    ...Arr.map(missing, (bridge) => add(gate(bridge))),
    ...addLocal(rules, GATE, LOCAL),
    ...(inFront ? [del(local(GATE))] : []),
    ...ungate,
  ]);
};
