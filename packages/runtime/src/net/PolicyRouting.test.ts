import { assert, it } from "@effect/vitest";

import * as PolicyRouting from "./PolicyRouting.ts";

const ONE = "ab-1one";
const local = (priority: number, extra: Readonly<Record<string, unknown>> = {}) => ({
  priority,
  src: "all",
  table: "local",
  ...extra,
});
const gate = (iif: string) => ({
  priority: 0,
  src: "all",
  iif,
  action: "blackhole",
  fwmark: "0",
  fwmask: "0x10000000",
});
const GATE = `pref 0 iif ${ONE} fwmark 0/0x10000000 blackhole`;
const BEHIND = ["rule add pref 1 lookup local protocol kernel", "rule del pref 0 lookup local"];
const IN_FRONT = ["rule add pref 0 lookup local protocol kernel", "rule del pref 1 lookup local"];

it.each<[string, ReadonlyArray<PolicyRouting.Rule>, ReadonlyArray<string>, ReadonlyArray<string>]>([
  [
    "adds a gate in front of `local`",
    [local(0)],
    [ONE],
    [`rule add ${GATE} protocol kernel`, ...BEHIND],
  ],
  ["changes nothing in place", [gate(ONE), local(1)], [ONE], []],
  [
    "puts `local` back before the last gate goes",
    [gate(ONE), local(1)],
    [],
    [...IN_FRONT, `rule del ${GATE}`],
  ],
  [
    "keeps `local` behind the gate of another installation",
    [gate(ONE), gate("ab-2one"), local(1)],
    [],
    [`rule del ${GATE}`],
  ],
  ["leaves another program's rules alone", [gate("wg0"), local(0)], [], []],
  [
    "never takes a rule with a selector for the host's own",
    [gate(ONE), local(0), local(1, { dst: "10.9.0.1" })],
    [ONE],
    BEHIND,
  ],
  ["leaves `local` where another program moved it", [gate(ONE), local(100)], [ONE], []],
])("%s", (_name, rules, bridges, expected) => {
  assert.deepStrictEqual(PolicyRouting.plan(rules, bridges, "ab-1"), expected);
});
