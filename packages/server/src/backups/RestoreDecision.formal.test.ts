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
  readonly blocked: boolean;
  readonly data: "original" | "partial" | "restored";
  readonly phase: RestoreDecision.Ending["phase"];
  readonly at:
    | "stop"
    | "replace"
    | "writing"
    | "replaceFailed"
    | "start"
    | "startFailed"
    | "released"
    | "settled"
    | "accepted";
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
    blocked: false,
    phase: null,
    at: "stop",
  })),
);

const placed = (state: State, abandoned: boolean): State => {
  if (state.recorded === null) return state;
  switch (RestoreDecision.placementOf(state.recorded, { ...state, abandoned })) {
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

const released = (state: State, abandoned: boolean): State => ({
  ...placed(state, abandoned),
  at: "released",
});

const following = (state: State): ReadonlyArray<State> => {
  const { wanted, observed, data } = state;
  switch (state.at) {
    case "stop": {
      const recorded = RestoreDecision.recorded(wanted, observed);
      const stopped: State = { ...state, recorded, observed: "stopped", at: "replace" };
      return [stopped, released(stopped, true)];
    }
    case "replace": {
      const fetched: State = { ...state, phase: "fetched" };
      return [
        released(state, true),
        released(fetched, true),
        { ...state, phase: "writing", at: "writing", blocked: true },
      ];
    }
    case "writing": {
      const replaced: State = {
        ...state,
        data: "restored",
        blocked: false,
        phase: "replaced",
        at: "start",
      };
      return [
        replaced,
        { ...replaced, at: "replaceFailed" },
        { ...state, data: "partial", at: "replaceFailed" },
        ...(data === "original"
          ? [released({ ...state, blocked: false, phase: "fetched" }, true)]
          : []),
      ];
    }
    case "replaceFailed":
      return [{ ...state, at: data === "restored" ? "start" : "writing" }, released(state, true)];
    case "start":
      return [
        released(state, false),
        { ...state, at: "startFailed" },
        { ...placed(state, false), at: "startFailed" },
      ];
    case "startFailed":
      return [{ ...state, at: "start" }, released(state, true)];
    case "released":
      return [{ ...state, observed: wanted, at: "settled" }];
    case "settled":
      // Abandon and history pruning do not authorize a new start or backup.
      return state.blocked ? [{ ...state, blocked: false, at: "accepted" }] : [];
    case "accepted":
      return [];
  }
};

const check = (state: State) => {
  const { before, wanted, observed, data } = state;
  if (data === "partial" && state.at !== "accepted") assert.isTrue(state.blocked);
  if (state.blocked) assert.strictEqual(observed, "stopped", "runs on partial data");
  if (data === "restored") assert.isFalse(state.blocked);
  if (before.wanted === "stopped" && state.at !== "stop") {
    assert.deepStrictEqual([wanted, observed], ["stopped", "stopped"], "nobody wanted it running");
  }
  if (state.at === "released" && data === "original" && before.wanted === "running") {
    const back = before.observed === "stopped" ? "stopped" : "running";
    assert.strictEqual(observed, back, "an unchanged volume gets its server back");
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
