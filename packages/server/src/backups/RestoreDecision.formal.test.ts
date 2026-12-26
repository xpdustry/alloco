import { explore } from "@alloco/contract/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";

import * as RestoreDecision from "./RestoreDecision.ts";

interface Server {
  readonly wanted: "running" | "stopped";
  readonly observed: "running" | "paused" | "stopped";
}

interface State extends Server {
  readonly before: Server;
  readonly keepStopped: boolean;
  readonly recorded: Server["observed"] | null;
  readonly data: "original" | "partial" | "restored";
  readonly at:
    | "stop"
    | "replace"
    | "writing"
    | "replaceFailed"
    | "start"
    | "startFailed"
    | "released"
    | "settled";
}

const initial = pipe(
  Arr.Do,
  Arr.bind("wanted", () => ["running", "stopped"] as const),
  Arr.bind("observed", () => ["running", "paused", "stopped"] as const),
  Arr.bind("keepStopped", () => [true, false]),
  Arr.map(({ wanted, observed, keepStopped }): State => ({
    wanted,
    observed,
    before: { wanted, observed },
    keepStopped,
    recorded: null,
    data: "original",
    at: "stop",
  })),
);

const placed = (state: State, outcome: RestoreDecision.Outcome): State => {
  if (state.recorded === null) return state;
  switch (RestoreDecision.placementOf(state.recorded, outcome)) {
    case "leave":
      return state;
    case "keepStopped":
      return { ...state, wanted: "stopped", observed: "stopped" };
    case "start":
      return { ...state, wanted: "running", observed: "running" };
    case "startPaused":
      return { ...state, wanted: "running", observed: "paused" };
  }
};

const released = (state: State, outcome: RestoreDecision.Outcome): State => ({
  ...placed(state, outcome),
  at: "released",
});

const following = (state: State): ReadonlyArray<State> => {
  const { wanted, observed, keepStopped, data } = state;
  const replaced = { _tag: "replaced", keepStopped } as const;
  switch (state.at) {
    case "stop": {
      const recorded = RestoreDecision.recorded(wanted, observed);
      const stopped: State = { ...state, recorded, observed: "stopped", at: "replace" };
      return [stopped, released(stopped, { _tag: "untouched" })];
    }
    case "replace":
      return [released(state, { _tag: "untouched" }), { ...state, at: "writing" }];
    case "writing":
      return [
        { ...state, data: "restored", at: "start" },
        { ...state, data: "partial", at: "replaceFailed" },
        ...(data === "original" ? [released(state, { _tag: "untouched" })] : []),
      ];
    case "replaceFailed":
      return [{ ...state, at: "writing" }, released(state, { _tag: "partial" })];
    case "start": {
      const done = { ...replaced, abandoned: false };
      return [
        released(state, done),
        { ...state, at: "startFailed" },
        { ...placed(state, done), at: "startFailed" },
      ];
    }
    case "startFailed":
      return [{ ...state, at: "start" }, released(state, { ...replaced, abandoned: true })];
    case "released":
      return [{ ...state, observed: wanted, at: "settled" }];
    case "settled":
      return [];
  }
};

const check = (state: State) => {
  const { before, wanted, observed, data } = state;
  if (data === "partial") assert.strictEqual(observed, "stopped", "runs on partial data");
  if (before.wanted === "stopped" && state.at !== "stop") {
    assert.deepStrictEqual([wanted, observed], ["stopped", "stopped"], "nobody wanted it running");
  }
  if (state.at === "released" && data === "original" && before.wanted === "running") {
    assert.strictEqual(observed, before.observed, "an unchanged volume gets its server back");
  }
  if (state.at !== "settled") return;
  const kept = data === "partial" || (data === "restored" && state.keepStopped);
  assert.strictEqual(wanted, kept ? "stopped" : before.wanted, "intent once the restore ended");
};

it("never starts a server on partial data, nor against what was asked", () => {
  const states = explore({
    initial,
    next: (state) => {
      check(state);
      return following(state);
    },
    describe: (state) =>
      `${state.at} data=${state.data} keepStopped=${state.keepStopped} before=${state.before.wanted}/${state.before.observed} recorded=${state.recorded} now=${state.wanted}/${state.observed}`,
    maxDepth: 8,
  });
  assert.isAtLeast(states, 80);
});
