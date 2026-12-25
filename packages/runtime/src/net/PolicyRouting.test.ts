import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as PolicyRouting from "./PolicyRouting.ts";

const local = (priority: number, extra: Readonly<Record<string, unknown>> = {}) => ({
  priority,
  src: "all",
  table: "local",
  ...extra,
});
const main: PolicyRouting.Rule = { priority: 32_766, src: "all", table: "main" };
const gate = (iif: string): PolicyRouting.Rule => ({
  priority: 0,
  src: "all",
  iif,
  action: "blackhole",
  fwmark: "0",
  fwmask: "0x10000000",
});
const line = (bridge: string) => `pref 0 iif ${bridge} fwmark 0/0x10000000 blackhole`;
const ONE = "ab-1one";
const OTHERS = "ab-2one";
const GATED = `rule add ${line(ONE)} protocol kernel`;

const plan = (rules: ReadonlyArray<PolicyRouting.Rule>, bridges: ReadonlyArray<string>) =>
  Result.match(PolicyRouting.plan(rules, bridges, "ab-1"), {
    onFailure: ({ _tag, priority }) => `${_tag} at ${priority}`,
    onSuccess: (lines) => lines,
  });

it("adds the gate, then puts `local` behind it", () => {
  assert.deepStrictEqual(plan([local(0), main], [ONE]), [
    GATED,
    "rule add pref 1 lookup local protocol kernel",
    "rule del pref 0 lookup local",
  ]);
});

it("changes nothing that is already in place", () => {
  assert.deepStrictEqual(plan([gate(ONE), local(1), main], [ONE]), []);
  assert.deepStrictEqual(plan([{ ...gate(ONE), iif_detached: null }, local(1)], [ONE]), []);
  assert.deepStrictEqual(plan([local(0), main], []), []);
});

it("puts back `local` before the last gate goes", () => {
  assert.deepStrictEqual(plan([gate(ONE), local(1), main], []), [
    "rule add pref 0 lookup local protocol kernel",
    "rule del pref 1 lookup local",
    `rule del ${line(ONE)}`,
  ]);
});

it("leaves the gates of another installation, and `local` behind them", () => {
  assert.deepStrictEqual(plan([gate(ONE), gate(OTHERS), local(1), main], []), [
    `rule del ${line(ONE)}`,
  ]);
  assert.deepStrictEqual(plan([gate(OTHERS), local(1), main], [ONE]), [GATED]);
});

it("leaves another program's rules alone", () => {
  assert.deepStrictEqual(plan([gate("wg0"), local(0), main], []), []);
});

describe("a `local` rule with a selector", () => {
  const scoped = [
    ["source", { src: "10.9.0.0", srclen: 16 }],
    ["single source address", { src: "10.9.0.1" }],
    ["destination", { dst: "10.9.0.1" }],
    ["output interface", { oif: "eth1" }],
    ["mark", { fwmark: "0x1" }],
    ["negation", { not: null }],
    ["protocol and port", { ipproto: "tcp", dport: 80 }],
    ["suppressor", { suppress_prefixlength: 0 }],
  ] as const;

  it.each(scoped)("never stands in for the host's own: %s", (_name, selector) => {
    assert.deepStrictEqual(plan([local(0), local(1, selector), main], [ONE]), [
      GATED,
      "rule add pref 1 lookup local protocol kernel",
      "rule del pref 0 lookup local",
    ]);
  });

  it("stops the change when removing the host's own could remove it", () => {
    const rules = [local(0, { src: "10.9.0.0", srclen: 16 }), local(0), main];
    assert.strictEqual(plan(rules, [ONE]), "LocalRuleAmbiguous at 0");
    assert.deepStrictEqual(plan(rules, []), []);
  });

  it("stays when the last network goes, with the host's own back in front", () => {
    const beside = local(1, { src: "10.9.0.0", srclen: 16 });
    assert.deepStrictEqual(plan([gate(ONE), beside, local(1), main], []), [
      "rule add pref 0 lookup local protocol kernel",
      `rule del ${line(ONE)}`,
    ]);
    assert.deepStrictEqual(plan([local(0), beside, local(1), main], []), []);
  });
});

it("does not take a gate with another selector for its own", () => {
  assert.deepStrictEqual(plan([{ ...gate(ONE), ipproto: "tcp" }, local(1), main], [ONE]), [GATED]);
  assert.deepStrictEqual(plan([{ ...gate(ONE), src: "10.0.0.1" }, local(1), main], [ONE]), [GATED]);
  assert.deepStrictEqual(plan([{ ...gate(ONE), fwmark: "0x1" }, local(1), main], [ONE]), [GATED]);
});

it("leaves the host's `local` rule where another program moved it", () => {
  assert.deepStrictEqual(plan([local(100), main], [ONE]), [GATED]);
  assert.deepStrictEqual(plan([local(100), main], []), []);
});
